#!/usr/bin/env python3
"""Train Riposte's history-aware policy/value network.

The deployed policy never sees hidden information. Training uses a population
of frozen snapshots plus honest, random, and privileged adversaries to reduce
exploitability. The exported JSON has dependency-free Node inference.
"""
import argparse
import json
from dataclasses import dataclass
from pathlib import Path
import numpy as np

ROOT = Path(__file__).resolve().parent
INPUTS, HIDDEN, ACTIONS = 200, 96, 27


def card_index(card):
    kind, value = card
    return 26 if kind == 2 else (13 if kind == 1 else 0) + value - 1


def deck(rng, joker=True, decks=1):
    one = [(0, v) for v in range(1, 14)] + [(1, v) for v in range(1, 14)]
    if joker:
        one.append((2, 0))
    cards = one * decks
    rng.shuffle(cards)
    return cards


# House-rule ranges mirror SETTINGS_BOUNDS in rules.js.
DEFAULT_RULES = {'start_vigor': 15, 'hand_size': 5, 'fatigue': 2, 'joker': True}


def sample_rules(rng, vary_rate):
    """Default rules most of the time, otherwise a random legal room setup."""
    if rng.random() >= vary_rate:
        return dict(DEFAULT_RULES)
    return {'start_vigor': int(rng.integers(12, 51)), 'hand_size': int(rng.integers(4, 8)),
            'fatigue': int(rng.integers(0, 6)), 'joker': bool(rng.random() < .8)}


@dataclass
class Player:
    vigor: int
    hand: list
    draw: list
    discard: list


class Game:
    def __init__(self, rng, start_vigor=15, hand_size=5, fatigue=2, joker=True, decks=1):
        self.rng = rng
        self.decks = decks
        self.start = start_vigor
        self.hand_size = hand_size
        self.fatigue = fatigue
        self.joker = joker
        self.players = []
        for _ in range(2):
            d = deck(rng, joker, decks)
            self.players.append(Player(start_vigor, d[-hand_size:], d[:-hand_size], []))
        self.round, self.sudden = 1, False
        self.history = []

    def state(self, slot, inputs=INPUTS):
        me, opp = self.players[slot], self.players[1-slot]
        x = np.zeros(inputs, dtype=np.float32)
        x[:9] = [np.clip(me.vigor/self.start, -1, 2), np.clip(opp.vigor/self.start, -1, 2),
                 min(self.round, 40)/40, float(self.sudden), len(me.draw)/(27*self.decks),
                 len(opp.draw)/(27*self.decks), len(me.hand)/7, len(opp.hand)/7, self.fatigue/5]
        # Card features are copy fractions (count / decks): identical to the
        # original one-hot encoding in one-deck games, 0 / .5 / 1 with two decks.
        share = 1/self.decks
        for c in me.hand: x[9+card_index(c)] += share
        for c in me.discard: x[36+card_index(c)] += share
        for c in opp.discard: x[63+card_index(c)] += share
        if inputs >= 200 and self.history:
            cards, damage = self.history[-1]
            x[90+card_index(cards[slot])] = 1
            x[117+card_index(cards[1-slot])] = 1
            x[198] = damage[slot]/13
            x[199] = damage[1-slot]/13
            scale = 1/len(self.history)
            for old_cards, _ in self.history:
                x[144+card_index(old_cards[slot])] += scale
                x[171+card_index(old_cards[1-slot])] += scale
        return x

    def legal(self, slot):
        return [card_index(c) for c in self.players[slot].hand]

    @staticmethod
    def effective(card, other):
        if card[0] != 2: return card
        if other[0] == 0: return (1, 13)
        return (0, 13)

    @staticmethod
    def damage(a, b):
        if a[0] == b[0] == 0: return b[1], a[1]
        if a[0] == b[0] == 1: return 0, 0
        if a[0] == 0:
            return (0, a[1]-b[1]) if a[1] > b[1] else (b[1]-a[1], 0)
        return (b[1]-a[1], 0) if b[1] > a[1] else (0, a[1]-b[1])

    def step(self, actions):
        cards = []
        for slot, action in enumerate(actions):
            p = self.players[slot]
            idx = next(i for i, c in enumerate(p.hand) if card_index(c) == action)
            cards.append(p.hand.pop(idx))
        eff = [self.effective(cards[0], cards[1]), self.effective(cards[1], cards[0])]
        d0, d1 = self.damage(*eff)
        self.players[0].vigor -= d0; self.players[1].vigor -= d1
        self.history.append((cards, (d0, d1)))
        for p, c in zip(self.players, cards): p.discard.append(c)
        shaped = [(d1-d0)/13, (d0-d1)/13]
        winner = self.winner()
        if winner == 2:
            self.begin_sudden_death(); winner = None
        elif winner is None:
            for p in self.players:
                while len(p.hand) < self.hand_size:
                    if not p.draw:
                        if not p.discard: break
                        p.draw = p.discard; p.discard = []
                        self.rng.shuffle(p.draw); p.vigor -= self.fatigue
                    p.hand.append(p.draw.pop())
            winner = self.winner()
            if winner == 2:
                self.begin_sudden_death(); winner = None
        self.round += 1
        return winner, shaped

    def begin_sudden_death(self):
        self.sudden = True
        for p in self.players:
            d = deck(self.rng, self.joker, self.decks)
            p.hand = d[-self.hand_size:]; p.draw = d[:-self.hand_size]
            p.discard = []; p.vigor = 1

    def winner(self):
        dead = [p.vigor <= 0 for p in self.players]
        if dead[0] and dead[1]:
            if self.players[0].vigor != self.players[1].vigor:
                return int(self.players[1].vigor > self.players[0].vigor)
            return 2
        if dead[0]: return 1
        if dead[1]: return 0
        return None


class Net:
    def __init__(self, rng):
        self.w1 = rng.normal(0, np.sqrt(2/INPUTS), (INPUTS, HIDDEN)).astype(np.float32)
        self.b1 = np.zeros(HIDDEN, np.float32)
        self.w2 = rng.normal(0, .08, (HIDDEN, ACTIONS)).astype(np.float32)
        self.b2 = np.zeros(ACTIONS, np.float32)
        self.wv = rng.normal(0, .08, HIDDEN).astype(np.float32)
        self.bv = np.float32(0)

    def clone(self):
        other = object.__new__(Net)
        for name in ('w1','b1','w2','b2','wv'):
            setattr(other, name, getattr(self, name).copy())
        other.bv = np.float32(self.bv)
        return other

    def forward(self, x):
        h = np.tanh(x @ self.w1 + self.b1)
        return h, h @ self.w2 + self.b2, float(np.tanh(h @ self.wv + self.bv))

    def distribution(self, x, legal, temperature=1.0):
        h, logits, value = self.forward(x)
        z = logits[legal] / max(.05, temperature); z -= z.max()
        probs = np.exp(z); probs /= probs.sum()
        return h, probs, value

    def sample(self, x, legal, rng, temperature=1.0):
        h, probs, value = self.distribution(x, legal, temperature)
        pick = int(rng.choice(len(legal), p=probs))
        return legal[pick], h, legal, probs, value

    def update(self, batch, lr):
        gw1 = np.zeros_like(self.w1); gb1 = np.zeros_like(self.b1)
        gw2 = np.zeros_like(self.w2); gb2 = np.zeros_like(self.b2)
        gwv = np.zeros_like(self.wv); gbv = 0.0
        for x, h, legal, probs, action, advantage, target, value in batch:
            policy_grad = np.zeros(ACTIONS, np.float32)
            policy_grad[legal] = probs
            policy_grad[action] -= 1
            policy_grad *= np.clip(advantage, -2.5, 2.5)
            gw2 += np.outer(h, policy_grad); gb2 += policy_grad

            dv = .45 * (value-target) * (1-value*value)
            gwv += h*dv; gbv += dv
            dh = (self.w2 @ policy_grad + self.wv*dv) * (1-h*h)
            gw1 += np.outer(x, dh); gb1 += dh

        scale = lr / max(1, len(batch))
        params = ((self.w1,gw1),(self.b1,gb1),(self.w2,gw2),
                  (self.b2,gb2),(self.wv,gwv))
        for param, grad in params:
            np.clip(grad, -25, 25, out=grad)
            param -= scale*grad
        self.bv = np.float32(self.bv - scale*np.clip(gbv, -25, 25))


def heuristic_action(game, slot, rng):
    p, opp = game.players[slot], game.players[1-slot]
    def score(c):
        k, v = c
        if k == 2: return 6 + (5 if opp.vigor <= 10 else 0)
        if k == 0: return v*.38 + (8 if v >= opp.vigor else 0) - (2 if p.vigor <= 6 else 0)*v/13
        return v*(.18 + (.16 if p.vigor <= 6 else 0)) - (1.2 if v >= 11 and opp.vigor > 10 else 0)
    return card_index(max(p.hand, key=lambda c: score(c)+rng.random()*1e-4))


def cheating_action(game, slot, opponent_action, rng):
    """Omniscient best response used only as a minority training adversary."""
    me, opp = game.players[slot], game.players[1-slot]
    opponent_card = next(c for c in opp.hand if card_index(c) == opponent_action)
    best_action, best_score = None, -1e9
    for card in me.hand:
        mine = game.effective(card, opponent_card)
        theirs = game.effective(opponent_card, card)
        d_me, d_opp = game.damage(mine, theirs)
        score = d_opp - 1.25*d_me - (.8 if card[0] == 2 else .025*card[1])
        if d_opp >= opp.vigor: score += 20
        if d_me >= me.vigor: score -= 25
        score += rng.random()*1e-5
        if score > best_score:
            best_action, best_score = card_index(card), score
    return best_action


def network_choice(net, game, slot, rng, temperature, record=True):
    x = game.state(slot)
    action, h, legal, probs, value = net.sample(x, game.legal(slot), rng, temperature)
    item = [x, h, legal, probs, action, 0.0, value, 0.0] if record else None
    return action, item


def greedy_choice(net, game, slot):
    _, logits, _ = net.forward(game.state(slot))
    legal = game.legal(slot)
    return legal[int(np.argmax(logits[legal]))]


def evaluate(net, rng, games, mode, mixed=False, opponent=None, decks=1):
    wins = draws = 0
    for _ in range(games):
        game = Game(rng, decks=decks)
        while True:
            if mixed:
                first, _ = network_choice(net, game, 0, rng, .5, False)
            else:
                first = greedy_choice(net, game, 0)
            if mode == 'random':
                second = int(rng.choice(game.legal(1)))
            elif mode == 'heuristic':
                second = heuristic_action(game, 1, rng)
            elif mode == 'league':
                second, _ = network_choice(opponent, game, 1, rng, .5, False)
            else:
                second = cheating_action(game, 1, first, rng)
            winner, _ = game.step([first, second])
            if winner is not None or game.round > 150:
                wins += winner == 0; draws += winner == 2
                break
    return wins/games, draws/games


def warm_start(net, path):
    if not path:
        return
    data = json.loads(path.read_text())
    old_w1 = np.asarray(data['w1'], dtype=np.float32)
    old_b1 = np.asarray(data['b1'], dtype=np.float32)
    old_w2 = np.asarray(data['w2'], dtype=np.float32)
    old_b2 = np.asarray(data['b2'], dtype=np.float32)
    rows = min(INPUTS, old_w1.shape[0])
    hidden = min(HIDDEN, old_w1.shape[1])
    net.w1[:rows,:hidden] = old_w1[:rows,:hidden]
    net.b1[:hidden] = old_b1[:hidden]
    net.w2[:hidden] = old_w2[:hidden]
    net.w2[hidden:] = 0
    net.b2[:] = old_b2
    if 'wv' in data:
        old_wv = np.asarray(data['wv'], dtype=np.float32)
        net.wv[:min(HIDDEN,len(old_wv))] = old_wv[:HIDDEN]
        net.bv = np.float32(data.get('bv', 0))
    print(f'warm-started from {path} ({rows} inputs, {hidden} hidden units)')


def train(args):
    rng = np.random.default_rng(args.seed); net = Net(rng)
    warm_start(net, args.init_model)
    snapshots = [net.clone()] if args.init_model else []
    names = ('self', 'league', 'heuristic', 'cheater')
    recent = {name: [] for name in names}
    for episode in range(1, args.episodes+1):
        roll = rng.random()
        if roll < args.cheater_rate:
            mode = 'cheater'
        elif roll < args.cheater_rate + args.heuristic_rate:
            mode = 'heuristic'
        elif roll < args.cheater_rate + args.heuristic_rate + args.league_rate and snapshots:
            mode = 'league'
        else:
            mode = 'self'

        game = Game(rng, decks=args.decks, **sample_rules(rng, args.vary_rules))
        trajectory = [[], []]
        league_opponent = snapshots[int(rng.integers(len(snapshots)))] if mode == 'league' else None
        while True:
            temperature = max(.42, 1-episode/args.episodes*.58)
            if episode < args.warmup and rng.random() < .60:
                action0 = heuristic_action(game, 0, rng)
                x = game.state(0); h, probs, value = net.distribution(x, game.legal(0), temperature)
                item0 = [x, h, game.legal(0), probs, action0, 0.0, value, .30]
            else:
                action0, item0 = network_choice(net, game, 0, rng, temperature)
            trajectory[0].append(item0)

            if mode == 'self':
                action1, item1 = network_choice(net, game, 1, rng, temperature)
                trajectory[1].append(item1)
            elif mode == 'league':
                action1, _ = network_choice(league_opponent, game, 1, rng, .5, False)
            elif mode == 'heuristic':
                action1 = heuristic_action(game, 1, rng)
            else:
                action1 = cheating_action(game, 1, action0, rng)

            winner, shaped = game.step([action0, action1])
            trajectory[0][-1][5] += shaped[0]*.15
            if trajectory[1]: trajectory[1][-1][5] += shaped[1]*.15
            if winner is not None or game.round > 250: break

        rewards = [0 if winner == 2 else (1 if winner == slot else -1) for slot in range(2)]
        batch = []
        controlled = (0, 1) if mode == 'self' else (0,)
        for slot in controlled:
            ret = rewards[slot]
            for item in reversed(trajectory[slot]):
                x,h,legal,probs,action,shaped,value,imitation = item
                target = np.clip(shaped + ret, -1.25, 1.25)
                advantage = target-value+imitation
                batch.append((x,h,legal,probs,action,advantage,target,value))
                ret *= .985
        net.update(batch, args.lr)

        bucket = recent[mode]
        bucket.append(rewards[0]); del bucket[:-500]
        if episode % args.snapshot_every == 0:
            snapshots.append(net.clone())
            snapshots = snapshots[-args.max_snapshots:]
        if episode % args.report == 0:
            summary = ' | '.join(f'{k} {np.mean(v):+.2f}' for k,v in recent.items() if v)
            print(f'{episode:>7} episodes | snapshots {len(snapshots)} | p0 reward: {summary}')

    scores = {}
    for style in ('greedy', 'mixed'):
        scores[style] = {}
        for mode in ('random', 'heuristic', 'cheater'):
            win, draw = evaluate(net, rng, args.eval_games, mode, style == 'mixed', decks=args.decks)
            scores[style][mode] = {'winRate': round(win,4), 'drawRate': round(draw,4)}
            print(f'eval {style:>6} vs {mode:>9}: {win:6.1%} wins, {draw:6.1%} draws')
    if snapshots:
        win, draw = evaluate(net, rng, args.eval_games, 'league', True, snapshots[0], args.decks)
        scores['mixed']['oldestSnapshot'] = {'winRate': round(win,4), 'drawRate': round(draw,4)}
        print(f'eval  mixed vs oldest snapshot: {win:6.1%} wins, {draw:6.1%} draws')

    self_rate = 1-args.cheater_rate-args.heuristic_rate-args.league_rate
    data = {'meta': {'version': 2, 'episodes': args.episodes, 'seed': args.seed,
                     'architecture': [INPUTS,HIDDEN,ACTIONS], 'valueHead': True,
                     'decks': args.decks, 'variedRulesRate': args.vary_rules,
                     'opponentMix': {'self': self_rate, 'league': args.league_rate,
                                     'heuristic': args.heuristic_rate, 'cheater': args.cheater_rate},
                     'evaluation': scores},
            'w1': net.w1.round(6).tolist(), 'b1': net.b1.round(6).tolist(),
            'w2': net.w2.round(6).tolist(), 'b2': net.b2.round(6).tolist(),
            'wv': net.wv.round(6).tolist(), 'bv': round(float(net.bv),6)}
    args.output.write_text(json.dumps(data, separators=(',', ':')))
    print(f'wrote {args.output}')


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('--episodes', type=int, default=50000)
    ap.add_argument('--warmup', type=int, default=5000)
    ap.add_argument('--lr', type=float, default=.004)
    ap.add_argument('--seed', type=int, default=7)
    ap.add_argument('--report', type=int, default=5000)
    ap.add_argument('--cheater-rate', type=float, default=.15)
    ap.add_argument('--heuristic-rate', type=float, default=.20)
    ap.add_argument('--league-rate', type=float, default=.25)
    ap.add_argument('--snapshot-every', type=int, default=3000)
    ap.add_argument('--max-snapshots', type=int, default=8)
    ap.add_argument('--eval-games', type=int, default=1000)
    ap.add_argument('--init-model', type=Path)
    ap.add_argument('--decks', type=int, choices=(1, 2), default=1,
                    help='train the one-deck or the two-deck model')
    ap.add_argument('--vary-rules', type=float, default=.5,
                    help='fraction of episodes with random vigor/hand/fatigue/joker rules')
    ap.add_argument('--output', type=Path,
                    help='default: public/ai-model.json (one deck) or public/ai-model-2deck.json (two decks)')
    args = ap.parse_args()
    if args.output is None:
        args.output = ROOT/'public'/('ai-model.json' if args.decks == 1 else 'ai-model-2deck.json')
    if args.cheater_rate + args.heuristic_rate + args.league_rate > 1:
        ap.error('opponent rates must sum to at most 1')
    train(args)
