// Dependency-free policy/value inference for the Riposte bot (runs in Node or the browser).
// train_ai.py exports the compact JSON weights consumed here.
import { resolveClash } from './rules.js';

// One model per deck mode, injected by the environment: server.js reads them
// from disk, the browser build fetches them. Two-deck rooms fall back to the
// one-deck model when ai-model-2deck.json doesn't exist.
let models = {};
export function setModels(loaded) { models = loaded || {}; }
const modelFor = (room) => models[room.settings.decks || 1] || models[1] || null;

const cardIndex = (card) => card.kind === 'joker'
  ? 26
  : (card.kind === 'guard' ? 13 : 0) + card.value - 1;

function encode(room, slot, model) {
  const me = room.players[slot];
  const opp = room.players[1 - slot];
  const inputs = model?.meta?.architecture?.[0] || 90;
  const x = new Array(inputs).fill(0);
  const maxVigor = Math.max(1, room.settings.startVigor);
  x[0] = Math.max(-1, Math.min(2, me.vigor / maxVigor));
  x[1] = Math.max(-1, Math.min(2, opp.vigor / maxVigor));
  x[2] = Math.min(room.round, 40) / 40;
  x[3] = room.suddenDeath ? 1 : 0;
  // Normalise by one deck's size so two-deck games stay in the trained range.
  const decks = room.settings.decks || 1;
  x[4] = me.draw.length / (27 * decks);
  x[5] = opp.draw.length / (27 * decks);
  x[6] = me.hand.length / 7;
  x[7] = opp.hand.length / 7;
  x[8] = room.settings.fatigue / 5;
  // Copy fractions (count / decks): plain one-hot in one-deck games.
  const share = 1 / decks;
  for (const card of me.hand) x[9 + cardIndex(card)] += share;
  for (const card of me.discard) x[36 + cardIndex(card)] += share;
  for (const card of opp.discard) x[63 + cardIndex(card)] += share;

  // Version-two models see only public history: last actions, empirical action
  // frequencies, and last damage. No hidden or face-down card enters here.
  if (inputs >= 200) {
    const history = room.history || [];
    const last = history.at(-1);
    if (last) {
      x[90 + cardIndex(last.cards[slot])] = 1;
      x[117 + cardIndex(last.cards[1 - slot])] = 1;
      x[198] = last.damage[slot] / 13;
      x[199] = last.damage[1 - slot] / 13;
    }
    const denom = Math.max(1, history.length);
    for (const clash of history) {
      x[144 + cardIndex(clash.cards[slot])] += 1 / denom;
      x[171 + cardIndex(clash.cards[1 - slot])] += 1 / denom;
    }
  }
  return x;
}

function dense(input, weights, bias, activation = false) {
  const output = new Array(bias.length);
  for (let j = 0; j < bias.length; j++) {
    let v = bias[j];
    for (let i = 0; i < input.length; i++) v += input[i] * weights[i][j];
    output[j] = activation ? Math.tanh(v) : v;
  }
  return output;
}

function networkOutput(room, slot) {
  const model = modelFor(room);
  if (!model) return null;
  const hidden = dense(encode(room, slot, model), model.w1, model.b1, true);
  const logits = dense(hidden, model.w2, model.b2);
  let value = 0;
  if (model.wv) {
    value = model.bv || 0;
    for (let i = 0; i < hidden.length; i++) value += hidden[i] * model.wv[i];
    value = Math.tanh(value);
  }
  return { logits, value };
}

function tacticalScore(room, slot, card) {
  const me = room.players[slot];
  const opp = room.players[1 - slot];
  if (card.kind === 'joker') return 6 + (opp.vigor <= 10 ? 5 : 0);
  const v = card.value;
  const lethal = v >= opp.vigor ? 8 : 0;
  const danger = me.vigor <= 6 ? 2 : 0;
  if (card.kind === 'strike') return v * 0.38 + lethal - danger * v / 13;
  return v * (0.18 + danger * 0.08) - (v >= 11 && opp.vigor > 10 ? 1.2 : 0);
}

function canonicalCard(index) {
  if (index === 26) return { kind: 'joker', value: 0 };
  return index < 13
    ? { kind: 'strike', value: index + 1 }
    : { kind: 'guard', value: index - 12 };
}

function jokerEffective(card, opponent) {
  if (card.kind !== 'joker') return { kind: card.kind, value: card.value };
  if (opponent.kind === 'strike') return { kind: 'guard', value: 13 };
  return { kind: 'strike', value: 13 };
}

// One-ply belief search over cards that can still be in the opponent's hand.
// Observed action frequencies tilt the belief without pretending to know which
// face-down card was selected this round.
function beliefScore(room, slot, card) {
  const me = room.players[slot];
  const opp = room.players[1 - slot];
  // In two-deck mode a discarded card may still have a live copy, so track
  // how many copies of each card remain rather than a simple seen/unseen set.
  const copies = room.settings.decks || 1;
  const remaining = new Array(27).fill(copies);
  for (const c of opp.discard) remaining[cardIndex(c)]--;
  const history = room.history || [];
  const frequencies = new Array(27).fill(0);
  for (const clash of history) frequencies[cardIndex(clash.cards[1 - slot])]++;

  let totalWeight = 0;
  let utility = 0;
  const limit = room.settings.jokers ? 27 : 26;
  for (let i = 0; i < limit; i++) {
    if (remaining[i] <= 0) continue;
    const imagined = canonicalCard(i);
    const mine = jokerEffective(card, imagined);
    const theirs = jokerEffective(imagined, card);
    const result = resolveClash(mine, theirs);
    let u = (result.dB - result.dA) / 13;
    if (result.dB >= opp.vigor) u += 1.5;
    if (result.dA >= me.vigor) u -= 1.8;
    const weight = remaining[i] * (1 + (history.length ? 1.5 * frequencies[i] / history.length : 0));
    utility += weight * u;
    totalWeight += weight;
  }
  return totalWeight ? utility / totalWeight : 0;
}

function sampleSoftmax(entries, temperature, rng) {
  const max = Math.max(...entries.map((entry) => entry.score));
  const weights = entries.map((entry) => Math.exp((entry.score - max) / temperature));
  let needle = rng() * weights.reduce((sum, value) => sum + value, 0);
  for (let i = 0; i < entries.length; i++) {
    needle -= weights[i];
    if (needle <= 0) return entries[i].card;
  }
  return entries.at(-1).card;
}

export function chooseCard(room, slot, rng = Math.random) {
  const hand = room.players[slot].hand;
  if (!hand.length) return null;
  const output = networkOutput(room, slot);
  const entries = hand.map((card) => ({
    card,
    score: (output ? output.logits[cardIndex(card)] : 0)
      + beliefScore(room, slot, card) * (output ? 0.55 : 1.2)
      + tacticalScore(room, slot, card) * (output ? 0.08 : 1),
  }));

  // Mixed play is essential in a simultaneous-action game. Tighten the
  // distribution only in lethal/sudden-death states or when the value head says
  // the position is critical.
  let temperature = room.suddenDeath ? 0.28 : 0.52;
  if (room.players[slot].vigor <= 4 || (output && output.value < -0.45)) temperature *= 0.72;
  return sampleSoftmax(entries, temperature, rng);
}

export function chooseJokerDeclaration(opponentCard) {
  if (opponentCard.kind === 'strike') return { asType: 'guard', value: 13 };
  return { asType: 'strike', value: 13 };
}

export function modelInfo() {
  const one = models[1];
  if (!one) return { loaded: false, twoDeck: !!models[2] };
  return { ...one.meta, loaded: true, valueHead: !!one.wv, twoDeck: !!models[2] };
}
