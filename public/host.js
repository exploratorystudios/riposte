// host.js — RIPOSTE game host: rooms, rules enforcement, and the AI opponent.
// Runs unchanged in Node (server.js, over WebSockets) and in the browser
// (GitHub Pages build: AI games in-page, online games hosted by the creator).
import {
  makeDeck, shuffle, effective, resolveClash,
  DEFAULT_SETTINGS, sanitizeSettings,
} from './rules.js';
import { chooseCard, chooseJokerDeclaration } from './ai.js';

function randomId() {
  const c = globalThis.crypto;
  if (c && c.randomUUID) return c.randomUUID();
  const bytes = new Uint8Array(16);
  if (c && c.getRandomValues) c.getRandomValues(bytes);
  else for (let i = 0; i < 16; i++) bytes[i] = Math.floor(Math.random() * 256);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

export function createHost() {
  const rooms = new Map(); // code -> room

  // ---- Room state ----------------------------------------------------------

  const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789'; // no easily-confused chars
  function newCode(preferred) {
    if (preferred && /^[A-Z0-9]{4}$/.test(preferred) && !rooms.has(preferred)) return preferred;
    let code;
    do {
      code = Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
    } while (rooms.has(code));
    return code;
  }

  function freshPlayer(slot, settings) {
    const deck = shuffle(makeDeck(slot, settings.jokers, settings.decks));
    const hand = deck.splice(0, settings.handSize);
    return {
      slot,
      token: randomId(),
      conn: null,  // live connection (WebSocket wrapper, PeerJS link or local page)
      connected: false,
      vigor: settings.startVigor,
      draw: deck,
      discard: [],
      hand,
      committed: null,        // card object the player locked this round
      declaration: null,      // { asType, value } for a joker
      name: null,
      isBot: false,
    };
  }

  function createRoom(settings, preferredCode) {
    const code = newCode(preferredCode);
    const room = {
      code,
      settings: settings || { ...DEFAULT_SETTINGS },
      players: [null, null],
      phase: 'lobby',         // lobby | selecting | declaring | gameover
      round: 0,
      lastClash: null,
      history: [],
      winner: null,
      suddenDeath: false,
      createdAt: Date.now(),
    };
    rooms.set(code, room);
    return room;
  }

  // Deal a fresh match to the players already seated in the room.
  // IMPORTANT: this must NOT replace the player objects — doing so would drop
  // their live sockets/tokens and leave them stranded in the lobby.
  function dealMatch(room) {
    const s = room.settings;
    for (const p of room.players) {
      if (!p) continue;
      const deck = shuffle(makeDeck(p.slot, s.jokers, s.decks));
      p.hand = deck.splice(0, s.handSize);
      p.draw = deck;
      p.discard = [];
      p.vigor = s.startVigor;
      p.committed = null;
      p.declaration = null;
    }
    room.phase = 'selecting';
    room.round = 1;
    room.winner = null;
    room.suddenDeath = false;
    room.lastClash = null;
    room.history = [];
  }

  // ---- Drawing & fatigue ---------------------------------------------------
  function drawToFull(player, settings) {
    const events = [];
    while (player.hand.length < settings.handSize) {
      if (player.draw.length === 0) {
        if (player.discard.length === 0) break; // genuinely out of cards
        // Draw pile ran out: reshuffle discard, pay the fatigue toll.
        player.draw = shuffle(player.discard);
        player.discard = [];
        if (settings.fatigue > 0) {
          player.vigor -= settings.fatigue;
          events.push({ slot: player.slot, amount: settings.fatigue });
        }
      }
      player.hand.push(player.draw.pop());
    }
    return events;
  }

  // ---- Round resolution ----------------------------------------------------
  function resolveRound(room) {
    const [pA, pB] = room.players;
    const ea = effective(pA.committed, pA.declaration);
    const eb = effective(pB.committed, pB.declaration);
    const result = resolveClash(ea, eb);

    pA.vigor -= result.dA;
    pB.vigor -= result.dB;

    // Cards go to their owner's discard.
    pA.discard.push(pA.committed);
    pB.discard.push(pB.committed);

    const revealed = {
      type: result.type,
      riposte: result.riposte,
      striker: result.striker,
      cards: [
        { card: pA.committed, effective: ea },
        { card: pB.committed, effective: eb },
      ],
      damage: [result.dA, result.dB],
      fatigue: [],
    };
    room.history.push({
      cards: [pA.committed, pB.committed],
      effective: [ea, eb],
      damage: [result.dA, result.dB],
    });


    // Decide game over from the clash itself (before drawing).
    let winner = checkWinner(room, result.type === 'strike-strike');

    if (winner === null && !room.suddenDeath) {
      // Refill hands; fatigue here can also end the game.
      const fa = drawToFull(pA, room.settings);
      const fb = drawToFull(pB, room.settings);
      revealed.fatigue = [...fa, ...fb];
      if (fa.length || fb.length) winner = checkWinner(room, false);
    }

    pA.committed = pB.committed = null;
    pA.declaration = pB.declaration = null;

    revealed.vigor = [pA.vigor, pB.vigor];

    if (winner === 'sudden-death') {
      beginSuddenDeath(room);
      revealed.suddenDeath = true;
      revealed.vigor = [pA.vigor, pB.vigor];
    } else if (winner !== null) {
      room.phase = 'gameover';
      room.winner = winner;
      revealed.winner = winner;
    } else {
      room.phase = 'selecting';
      room.round += 1;
      if (room.suddenDeath) {
        // A sudden-death clash that settled nothing: go again, fresh hands.
        beginSuddenDeath(room);
      }
    }

    room.lastClash = revealed;
    return revealed;
  }

  // Returns 0, 1 (winning slot), 'sudden-death', or null.
  function checkWinner(room, fromStrikeStrike) {
    const [a, b] = room.players;
    const aDead = a.vigor <= 0;
    const bDead = b.vigor <= 0;
    if (aDead && bDead) {
      if (a.vigor > b.vigor) { a.vigor = 1; b.vigor = Math.min(b.vigor, 0); return 0; }
      if (b.vigor > a.vigor) { b.vigor = 1; a.vigor = Math.min(a.vigor, 0); return 1; }
      return 'sudden-death'; // exact tie
    }
    if (aDead) return 1;
    if (bDead) return 0;
    return null;
  }

  function beginSuddenDeath(room) {
    room.suddenDeath = true;
    const s = room.settings;
    for (const p of room.players) {
      const deck = shuffle(makeDeck(p.slot, s.jokers, s.decks));
      p.hand = deck.splice(0, s.handSize);
      p.draw = deck;
      p.discard = [];
      p.vigor = 1; // one clean clash decides it
      p.committed = null;
      p.declaration = null;
    }
    room.phase = 'selecting';
  }

  // ---- Messaging -----------------------------------------------------------
  function send(conn, msg) {
    if (conn) conn.send(msg);
  }

  function publicPlayer(p, isYou) {
    if (!p) return null;
    return {
      slot: p.slot,
      vigor: p.vigor,
      connected: p.connected,
      handCount: p.hand.length,
      drawCount: p.draw.length,
      discardCount: p.discard.length,
      committed: p.committed !== null,
      name: p.name,
      isBot: p.isBot,
      hand: isYou ? p.hand : undefined,
    };
  }

  function broadcastState(room) {
    for (const p of room.players) {
      if (!p || !p.conn) continue;
      send(p.conn, {
        type: 'state',
        code: room.code,
        phase: room.phase,
        you: p.slot,
        round: room.round,
        suddenDeath: room.suddenDeath,
        winner: room.winner,
        settings: room.settings,
        players: [publicPlayer(room.players[0], p.slot === 0), publicPlayer(room.players[1], p.slot === 1)],
      });
    }
  }

  function broadcastClash(room, revealed) {
    for (const p of room.players) {
      if (!p || !p.conn) continue;
      send(p.conn, { type: 'clash', you: p.slot, clash: revealed });
    }
  }

  // After both have committed, either ask jokers to declare or resolve now.
  function advanceAfterCommit(room) {
    const [a, b] = room.players;
    if (!a.committed || !b.committed) return;

    const jokerSlots = [];
    if (a.committed.kind === 'joker' && !a.declaration) jokerSlots.push(0);
    if (b.committed.kind === 'joker' && !b.declaration) jokerSlots.push(1);

    if (jokerSlots.length > 0) {
      room.phase = 'declaring';
      for (const p of room.players) {
        if (!p || !p.conn) continue;
        if (jokerSlots.includes(p.slot)) {
          const opp = room.players[1 - p.slot];
          send(p.conn, {
            type: 'declare',
            // The joker player sees the opponent's card before declaring.
            opponentCard: opp.committed,
          });
        } else {
          send(p.conn, { type: 'waitingDeclare' });
        }
      }
      scheduleBotDeclaration(room);
      return;
    }

    const revealed = resolveRound(room);
    broadcastClash(room, revealed);
    broadcastState(room);
    scheduleBotTurn(room);
  }

  // ---- Neural opponent ----------------------------------------------------
  // Bot decisions are scheduled like remote player input. The policy encoder in
  // ai.js receives only its own hand and public information.
  function scheduleBotTurn(room) {
    const bot = room.players.find((p) => p && p.isBot);
    if (!bot || room.phase !== 'selecting' || bot.committed || room.botTimer) return;
    const expectedRound = room.round;
    room.botTimer = setTimeout(() => {
      room.botTimer = null;
      if (!rooms.has(room.code) || room.phase !== 'selecting' || room.round !== expectedRound || bot.committed) return;
      const card = chooseCard(room, bot.slot);
      if (!card) return;
      bot.hand = bot.hand.filter((c) => c.id !== card.id);
      bot.committed = card;
      bot.declaration = null;
      broadcastState(room);
      advanceAfterCommit(room);
    }, 450 + Math.floor(Math.random() * 500));
  }

  function scheduleBotDeclaration(room) {
    const bot = room.players.find((p) => p && p.isBot);
    if (!bot || room.phase !== 'declaring' || !bot.committed ||
        bot.committed.kind !== 'joker' || bot.declaration || room.botDeclareTimer) return;
    room.botDeclareTimer = setTimeout(() => {
      room.botDeclareTimer = null;
      if (!rooms.has(room.code) || room.phase !== 'declaring' || bot.declaration) return;
      bot.declaration = chooseJokerDeclaration(room.players[1 - bot.slot].committed);
      const pending = room.players.some(
        (p) => p.committed && p.committed.kind === 'joker' && !p.declaration
      );
      if (!pending) {
        const revealed = resolveRound(room);
        broadcastClash(room, revealed);
        broadcastState(room);
        scheduleBotTurn(room);
      } else {
        broadcastState(room);
      }
    }, 500 + Math.floor(Math.random() * 350));
  }

  // ---- Connection handling -------------------------------------------------
  // A connection is any object with send(msg) and a mutable `meta` field. The
  // Node server wraps WebSockets; the browser wraps PeerJS links or the page itself.
  function handleClose(conn) {
    const { code, slot } = conn.meta || {};
    const room = rooms.get(code);
    if (!room) return;
    const p = room.players[slot];
    if (p && p.conn === conn) {
      p.connected = false;
      p.conn = null;
    }
    broadcastState(room);
  }

  function handleMessage(conn, msg) {
    if (!conn.meta) conn.meta = { code: null, slot: null };
    switch (msg.type) {
      case 'create': {
        const settings = sanitizeSettings(msg.settings);
        const room = createRoom(settings, msg.code);
        const player = freshPlayer(0, settings);
        player.conn = conn;
        player.connected = true;
        room.players[0] = player;
        conn.meta = { code: room.code, slot: 0 };
        send(conn, { type: 'joined', code: room.code, you: 0, token: player.token });
        broadcastState(room);
        break;
      }
      case 'createAI': {
        const settings = sanitizeSettings(msg.settings);
        const room = createRoom(settings);
        const human = freshPlayer(0, settings);
        human.conn = conn;
        human.connected = true;
        human.name = 'You';
        const bot = freshPlayer(1, settings);
        bot.connected = true;
        bot.isBot = true;
        bot.name = 'Riposte AI';
        room.players = [human, bot];
        conn.meta = { code: room.code, slot: 0 };
        send(conn, { type: 'joined', code: room.code, you: 0, token: human.token });
        dealMatch(room);
        broadcastState(room);
        scheduleBotTurn(room);
        break;
      }
      case 'join': {
        const code = (msg.code || '').toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) return send(conn, { type: 'error', message: 'No room with that code.' });
        if (room.players[1] && room.players[1].connected) {
          return send(conn, { type: 'error', message: 'That room is full.' });
        }
        let player = room.players[1];
        if (!player) {
          player = freshPlayer(1, room.settings);
          room.players[1] = player;
        }
        player.conn = conn;
        player.connected = true;
        conn.meta = { code, slot: 1 };
        send(conn, { type: 'joined', code, you: 1, token: player.token });

        // Both present and still in lobby -> start the match.
        if (room.phase === 'lobby' && room.players[0] && room.players[1]) {
          dealMatch(room);
        }
        broadcastState(room);
        break;
      }
      case 'reconnect': {
        const code = (msg.code || '').toUpperCase().trim();
        const room = rooms.get(code);
        if (!room) return send(conn, { type: 'error', message: 'That room no longer exists.', fatal: true });
        const p = room.players.find((pl) => pl && pl.token === msg.token);
        if (!p) return send(conn, { type: 'error', message: 'Could not rejoin that room.', fatal: true });
        p.conn = conn;
        p.connected = true;
        conn.meta = { code, slot: p.slot };
        send(conn, { type: 'joined', code, you: p.slot, token: p.token });
        // Replay the last clash so a reconnecting player isn't left mid-animation.
        if (room.lastClash) send(conn, { type: 'clash', you: p.slot, clash: room.lastClash, silent: true });
        broadcastState(room);
        break;
      }
      case 'play': {
        const room = rooms.get(conn.meta.code);
        if (!room || room.phase !== 'selecting') return;
        const p = room.players[conn.meta.slot];
        if (!p || p.committed) return;
        const card = p.hand.find((c) => c.id === msg.cardId);
        if (!card) return;
        p.hand = p.hand.filter((c) => c.id !== msg.cardId);
        p.committed = card;
        p.declaration = null;
        broadcastState(room);
        advanceAfterCommit(room);
        break;
      }
      case 'unplay': {
        // Allow taking a card back while waiting, as long as we haven't revealed.
        const room = rooms.get(conn.meta.code);
        if (!room || room.phase !== 'selecting') return;
        const p = room.players[conn.meta.slot];
        if (!p || !p.committed) return;
        p.hand.push(p.committed);
        p.committed = null;
        p.declaration = null;
        broadcastState(room);
        break;
      }
      case 'declareJoker': {
        const room = rooms.get(conn.meta.code);
        if (!room || room.phase !== 'declaring') return;
        const p = room.players[conn.meta.slot];
        if (!p || !p.committed || p.committed.kind !== 'joker' || p.declaration) return;
        const asType = msg.asType === 'guard' ? 'guard' : 'strike';
        let value = parseInt(msg.value, 10);
        if (!Number.isFinite(value)) return;
        value = Math.max(1, Math.min(13, value));
        p.declaration = { asType, value };

        // Resolve once every joker in play has been declared.
        const pending = room.players.some(
          (pl) => pl.committed && pl.committed.kind === 'joker' && !pl.declaration
        );
        if (!pending) {
          const revealed = resolveRound(room);
          broadcastClash(room, revealed);
          broadcastState(room);
          scheduleBotTurn(room);
        } else {
          broadcastState(room);
        }
        break;
      }
      case 'rematch': {
        const room = rooms.get(conn.meta.code);
        if (!room || room.phase !== 'gameover') return;
        const p = room.players[conn.meta.slot];
        if (p) p.rematchReady = true;
        const opp = room.players[1 - conn.meta.slot];
        // Need both still-connected players to agree before re-dealing.
        const oppConnected = opp && opp.connected;
        if (opp && opp.isBot) opp.rematchReady = true;
        if (!oppConnected || opp.rematchReady) {
          for (const pl of room.players) if (pl) pl.rematchReady = false;
          dealMatch(room); // dealMatch keeps sockets/tokens intact
          broadcastState(room);
          scheduleBotTurn(room);
        } else {
          // Let the opponent know a rematch is waiting on them.
          send(opp.conn, { type: 'rematchWanted' });
          send(p.conn, { type: 'rematchPending' });
        }
        break;
      }
      case 'leave': {
        const room = rooms.get(conn.meta.code);
        if (!room) return;
        const slot = conn.meta.slot;
        const opp = room.players[1 - slot];
        // Tear down the leaver's seat.
        room.players[slot] = null;
        conn.meta = { code: null, slot: null };
        if (opp && opp.conn) {
          send(opp.conn, { type: 'opponentLeft' });
        }
        if (opp && opp.isBot) {
          clearTimeout(room.botTimer);
          clearTimeout(room.botDeclareTimer);
          rooms.delete(room.code);
          break;
        }
        // If nobody's left, drop the room.
        if (!room.players.some((p) => p && p.connected)) rooms.delete(room.code);
        break;
      }
    }
  }

  // Drop abandoned rooms (no connected humans) after a grace period.
  function sweep(graceMs = 10 * 60 * 1000) {
    const now = Date.now();
    for (const [code, room] of rooms) {
      const anyConnected = room.players.some((p) => p && !p.isBot && p.connected);
      if (!anyConnected && now - (room.emptiedAt || (room.emptiedAt = now)) > graceMs) {
        clearTimeout(room.botTimer);
        clearTimeout(room.botDeclareTimer);
        rooms.delete(code);
      }
      if (anyConnected) room.emptiedAt = null;
    }
  }

  return { rooms, handleMessage, handleClose, sweep };
}
