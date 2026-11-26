// rules.js — RIPOSTE rules engine. Single source of truth, fully authoritative.
// Pure functions only; no networking here so the rules stay verifiable in isolation.

export const START_VIGOR = 15;
export const HAND_SIZE = 5;
export const FATIGUE_DAMAGE = 2;

// ---- Deck construction ---------------------------------------------------
// Player A (slot 0): Hearts = STRIKES, Spades = GUARDS, + 1 Joker
// Player B (slot 1): Diamonds = STRIKES, Clubs = GUARDS, + 1 Joker
// Color is what matters mechanically: RED = strike, BLACK = guard.
// Two-deck mode gives each player two copies of every card (and two Jokers).
// Copies after the first get a `-cN` id suffix so every card id stays unique.
export function makeDeck(slot, includeJoker = true, decks = 1) {
  const strikeSuit = slot === 0 ? 'hearts' : 'diamonds';
  const guardSuit = slot === 0 ? 'spades' : 'clubs';
  const cards = [];
  for (let c = 0; c < decks; c++) {
    const sfx = c === 0 ? '' : `-c${c}`;
    for (let v = 1; v <= 13; v++) {
      cards.push({ id: `${slot}-s-${v}${sfx}`, kind: 'strike', value: v, suit: strikeSuit, color: 'red' });
    }
    for (let v = 1; v <= 13; v++) {
      cards.push({ id: `${slot}-g-${v}${sfx}`, kind: 'guard', value: v, suit: guardSuit, color: 'black' });
    }
    if (includeJoker) {
      cards.push({ id: `${slot}-joker${sfx}`, kind: 'joker', value: 0, suit: 'joker', color: 'gold' });
    }
  }
  return cards;
}

// Default room settings, plus a clamp helper so the server can trust any input.
export const DEFAULT_SETTINGS = { startVigor: 15, jokers: true, fatigue: 2, handSize: 5, decks: 1 };
export const SETTINGS_BOUNDS = {
  startVigor: { min: 12, max: 50 },
  fatigue: { min: 0, max: 5 },
  handSize: { min: 4, max: 7 },
  decks: { min: 1, max: 2 },
};
export function sanitizeSettings(raw = {}) {
  const clamp = (v, b, d) => {
    const n = Math.round(Number(v));
    return Number.isFinite(n) ? Math.max(b.min, Math.min(b.max, n)) : d;
  };
  return {
    startVigor: clamp(raw.startVigor, SETTINGS_BOUNDS.startVigor, DEFAULT_SETTINGS.startVigor),
    fatigue: clamp(raw.fatigue, SETTINGS_BOUNDS.fatigue, DEFAULT_SETTINGS.fatigue),
    handSize: clamp(raw.handSize, SETTINGS_BOUNDS.handSize, DEFAULT_SETTINGS.handSize),
    decks: clamp(raw.decks, SETTINGS_BOUNDS.decks, DEFAULT_SETTINGS.decks),
    jokers: raw.jokers === undefined ? DEFAULT_SETTINGS.jokers : !!raw.jokers,
  };
}

export function shuffle(arr, rng = Math.random) {
  const a = arr.slice();
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Resolve a committed card + (optional) joker declaration into its effective form.
export function effective(card, declaration) {
  if (card.kind === 'joker') {
    return { kind: declaration.asType, value: declaration.value, joker: true };
  }
  return { kind: card.kind, value: card.value, joker: false };
}

// Core clash resolution. ea / eb are EFFECTIVE cards ({kind, value}).
// Returns damage dealt to each side plus a descriptive result type.
//   dA = damage taken by player A (slot 0)
//   dB = damage taken by player B (slot 1)
export function resolveClash(ea, eb) {
  // Strike vs Strike — both blades, no guard. Each takes the OPPONENT's strike value.
  if (ea.kind === 'strike' && eb.kind === 'strike') {
    return { dA: eb.value, dB: ea.value, type: 'strike-strike', riposte: false, striker: 'both' };
  }
  // Guard vs Guard — both turtle, nothing happens.
  if (ea.kind === 'guard' && eb.kind === 'guard') {
    return { dA: 0, dB: 0, type: 'guard-guard', riposte: false, striker: null };
  }
  // Mixed: exactly one strike, one guard.
  if (ea.kind === 'strike') {
    // A strikes, B guards.
    if (ea.value > eb.value) {
      return { dA: 0, dB: ea.value - eb.value, type: 'pierce', riposte: false, striker: 'A' };
    }
    // Guard >= Strike  ->  Riposte! The striker (A) takes Guard - Strike.
    return { dA: eb.value - ea.value, dB: 0, type: 'riposte', riposte: true, striker: 'A' };
  } else {
    // B strikes, A guards.
    if (eb.value > ea.value) {
      return { dA: eb.value - ea.value, dB: 0, type: 'pierce', riposte: false, striker: 'B' };
    }
    return { dA: 0, dB: ea.value - eb.value, type: 'riposte', riposte: true, striker: 'B' };
  }
}

export const RANK_LABEL = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
