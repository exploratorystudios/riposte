#!/usr/bin/env python3
"""Benchmark exported Riposte models using the deployed mixed/belief policy."""
import argparse
import json
from pathlib import Path
import numpy as np
from train_ai import Game, card_index, heuristic_action, cheating_action


def canonical_card(index):
    if index == 26: return (2, 0)
    return (0, index+1) if index < 13 else (1, index-12)


class Policy:
    def __init__(self, path):
        self.path = Path(path)
        data = json.loads(self.path.read_text())
        self.inputs = data['meta']['architecture'][0]
        for name in ('w1','b1','w2','b2'):
            setattr(self, name, np.asarray(data[name], dtype=np.float32))
        self.wv = np.asarray(data['wv'], dtype=np.float32) if 'wv' in data else None
        self.bv = float(data.get('bv', 0))
        self.decks = data['meta'].get('decks', 1)

    def output(self, game, slot):
        x = game.state(slot, self.inputs)
        h = np.tanh(x @ self.w1 + self.b1)
        value = float(np.tanh(h @ self.wv + self.bv)) if self.wv is not None else 0
        return h @ self.w2 + self.b2, value

    @staticmethod
    def tactical(game, slot, card):
        p, opp = game.players[slot], game.players[1-slot]
        kind, value = card
        if kind == 2: return 6 + (5 if opp.vigor <= 10 else 0)
        if kind == 0:
            return value*.38 + (8 if value >= opp.vigor else 0) - (2 if p.vigor <= 6 else 0)*value/13
        return value*(.18 + (.16 if p.vigor <= 6 else 0)) - (1.2 if value >= 11 and opp.vigor > 10 else 0)

    @staticmethod
    def belief(game, slot, card):
        me, opp = game.players[slot], game.players[1-slot]
        remaining = np.full(27, game.decks)
        for c in opp.discard: remaining[card_index(c)] -= 1
        freq = np.zeros(27)
        for cards, _ in game.history: freq[card_index(cards[1-slot])] += 1
        utility = total = 0
        for index in range(27 if game.joker else 26):
            if remaining[index] <= 0: continue
            imagined = canonical_card(index)
            mine = game.effective(card, imagined)
            theirs = game.effective(imagined, card)
            d_me, d_opp = game.damage(mine, theirs)
            score = (d_opp-d_me)/13
            if d_opp >= opp.vigor: score += 1.5
            if d_me >= me.vigor: score -= 1.8
            weight = remaining[index] * (1 + (1.5*freq[index]/len(game.history) if game.history else 0))
            utility += weight*score; total += weight
        return utility/total if total else 0

    def choose(self, game, slot, rng):
        logits, value = self.output(game, slot)
        hand = game.players[slot].hand
        scores = np.asarray([logits[card_index(c)] + .55*self.belief(game,slot,c)
                             + .08*self.tactical(game,slot,c) for c in hand])
        temperature = .28 if game.sudden else .52
        if game.players[slot].vigor <= 4 or value < -.45: temperature *= .72
        probs = np.exp((scores-scores.max())/temperature); probs /= probs.sum()
        return card_index(hand[int(rng.choice(len(hand), p=probs))])


VIGOR = 15  # set from --vigor


def fixed_eval(policy, mode, games, seed, decks):
    rng = np.random.default_rng(seed); wins = 0
    for _ in range(games):
        game = Game(rng, start_vigor=VIGOR, decks=decks)
        while True:
            first = policy.choose(game, 0, rng)
            if mode == 'random': second = int(rng.choice(game.legal(1)))
            elif mode == 'heuristic': second = heuristic_action(game, 1, rng)
            else: second = cheating_action(game, 1, first, rng)
            winner, _ = game.step([first,second])
            if winner is not None or game.round > 250:
                wins += winner == 0; break
    return wins/games


def duel(a, b, games, seed, decks):
    rng = np.random.default_rng(seed); wins = 0
    for match in range(games):
        game = Game(rng, start_vigor=VIGOR, decks=decks)
        swapped = match % 2
        while True:
            pa, pb = (b,a) if swapped else (a,b)
            actions = [pa.choose(game,0,rng), pb.choose(game,1,rng)]
            winner, _ = game.step(actions)
            if winner is not None or game.round > 250:
                a_won = winner == (1 if swapped else 0)
                wins += a_won; break
    return wins/games


if __name__ == '__main__':
    ap = argparse.ArgumentParser()
    ap.add_argument('models', nargs='+', type=Path)
    ap.add_argument('--games', type=int, default=2000)
    ap.add_argument('--seed', type=int, default=20260818)
    ap.add_argument('--decks', type=int, choices=(1, 2),
                    help="deck mode to test in (default: the first model's trained mode)")
    ap.add_argument('--vigor', type=int, default=15, help='starting Vigor for every game (12-50)')
    args = ap.parse_args()
    VIGOR = args.vigor
    policies = [Policy(path) for path in args.models]
    decks = args.decks or policies[0].decks
    print(f'benchmarking in {decks}-deck games at {VIGOR} Vigor')
    for i, policy in enumerate(policies):
        scores = {mode: fixed_eval(policy, mode, args.games, args.seed+i*100, decks)
                  for mode in ('random','heuristic','cheater')}
        print(policy.path.name, ' '.join(f'{k}={v:.1%}' for k,v in scores.items()))
    if len(policies) > 1:
        champion = policies[0]
        for challenger in policies[1:]:
            score = duel(challenger, champion, args.games, args.seed+999, decks)
            print(f'{challenger.path.name} vs {champion.path.name}: {score:.1%}')
