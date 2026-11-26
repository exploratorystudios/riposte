/* game.js — RIPOSTE client. Talks to the authoritative game host (the Node server,
 * or host.js running in the browser on static hosting),
 * renders the board, and choreographs the Clash reveal with ClashFX. */

const RANK_LABEL = ['', 'A', '2', '3', '4', '5', '6', '7', '8', '9', '10', 'J', 'Q', 'K'];
const SUIT_GLYPH = { hearts: '♥', diamonds: '♦', spades: '♠', clubs: '♣', joker: '🃏' };
let vigorMax = 15; // the room's starting Vigor; the bar is scaled to this

// ---- DOM helpers ---------------------------------------------------------
const $ = (id) => document.getElementById(id);
const screens = {
  home: $('screen-home'),
  lobby: $('screen-lobby'),
  game: $('screen-game'),
};
function showScreen(name) {
  for (const k in screens) screens[k].classList.toggle('active', k === name);
}

// ---- State ---------------------------------------------------------------
let ws = null;
let you = 0;
let code = null;
let token = null;
let state = null;
let animating = false;
let pendingState = null;
let myCommittedCard = null;   // the card object I locked locally (so I can show its back)
let youSlotBusy = false;      // a play animation is flying into my slot
let oppSlotBusy = false;      // a play animation is flying into the opponent's slot
let reconnecting = false;

// ---- Connection layer ----------------------------------------------------
// One send()/handle() pair over two backends:
//  • server — the Node server (npm start, LAN play). The host lives there and
//    we talk to it over a WebSocket.
//  • static — no server, e.g. GitHub Pages. The game host (host.js) runs in
//    this page: AI duels are fully local, and online duels are hosted by the
//    creator's browser, with the guest linked directly over WebRTC (PeerJS).
const PEER_PREFIX = 'riposte-v1-';
const PEERJS_URL = 'https://cdn.jsdelivr.net/npm/peerjs@1.5.4/dist/peerjs.min.js';
const CODE_CHARS = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
// What a remote guest may ask of a browser host (never create/createAI).
const REMOTE_ALLOWED = new Set(['join', 'reconnect', 'play', 'unplay', 'declareJoker', 'rematch', 'leave', 'ping']);
const PING_MS = 4000, LINK_TIMEOUT_MS = 12000;

let transport = null;   // 'server' | 'static' (null while detecting)
let role = null;        // static mode: 'ai' | 'host' | 'guest'
let outbox = [];        // messages sent before detection finished
let leaving = false;

// Static-mode state
let hostReady = null;   // Promise<host> for the in-page game host
let localHost = null;
let peer = null;        // our PeerJS peer
let hostLink = null;    // guest: data connection to the host
let hostPing = null;
let lastHostSeen = 0;
let hostRetries = 0;
// The page's own seat at an in-page host. JSON round-trip mimics the network
// so the UI never shares live objects with the host.
const localConn = { meta: null, send: (msg) => { const copy = JSON.parse(JSON.stringify(msg)); setTimeout(() => handle(copy), 0); } };

async function connect() {
  transport = (await detectServer()) ? 'server' : 'static';
  if (transport === 'server') connectSocket();
  else bootStatic();
  const queued = outbox; outbox = [];
  queued.forEach(send);
}

async function detectServer() {
  try {
    const r = await fetch('server-info', { cache: 'no-store' });
    if (!r.ok) return false;
    return (await r.json()).server === 'riposte';
  } catch { return false; }
}

function send(obj) {
  if (transport === 'server') {
    if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
  } else if (transport === 'static') {
    sendStatic(obj);
  } else {
    outbox.push(obj);
  }
}

// -- server backend --
function connectSocket() {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  ws = new WebSocket(`${proto}://${location.host}`);

  ws.addEventListener('open', () => {
    reconnecting = false;
    // Attempt to rejoin a room we were in.
    const saved = loadSession();
    if (saved && saved.code && saved.token) {
      code = saved.code; token = saved.token;
      ws.send(JSON.stringify({ type: 'reconnect', code, token }));
    }
  });

  ws.addEventListener('message', (ev) => {
    let msg;
    try { msg = JSON.parse(ev.data); } catch { return; }
    handle(msg);
  });

  ws.addEventListener('close', () => {
    // Network blip — try to come back.
    if (!reconnecting && !leaving) {
      reconnecting = true;
      setStatus('Connection lost — reconnecting…');
      setTimeout(connectSocket, 1200);
    }
  });
}

// -- static backend --
function bootStatic() {
  ensureLocalHost(); // warm up now so "Challenge the AI" starts instantly
  const saved = loadSession();
  if (saved && saved.role === 'guest' && saved.code && saved.token) {
    // The host's page is still up; rejoin it.
    role = 'guest'; code = saved.code; token = saved.token;
    sendStatic({ type: 'reconnect', code, token });
  } else if (saved) {
    clearSession(); // an in-page room (AI or hosted) can't survive a reload
  }
}

function ensureLocalHost() {
  if (!hostReady) {
    hostReady = (async () => {
      const [{ createHost }, ai] = await Promise.all([import('./host.js'), import('./ai.js')]);
      const models = {};
      await Promise.all([[1, 'ai-model.json'], [2, 'ai-model-2deck.json']].map(async ([decks, file]) => {
        try { const r = await fetch(file); if (r.ok) models[decks] = await r.json(); } catch {}
      }));
      ai.setModels(models);
      localHost = createHost();
      return localHost;
    })();
    hostReady.catch(() => { hostReady = null; });
  }
  return hostReady;
}

async function sendStatic(obj) {
  try {
    switch (obj.type) {
      case 'createAI':
        role = 'ai';
        (await ensureLocalHost()).handleMessage(localConn, obj);
        return;
      case 'create': {
        role = 'host';
        const host = await ensureLocalHost();
        const roomCode = await openHostPeer();
        host.handleMessage(localConn, { ...obj, code: roomCode });
        return;
      }
      case 'join':
        role = 'guest';
        hostRetries = 0;
        await linkToHost(obj.code, obj);
        return;
      case 'reconnect':
        await linkToHost(obj.code, obj);
        return;
    }
    if (role === 'guest') {
      if (hostLink && hostLink.open) hostLink.send(obj);
    } else if (localHost) {
      localHost.handleMessage(localConn, obj);
    }
  } catch (err) {
    const fatal = obj.type === 'create' || obj.type === 'reconnect';
    handle({ type: 'error', message: err.message || 'Something went wrong.', fatal });
  }
}

function loadPeerJS() {
  if (!loadPeerJS.promise) {
    loadPeerJS.promise = new Promise((resolve, reject) => {
      if (window.Peer) return resolve(window.Peer);
      const s = document.createElement('script');
      s.src = PEERJS_URL;
      s.async = true;
      s.onload = () => (window.Peer ? resolve(window.Peer) : reject(new Error('Online play failed to load.')));
      s.onerror = () => { loadPeerJS.promise = null; reject(new Error('Online play needs an internet connection.')); };
      document.head.appendChild(s);
    });
  }
  return loadPeerJS.promise;
}

function friendlyPeerError(err) {
  const map = {
    'browser-incompatible': 'This browser does not support online play.',
    'network': 'Could not reach the matchmaking service. Check your connection.',
    'server-error': 'The matchmaking service is unavailable right now. Try again shortly.',
    'socket-error': 'Could not reach the matchmaking service. Check your connection.',
    'socket-closed': 'Lost the matchmaking service. Try again.',
  };
  return new Error(map[err && err.type] || 'Online play is unavailable right now.');
}

// Open a PeerJS peer (with a fixed id, or a random one when id is null).
function openPeer(Peer, id) {
  return new Promise((resolve, reject) => {
    const p = id ? new Peer(id, { debug: 0 }) : new Peer({ debug: 0 });
    const fail = (err) => { p.destroy(); reject(err); };
    p.once('open', () => {
      p.off('error', fail);
      p.on('error', (err) => console.warn('[Riposte] peer:', err.type || err));
      // Lost the matchmaking server: live duels continue; re-register so the
      // room code stays reachable for (re)joining guests.
      p.on('disconnected', () => { if (!p.destroyed && !leaving) p.reconnect(); });
      resolve(p);
    });
    p.once('error', fail);
  });
}

function randomCode() {
  return Array.from({ length: 4 }, () => CODE_CHARS[Math.floor(Math.random() * CODE_CHARS.length)]).join('');
}

// Host: claim a room code as our peer id and accept guests on it.
async function openHostPeer() {
  const Peer = await loadPeerJS();
  for (let attempt = 0; attempt < 5; attempt++) {
    const roomCode = randomCode();
    try {
      peer = await openPeer(Peer, PEER_PREFIX + roomCode);
      peer.on('connection', acceptGuest);
      return roomCode;
    } catch (err) {
      if (err.type !== 'unavailable-id') throw friendlyPeerError(err);
    }
  }
  throw new Error('Could not reserve a room code. Try again.');
}

function acceptGuest(dc) {
  const conn = { meta: null, send: (msg) => { if (dc.open) dc.send(msg); } };
  let lastSeen = Date.now();
  let closed = false;
  const close = () => {
    if (closed) return;
    closed = true;
    clearInterval(watch);
    localHost.handleClose(conn);
    try { dc.close(); } catch {}
  };
  dc.on('data', (msg) => {
    lastSeen = Date.now();
    if (!msg || typeof msg !== 'object' || !REMOTE_ALLOWED.has(msg.type)) return;
    if (msg.type === 'ping') return conn.send({ type: 'pong' });
    localHost.handleMessage(conn, msg);
  });
  dc.on('close', close);
  dc.on('error', close);
  // WebRTC close events are unreliable; the guest pings, so silence = gone.
  const watch = setInterval(() => { if (Date.now() - lastSeen > LINK_TIMEOUT_MS) close(); }, 3000);
}

// Guest: connect to the host's room-code peer and send the first message.
async function linkToHost(roomCode, firstMsg) {
  const Peer = await loadPeerJS();
  try {
    if (!peer || peer.destroyed) peer = await openPeer(Peer, null);
  } catch (err) { throw friendlyPeerError(err); }
  dropHostLink();

  const dc = peer.connect(PEER_PREFIX + roomCode, { serialization: 'json', reliable: true });
  await new Promise((resolve, reject) => {
    const missing = firstMsg.type === 'reconnect'
      ? 'The host has left. That room no longer exists.'
      : 'No room with that code.';
    const done = (err) => { clearTimeout(timer); peer.off('error', onErr); err ? reject(err) : resolve(); };
    const onErr = (err) => { if (err.type === 'peer-unavailable') done(new Error(missing)); };
    const timer = setTimeout(() => done(new Error(missing)), 10000);
    peer.on('error', onErr);
    dc.once('open', () => done());
  });

  hostLink = dc;
  lastHostSeen = Date.now();
  dc.on('data', (msg) => {
    lastHostSeen = Date.now();
    hostRetries = 0;
    if (msg && msg.type !== 'pong') handle(msg);
  });
  dc.on('close', () => { if (hostLink === dc) hostLost(); });
  hostPing = setInterval(() => {
    if (Date.now() - lastHostSeen > LINK_TIMEOUT_MS) return hostLost();
    if (dc.open) dc.send({ type: 'ping' });
  }, PING_MS);
  dc.send(firstMsg);
}

function dropHostLink() {
  clearInterval(hostPing);
  hostPing = null;
  if (hostLink) { const old = hostLink; hostLink = null; try { old.close(); } catch {} }
}

function hostLost() {
  dropHostLink();
  if (leaving || reconnecting) return;
  if (!code || !token) {
    handle({ type: 'error', message: 'Lost the connection to the host.', fatal: true });
    return;
  }
  reconnecting = true;
  setStatus('Connection lost — reconnecting…');
  setTimeout(async () => {
    try {
      await linkToHost(code, { type: 'reconnect', code, token });
      reconnecting = false;
    } catch (err) {
      reconnecting = false;
      if (++hostRetries < 5 && !/no longer exists/.test(err.message)) hostLost();
      else handle({ type: 'error', message: 'Lost the connection to the host.', fatal: true });
    }
  }, 1500);
}

// Closing the hosting tab ends the duel for the guest, so ask first.
window.addEventListener('beforeunload', (e) => {
  if (transport === 'static' && role === 'host' && state && state.phase !== 'gameover' && !leaving) {
    e.preventDefault();
    e.returnValue = '';
  }
});

function saveSession() { try { localStorage.setItem('riposte', JSON.stringify({ code, token, role: transport === 'static' ? role : 'server' })); } catch {} }
function loadSession() { try { return JSON.parse(localStorage.getItem('riposte')); } catch { return null; } }
function clearSession() { try { localStorage.removeItem('riposte'); } catch {} }

// ---- Incoming messages ---------------------------------------------------
function handle(msg) {
  switch (msg.type) {
    case 'joined':
      you = msg.you; code = msg.code; token = msg.token;
      saveSession();
      $('lobby-code').textContent = code;
      break;
    case 'state':
      if (animating) { pendingState = msg; }
      else applyState(msg);
      break;
    case 'clash':
      if (msg.silent) { /* reconnect replay — skip animation */ break; }
      runClash(msg);
      break;
    case 'declare':
      openJokerModal(msg.opponentCard);
      break;
    case 'waitingDeclare':
      setStatus('Your opponent is invoking their Joker…');
      break;
    case 'rematchWanted':
      $('btn-rematch').textContent = 'Accept rematch';
      $('rematch-status').textContent = 'Your opponent wants a rematch!';
      break;
    case 'rematchPending':
      $('rematch-status').textContent = 'Waiting for your opponent to accept…';
      break;
    case 'pong':
      break;
    case 'opponentLeft':
      showOpponentLeft();
      break;
    case 'error':
      if (msg.fatal) { clearSession(); code = null; token = null; showScreen('home'); }
      $('home-error').textContent = msg.message || 'Something went wrong.';
      break;
  }
}

// ---- Applying state ------------------------------------------------------
function applyState(msg) {
  const prev = state;
  state = msg;
  you = msg.you;
  code = msg.code;
  if (msg.settings) vigorMax = msg.settings.startVigor;

  if (msg.phase === 'lobby') {
    showScreen('lobby');
    $('lobby-code').textContent = msg.code;
    renderLobbySettings(msg.settings);
    const oppHere = msg.players[1 - you] && msg.players[1 - you].connected;
    $('lobby-status').textContent = oppHere ? 'Challenger found! Beginning…' : 'Waiting for a challenger…';
    return;
  }

  // We are in (or entering) a live match.
  showScreen('game');
  $('gameover-modal').classList.remove('active');

  // Fresh round began (phase selecting and our committed cleared) -> reset local pick.
  const me = msg.players[you];
  if (msg.phase === 'selecting' && !me.committed) { myCommittedCard = null; youSlotBusy = false; oppSlotBusy = false; }

  // Only diff against the previous state if it was the same room & match phase
  // continuity makes sense — otherwise treat everything as a fresh deal.
  const prevForDiff = prev && prev.code === msg.code ? prev : null;
  renderBoard(msg, prevForDiff);

  if (msg.phase === 'gameover') {
    showGameOver(msg);
  }
}

function renderBoard(msg, prev) {
  const me = msg.players[you];
  const opp = msg.players[1 - you];
  const prevMe = prev ? prev.players[you] : null;
  const prevOpp = prev ? prev.players[1 - you] : null;

  // Vigor
  updateVigor('you', me.vigor);
  updateVigor('opp', opp.vigor);
  $('opp-name').textContent = opp.name || 'Opponent';

  // Piles & decks
  $('you-draw').textContent = me.drawCount;
  $('you-discard').textContent = me.discardCount;
  $('opp-hand').textContent = opp.handCount;
  $('opp-draw').textContent = opp.drawCount;
  $('opp-discard').textContent = opp.discardCount;
  $('opp-conn').classList.toggle('off', !opp.connected);
  $('you-deck').classList.toggle('empty', me.drawCount === 0);
  $('opp-deck').classList.toggle('empty', opp.drawCount === 0);

  // Round banner
  $('round-banner').textContent = msg.suddenDeath ? 'SUDDEN DEATH' : `Round ${msg.round}`;
  $('round-banner').style.color = msg.suddenDeath ? 'var(--red-bright)' : '';

  // Opponent face-down hand (incremental, with deal-from-deck animation)
  renderOppHand(opp, prevOpp);

  // Played slots
  const youSlot = $('played-you');
  const oppSlot = $('played-opp');
  if (!animating) {
    // Don't disturb a slot while its play animation is still in flight.
    if (!youSlotBusy) youSlot.innerHTML = me.committed ? backHTML() : '';

    const oppJustPlayed = opp.committed && prevOpp && !prevOpp.committed;
    if (oppJustPlayed) {
      oppSlotBusy = true;
      oppSlot.innerHTML = '';
      const fromR = $('opp-hand-row').getBoundingClientRect();
      const toR = oppSlot.getBoundingClientRect();
      flyCard({
        fromRect: { left: fromR.left + fromR.width / 2 - toR.width / 2, top: fromR.top, width: toR.width, height: toR.height },
        toRect: toR, startBack: true, flipTo: null,
        // If a clash reveal has already taken over the slot, leave it alone.
        onDone: () => { oppSlotBusy = false; if (!animating) oppSlot.innerHTML = backHTML(); },
      });
    } else if (!oppSlotBusy) {
      oppSlot.innerHTML = opp.committed ? backHTML() : '';
    }
  }

  // Your hand (incremental, with deal-from-deck animation)
  renderHand(me, msg.phase, prevMe);

  // Status line
  if (msg.phase === 'selecting') {
    if (me.committed && !opp.committed) setStatus('Locked in. Waiting for your opponent…');
    else if (!me.committed && opp.committed) setStatus('Your opponent has chosen. Your move.');
    else if (!me.committed) setStatus('Choose your card.');
    else setStatus('Revealing…');
  }
}

function renderHand(me, phase, prevMe) {
  const handEl = $('your-hand');
  const locked = me.committed || phase !== 'selecting';
  handEl.classList.toggle('locked', !!locked);
  if (!me.hand) { handEl.innerHTML = ''; return; }

  const desired = new Set(me.hand.map((c) => c.id));
  const existing = new Map([...handEl.children].map((el) => [el.dataset.id, el]));

  // Drop cards no longer held.
  for (const [id, el] of existing) if (!desired.has(id)) el.remove();

  // Build / reorder to match hand order; collect freshly-dealt cards.
  const fresh = [];
  for (const card of me.hand) {
    let el = existing.get(card.id);
    if (!el) {
      el = cardEl(card);
      el.dataset.id = card.id;
      fresh.push(el);
    }
    el.onclick = locked ? null : () => onPlayCard(card, el);
    handEl.appendChild(el); // re-append enforces order
  }

  layoutFan(handEl);

  if (fresh.length) {
    const deckRect = deckOrigin($('you-deck'));
    // Measure after the fan layout settles, then deal each from the deck.
    requestAnimationFrame(() => {
      fresh.forEach((el, k) => {
        const toRect = el.getBoundingClientRect();
        if (!toRect.width) return;
        const faceClone = el.cloneNode(true);
        faceClone.style.opacity = '1';
        el.style.opacity = '0';
        flyCard({
          fromRect: deckRect, toRect,
          faceClone,
          startBack: true, flipTo: 'front', delay: k * 140, arc: 70, duration: 720, hold: 0.28,
          tiltX: 36, tiltRz: -6, // match the you-deck's tilt
          onDone: () => { el.style.opacity = ''; },
        });
      });
    });
  }
}

// The deck's on-screen origin for a fly: its natural (un-foreshortened) card
// footprint, centred on where the tilted deck actually sits.
function deckOrigin(deckEl) {
  const r = deckEl.getBoundingClientRect();
  const w = deckEl.offsetWidth, h = deckEl.offsetHeight;
  return { left: r.left + r.width / 2 - w / 2, top: r.top + r.height / 2 - h / 2, width: w, height: h };
}

function renderOppHand(opp, prevOpp) {
  const row = $('opp-hand-row');
  const want = opp.handCount;
  let have = row.children.length;
  while (have < want) { const m = document.createElement('div'); m.className = 'mini-card'; row.appendChild(m); have++; }
  while (have > want) { row.lastChild.remove(); have--; }
  layoutFanMini(row);

  const prevCount = prevOpp ? prevOpp.handCount : 0;
  const delta = want - prevCount;
  if (delta > 0) {
    const deckRect = deckOrigin($('opp-deck'));
    const minis = [...row.children];
    const newOnes = minis.slice(minis.length - delta);
    requestAnimationFrame(() => {
      newOnes.forEach((m, k) => {
        const toRect = m.getBoundingClientRect();
        if (!toRect.width) return;
        m.style.opacity = '0';
        flyCard({
          fromRect: deckRect, toRect, startBack: true, flipTo: null,
          delay: k * 140, arc: 45, duration: 720, hold: 0.28, tiltX: 36, tiltRz: 6, // match the opp-deck's tilt
          onDone: () => { m.style.opacity = ''; },
        });
      });
    });
  }
}

// Fan the held cards in 3D via CSS vars (read by .your-hand .card).
function layoutFan(handEl) {
  const cards = [...handEl.children];
  const n = cards.length;
  cards.forEach((el, i) => {
    const off = i - (n - 1) / 2;
    // Keep cards coplanar (no per-card translateZ) so none can sit in front of
    // and steal clicks from its neighbours. Depth comes only from the gentle
    // rotateX on the container.
    el.style.setProperty('--rz', (off * 3).toFixed(2) + 'deg');
    el.style.setProperty('--ry', '0deg');
    el.style.setProperty('--ty', (Math.abs(off) * 5).toFixed(1) + 'px');
    el.style.setProperty('--tz', '0px');
    el.style.zIndex = String(i + 1);
  });
}
function layoutFanMini(row) {
  const minis = [...row.children];
  const n = minis.length;
  minis.forEach((el, i) => {
    const off = i - (n - 1) / 2;
    el.style.setProperty('--rz', (off * 3).toFixed(2) + 'deg');
    el.style.setProperty('--tz', (-Math.abs(off) * 10).toFixed(1) + 'px');
  });
}

// Play a card: fly it from the hand into your slot, flipping face-down.
function onPlayCard(card, el) {
  if (myCommittedCard) return;
  myCommittedCard = card;
  const fromRect = el.getBoundingClientRect();
  const youSlot = $('played-you');
  const toRect = youSlot.getBoundingClientRect();
  el.style.visibility = 'hidden';
  youSlotBusy = true;
  youSlot.innerHTML = '';
  flyCard({
    fromRect, toRect,
    faceClone: cardEl(card),
    startBack: false, flipTo: 'back',
    // If a clash reveal has already taken over the slot, leave it alone.
    onDone: () => { youSlotBusy = false; if (!animating) youSlot.innerHTML = backHTML(); },
  });
  send({ type: 'play', cardId: card.id });
}

// Create & animate a flying card clone between two rects.
// The card holds its starting face while it swoops along an arc, then flips to
// its destination face as it settles into place.
function flyCard({ fromRect, toRect, faceClone = null, startBack = false, flipTo = null, delay = 0, duration = 540, arc = 0, tiltX = 0, tiltRz = 0, hold = 0, onDone }) {
  const clone = document.createElement('div');
  clone.className = 'fly-card';
  clone.style.left = toRect.left + 'px';
  clone.style.top = toRect.top + 'px';
  clone.style.width = toRect.width + 'px';
  clone.style.height = toRect.height + 'px';

  const inner = document.createElement('div'); inner.className = 'fly-inner';
  const front = document.createElement('div'); front.className = 'face front2';
  if (faceClone) { faceClone.style.opacity = ''; faceClone.style.visibility = ''; front.appendChild(faceClone); }
  const back = document.createElement('div'); back.className = 'face back2';
  back.innerHTML = '<div class="card-back"></div>';
  inner.appendChild(front); inner.appendChild(back);
  clone.appendChild(inner);
  document.body.appendChild(clone);

  const dx = fromRect.left - toRect.left;
  const dy = fromRect.top - toRect.top;
  const sx = toRect.width ? fromRect.width / toRect.width : 1;
  const sy = toRect.height ? fromRect.height / toRect.height : 1;
  const startRot = startBack ? 180 : 0;
  let endRot = startRot;
  if (flipTo === 'front') endRot = startBack ? 360 : 0;
  else if (flipTo === 'back') endRot = 180;

  // Hold the starting face for the entire swoop (no flip mid-flight).
  inner.style.transform = `rotateY(${startRot}deg)`;

  // Phase 1 — lift off the (tilted) deck and swoop along a lifted arc to rest.
  // The clone starts in the deck's exact 3D orientation (tiltX / tiltRz) and
  // straightens to flat as it arrives, so it reads as the top card peeling off.
  const midX = (dx * 0.5).toFixed(1);
  const midY = (dy * 0.5 - arc).toFixed(1);
  const midS = ((sx + 1) / 2).toFixed(3);
  const P = 700; // baked-in perspective, matching the deck's
  const t = (tx, ty, rx, rz, s) =>
    `translate(${tx}px,${ty}px) perspective(${P}px) rotateX(${rx}deg) rotateZ(${rz}deg) scale(${s})`;
  const deckPose = t(dx, dy, tiltX, tiltRz, `${sx.toFixed(3)},${sy.toFixed(3)}`);
  const midPct = hold + (1 - hold) * 0.5;
  const kfs = [{ transform: deckPose, offset: 0 }];
  if (hold > 0) {
    // Sit on top of the deck briefly, then accelerate off it.
    kfs.push({ transform: deckPose, offset: hold, easing: 'cubic-bezier(.4,0,.7,.4)' });
  }
  kfs.push({ transform: t(midX, midY, tiltX / 2, tiltRz / 2, `${midS},${midS}`), offset: midPct });
  kfs.push({ transform: t(0, 0, 0, 0, '1,1'), offset: 1 });
  const motion = clone.animate(kfs, { duration, delay, easing: 'ease-out', fill: 'both' });

  const done = () => { clone.remove(); if (onDone) onDone(); };

  // Phase 2 — once it has arrived, flip to its destination face (if different).
  motion.onfinish = () => {
    if (endRot === startRot) { done(); return; }
    const flip = inner.animate(
      [{ transform: `rotateY(${startRot}deg)` }, { transform: `rotateY(${endRot}deg)` }],
      { duration: 330, easing: 'cubic-bezier(.45,.05,.25,1)', fill: 'both' }
    );
    flip.onfinish = done;
  };
}

function updateVigor(who, v) {
  const pct = Math.max(0, Math.min(100, (v / vigorMax) * 100));
  $(`${who}-vigor-fill`).style.width = pct + '%';
  // Show the true value, including negative overkill (e.g. a double-KO strike).
  const num = $(`${who}-vigor`);
  num.textContent = v;
  num.classList.toggle('dead', v <= 0);
}

function setStatus(text) { $('status-line').textContent = text; }

function renderLobbySettings(s) {
  const el = $('lobby-settings');
  if (!s) { el.innerHTML = ''; return; }
  const chips = [
    `${s.startVigor} Vigor`,
    `Hand of ${s.handSize}`,
    s.decks === 2 ? 'Two decks' : 'One deck',
    s.jokers ? 'Jokers ✓' : 'No Jokers',
    s.fatigue > 0 ? `Fatigue −${s.fatigue}` : 'No Fatigue',
  ];
  el.innerHTML = chips.map((c) => `<span class="chip">${c}</span>`).join('');
}

// ---- Vector card art -----------------------------------------------------
function strikeSVG() {
  return `<svg class="glyph" viewBox="0 0 64 64" aria-hidden="true">
    <path d="M32 3 L38 15 L36.5 41 L27.5 41 L26 15 Z"/>
    <rect x="16" y="40.5" width="32" height="5.5" rx="2.5"/>
    <rect x="28.5" y="46" width="7" height="11" rx="2.5"/>
    <circle cx="32" cy="59.5" r="3.6"/></svg>`;
}
function guardSVG() {
  return `<svg class="glyph" viewBox="0 0 64 64" aria-hidden="true">
    <path d="M32 5 L54 13 V31 C54 46 44 55 32 60 C20 55 10 46 10 31 V13 Z"/>
    <path class="cut" d="M32 13 L46 18 V31 C46 41 40 48 32 52 C24 48 18 41 18 31 V18 Z"/></svg>`;
}
function jesterSVG() {
  // Three-pointed jester cap with bells — the classic Joker motif.
  return `<svg class="glyph jester" viewBox="0 0 64 64" aria-hidden="true">
    <path class="pt" d="M11 45 Q7 17 16 12 Q19 26 25 31 Q27 13 32 9.5 Q37 13 39 31 Q45 26 48 12 Q57 17 53 45 Z"/>
    <rect class="band" x="9" y="43" width="46" height="7.5" rx="3.5"/>
    <circle class="bell" cx="14" cy="12" r="3.6"/>
    <circle class="bell" cx="32" cy="8" r="3.6"/>
    <circle class="bell" cx="50" cy="12" r="3.6"/></svg>`;
}
function glyphSVG(kind) { return kind === 'strike' ? strikeSVG() : guardSVG(); }

function cardEl(card, opts = {}) {
  const el = document.createElement('div');

  // Undeclared joker face.
  if (card.kind === 'joker' && !opts.declared) {
    el.className = 'card joker';
    el.innerHTML = `
      <div class="corner tl">${jesterSVG()}</div>
      <div class="center-glyph">${jesterSVG()}</div>
      <div class="corner br">${jesterSVG()}</div>
      <div class="kind-label">Joker</div>`;
    return el;
  }

  // Normal card, or a joker revealed as its declared strike/guard form.
  const kind = opts.declared ? opts.declared.asType : card.kind;
  const value = opts.declared ? opts.declared.value : card.value;
  const colorClass = opts.declared ? (kind === 'strike' ? 'red' : 'black') : card.color;
  el.className = 'card ' + colorClass + (opts.declared ? ' was-joker' : '');
  const rank = RANK_LABEL[value];
  const glyph = kind === 'strike' ? '⚔' : '🛡';
  const suit = opts.declared ? '★' : SUIT_GLYPH[card.suit];
  el.innerHTML = `
    <div class="corner tl"><span class="rank">${rank}</span><span class="pip">${suit}</span></div>
    <div class="center-glyph">${glyph}</div>
    <div class="corner br"><span class="rank">${rank}</span><span class="pip">${suit}</span></div>
    <div class="kind-label">${opts.declared ? 'Joker → ' : ''}${kind}</div>`;
  return el;
}

function backHTML() { return '<div class="card-back"></div>'; }

// ---- The Clash sequence --------------------------------------------------
function runClash(msg) {
  animating = true;
  youSlotBusy = false; oppSlotBusy = false;
  // Remove any in-flight play/deal clones so nothing lands over the reveal.
  document.querySelectorAll('.fly-card').forEach((c) => c.remove());
  const clash = msg.clash;
  const battlefield = $('battlefield');

  // Map absolute slots to "you" / "opp" view.
  const youData = clash.cards[you];
  const oppData = clash.cards[1 - you];
  const youSlot = $('played-you');
  const oppSlot = $('played-opp');

  // Ensure backs are showing, then flip to reveal.
  youSlot.innerHTML = backHTML();
  oppSlot.innerHTML = backHTML();
  setStatus('');

  // Damage values from our perspective.
  const dmgYou = clash.damage[you];
  const dmgOpp = clash.damage[1 - you];

  // A rapid 3‑2‑1‑CLASH! builds tension, THEN the cards flip and resolve.
  runCountdown(() => {
    const youCardEl = revealCardEl(youData);
    const oppCardEl = revealCardEl(oppData);
    flipReveal(oppSlot, oppCardEl);
    flipReveal(youSlot, youCardEl, 120);

    const REVEAL_MS = 620;
    setTimeout(() => {
      // Center of the battlefield in CSS px.
      const r = battlefield.getBoundingClientRect();
      const cx = r.width / 2, cy = r.height / 2;

      const totalDmg = dmgYou + dmgOpp;
      const intensity = Math.min(1.6, 0.4 + totalDmg / 12);
      let color = '#ffd27a';
      if (clash.type === 'riposte') color = '#f4d488';
      else if (clash.type === 'strike-strike') color = '#ff6a4d';
      else if (clash.type === 'guard-guard') color = '#7fb3ff';

      if (clash.type === 'guard-guard') {
        // soft clink, no carnage
        ClashFX.burst({ x: cx, y: cy, color: '#7fb3ff', intensity: 0.25, type: 'guard-guard' });
      } else {
        ClashFX.burst({ x: cx, y: cy, color, intensity, riposte: clash.riposte });
        // directional sprays toward whoever got hit
        if (dmgOpp > 0) ClashFX.spray(cx, cy, -Math.PI / 2, { count: 18 + dmgOpp * 3, color: '#ff6a4d' });
        if (dmgYou > 0) ClashFX.spray(cx, cy, Math.PI / 2, { count: 18 + dmgYou * 3, color: '#ff6a4d' });
      }

      // Update vigor bars to post-clash values now (the impact moment).
      updateVigor('you', clash.vigor[you]);
      updateVigor('opp', clash.vigor[1 - you]);

      // Damage popups
      if (dmgYou > 0) popDamage(cx, r.height - 60, `-${dmgYou}`, 'dmg');
      if (dmgOpp > 0) popDamage(cx, 60, `-${dmgOpp}`, 'dmg');
      if (clash.type === 'riposte') banner('RIPOSTE!');
      else if (clash.type === 'guard-guard') banner('Parry', true);

      // Fatigue popups
      for (const f of (clash.fatigue || [])) {
        const yy = f.slot === you ? r.height - 100 : 100;
        popDamage(cx + 70, yy, `Fatigue -${f.amount}`, 'fatigue');
      }

      setStatus(describe(clash, dmgYou, dmgOpp));
    }, REVEAL_MS);

    // End of sequence: clear slots, apply whatever state queued up.
    const HOLD_MS = clash.winner !== undefined && clash.winner !== null ? 1500 : 1800;
    setTimeout(() => {
      animating = false;
      youSlot.innerHTML = '';
      oppSlot.innerHTML = '';
      if (pendingState) { const s = pendingState; pendingState = null; applyState(s); }
    }, REVEAL_MS + HOLD_MS);
  });
}

// Rapid "3 · 2 · 1 · CLASH!" countdown, then fire onClash (the reveal).
function runCountdown(onClash) {
  const beats = ['3', '2', '1'];
  const step = 400; // ms per beat — quick but readable
  setStatus('');
  beats.forEach((n, i) => setTimeout(() => showCount(n, false), i * step));
  setTimeout(() => { showCount('CLASH!', true); onClash(); }, beats.length * step);
}

function showCount(text, isClash) {
  const el = document.createElement('div');
  el.className = 'countdown' + (isClash ? ' clash' : '');
  el.textContent = text;
  $('battlefield').appendChild(el);
  const dur = isClash ? 700 : 380;
  el.animate(
    [
      { transform: 'translate(-50%,-50%) scale(2.4)', opacity: 0 },
      { transform: 'translate(-50%,-50%) scale(1)', opacity: 1, offset: 0.35 },
      { transform: `translate(-50%,-50%) scale(${isClash ? 1.25 : 0.6})`, opacity: 0 },
    ],
    { duration: dur, easing: 'cubic-bezier(.2,.85,.25,1)' }
  ).onfinish = () => el.remove();
  if (isClash) { BG.pulse(1.0); ClashFX.screenShake(7); }
}

function revealCardEl(data) {
  // data = { card, effective }
  if (data.card.kind === 'joker') {
    return cardEl(data.card, { declared: { asType: data.effective.kind, value: data.effective.value } });
  }
  return cardEl(data.card);
}

function flipReveal(slot, faceEl, delay = 0) {
  setTimeout(() => {
    slot.innerHTML = '';
    slot.appendChild(faceEl);
    faceEl.animate(
      [
        { transform: 'rotateY(90deg) scale(.9)', opacity: 0.2 },
        { transform: 'rotateY(0deg) scale(1.06)', opacity: 1, offset: 0.7 },
        { transform: 'rotateY(0deg) scale(1)', opacity: 1 },
      ],
      { duration: 460, easing: 'cubic-bezier(.3,.7,.2,1)' }
    );
  }, delay);
}

function popDamage(x, y, text, cls) {
  const el = document.createElement('div');
  el.className = 'dmg-pop ' + cls;
  el.textContent = text;
  el.style.left = x + 'px';
  el.style.top = y + 'px';
  el.style.transform = 'translate(-50%,-50%)';
  $('battlefield').appendChild(el);
  el.animate(
    [
      { transform: 'translate(-50%,-50%) scale(.4)', opacity: 0 },
      { transform: 'translate(-50%,-90%) scale(1.25)', opacity: 1, offset: 0.3 },
      { transform: 'translate(-50%,-160%) scale(1)', opacity: 0 },
    ],
    { duration: 1300, easing: 'ease-out' }
  ).onfinish = () => el.remove();
}

function banner(text, soft = false) {
  const el = document.createElement('div');
  el.className = 'dmg-pop';
  el.textContent = text;
  el.style.left = '50%';
  el.style.top = '50%';
  el.style.fontSize = soft ? '34px' : '54px';
  el.style.color = soft ? '#7fb3ff' : '#f4d488';
  el.style.letterSpacing = '.1em';
  el.style.fontFamily = "'Cinzel', serif";
  el.style.textShadow = '0 0 24px rgba(216,177,90,.7), 0 2px 10px #000';
  $('battlefield').appendChild(el);
  el.animate(
    [
      { transform: 'translate(-50%,-50%) scale(.3)', opacity: 0 },
      { transform: 'translate(-50%,-50%) scale(1.15)', opacity: 1, offset: 0.35 },
      { transform: 'translate(-50%,-50%) scale(1)', opacity: 1, offset: 0.8 },
      { transform: 'translate(-50%,-50%) scale(1.05)', opacity: 0 },
    ],
    { duration: 1600, easing: 'ease-out' }
  ).onfinish = () => el.remove();
}

function describe(clash, dmgYou, dmgOpp) {
  switch (clash.type) {
    case 'strike-strike': return `Blades cross — both bleed. You take ${dmgYou}, they take ${dmgOpp}.`;
    case 'guard-guard': return 'Both shields up. Nothing lands.';
    case 'pierce': return dmgOpp > 0 ? `Your blade finds the gap — ${dmgOpp} damage.` : `Their strike pierces your guard — ${dmgYou} damage.`;
    case 'riposte': return dmgOpp > 0 ? `Riposte! Your guard turns their blade — ${dmgOpp} back.` : `Riposted! Your strike is parried and punished — ${dmgYou}.`;
    default: return '';
  }
}

// ---- Joker modal ---------------------------------------------------------
let jokerType = 'strike';
let jokerValue = 7;

function openJokerModal(oppCard) {
  jokerType = 'strike'; jokerValue = 7;
  const preview = $('joker-opp-card');
  preview.innerHTML = '';
  preview.appendChild(cardEl(oppCard));

  document.querySelectorAll('.jt-btn').forEach((b) => b.classList.toggle('active', b.dataset.type === 'strike'));

  const grid = $('joker-values');
  grid.innerHTML = '';
  for (let v = 1; v <= 13; v++) {
    const b = document.createElement('button');
    b.textContent = RANK_LABEL[v];
    b.classList.toggle('active', v === jokerValue);
    b.addEventListener('click', () => {
      jokerValue = v;
      grid.querySelectorAll('button').forEach((x, i) => x.classList.toggle('active', i + 1 === v));
    });
    grid.appendChild(b);
  }
  $('joker-modal').classList.add('active');
}

document.querySelectorAll('.jt-btn').forEach((b) => {
  b.addEventListener('click', () => {
    jokerType = b.dataset.type;
    document.querySelectorAll('.jt-btn').forEach((x) => x.classList.toggle('active', x === b));
  });
});
$('joker-confirm').addEventListener('click', () => {
  send({ type: 'declareJoker', asType: jokerType, value: jokerValue });
  $('joker-modal').classList.remove('active');
  setStatus('Joker declared. Revealing…');
});

// ---- Game over -----------------------------------------------------------
function showGameOver(msg) {
  const won = msg.winner === you;
  const title = $('gameover-title');
  title.textContent = won ? 'Victory' : 'Defeat';
  title.className = won ? 'win' : 'lose';
  $('gameover-sub').textContent = won
    ? 'Your opponent falls. The duel is yours.'
    : 'Your guard breaks. You have fallen.';
  $('rematch-status').textContent = '';
  $('btn-rematch').textContent = 'Rematch';
  $('btn-rematch').style.display = '';
  $('gameover-modal').classList.add('active');
  if (won) {
    const r = $('battlefield').getBoundingClientRect();
    setTimeout(() => ClashFX.burst({ x: r.width / 2, y: r.height / 2, color: '#f4d488', intensity: 1.4 }), 200);
  }
}

$('btn-rematch').addEventListener('click', () => {
  send({ type: 'rematch' });
  $('rematch-status').textContent = 'Waiting for your opponent to accept…';
});
$('btn-leave').addEventListener('click', leaveRoom);

// ---- Leaving a room ------------------------------------------------------
function leaveRoom() {
  leaving = true;
  send({ type: 'leave' });
  clearSession();
  code = null; token = null;
  // Give the leave message a moment to flush before tearing down the socket.
  setTimeout(() => location.reload(), 90);
}
function showOpponentLeft() {
  animating = false; pendingState = null;
  $('joker-modal').classList.remove('active');
  const title = $('gameover-title');
  title.textContent = 'Opponent left';
  title.className = '';
  $('gameover-sub').textContent = 'Your opponent has left the duel.';
  $('btn-rematch').style.display = 'none';
  $('rematch-status').textContent = '';
  $('gameover-modal').classList.add('active');
}

$('btn-quit-lobby').addEventListener('click', leaveRoom);
$('btn-quit-game').addEventListener('click', () => $('leave-modal').classList.add('active'));
$('leave-cancel').addEventListener('click', () => $('leave-modal').classList.remove('active'));
$('leave-confirm').addEventListener('click', leaveRoom);
$('leave-modal').addEventListener('click', (e) => { if (e.target === $('leave-modal')) $('leave-modal').classList.remove('active'); });

// ---- Home / lobby wiring -------------------------------------------------
// ---- Room settings (create modal) ----------------------------------------
const settingSliders = [
  ['set-vigor', 'set-vigor-val'],
  ['set-hand', 'set-hand-val'],
  ['set-fatigue', 'set-fatigue-val'],
];
for (const [slider, label] of settingSliders) {
  const sync = () => { $(label).textContent = $(slider).value; paintSlider($(slider)); };
  $(slider).addEventListener('input', sync);
  sync();
}
// Fill the slider track up to the thumb with gold.
function paintSlider(el) {
  const pct = ((el.value - el.min) / (el.max - el.min)) * 100;
  el.style.background = `linear-gradient(90deg, var(--gold) ${pct}%, #2c323d ${pct}%)`;
}

// The settings modal serves both "Create a duel" and "Challenge the neural AI".
let createMode = 'room'; // 'room' | 'ai'
function openCreateModal(mode) {
  createMode = mode;
  $('home-error').textContent = '';
  const ai = mode === 'ai';
  $('create-title').textContent = ai ? 'Challenge the AI' : 'New Duel';
  $('create-sub').textContent = ai
    ? 'Set the house rules, then face the neural opponent.'
    : 'Set the house rules, then create your room.';
  $('create-confirm').textContent = ai ? 'Start duel' : 'Create room';
  $('create-modal').classList.add('active');
}
function readSettings() {
  return {
    startVigor: parseInt($('set-vigor').value, 10),
    handSize: parseInt($('set-hand').value, 10),
    fatigue: parseInt($('set-fatigue').value, 10),
    jokers: $('set-jokers').checked,
    decks: $('set-two-decks').checked ? 2 : 1,
  };
}

$('btn-ai').addEventListener('click', () => openCreateModal('ai'));
$('btn-create').addEventListener('click', () => openCreateModal('room'));
$('create-cancel').addEventListener('click', () => $('create-modal').classList.remove('active'));
$('create-modal').addEventListener('click', (e) => { if (e.target === $('create-modal')) $('create-modal').classList.remove('active'); });
$('create-confirm').addEventListener('click', () => {
  const settings = readSettings();
  $('create-modal').classList.remove('active');
  if (createMode === 'ai') {
    send({ type: 'createAI', settings });
    return;
  }
  send({ type: 'create', settings });
  showScreen('lobby');
  $('lobby-status').textContent = 'Waiting for a challenger…';
});

$('join-form').addEventListener('submit', (e) => {
  e.preventDefault();
  const c = $('join-code').value.trim().toUpperCase();
  if (c.length < 4) { $('home-error').textContent = 'Enter the 4-letter code.'; return; }
  $('home-error').textContent = '';
  code = c;
  send({ type: 'join', code: c });
});
$('join-code').addEventListener('input', (e) => {
  e.target.value = e.target.value.toUpperCase().replace(/[^A-Z0-9]/g, '');
});

$('btn-copy').addEventListener('click', async () => {
  try { await navigator.clipboard.writeText(code); $('btn-copy').textContent = 'Copied!'; setTimeout(() => $('btn-copy').textContent = 'Copy code', 1500); } catch {}
});

$('btn-rules').addEventListener('click', () => $('rules-modal').classList.add('active'));
$('rules-close').addEventListener('click', () => $('rules-modal').classList.remove('active'));
$('rules-modal').addEventListener('click', (e) => { if (e.target === $('rules-modal')) $('rules-modal').classList.remove('active'); });

// ---- Fullscreen ----------------------------------------------------------
const ICON_EXPAND = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 9V4h5M20 9V4h-5M4 15v5h5M20 15v5h-5"/></svg>';
const ICON_COMPRESS = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 4v5H4M15 4v5h5M9 20v-5H4M15 20v-5h5"/></svg>';
const fsBtn = $('btn-fullscreen');

function isFullscreen() {
  return !!(document.fullscreenElement || document.webkitFullscreenElement);
}
function updateFsIcon() { fsBtn.innerHTML = isFullscreen() ? ICON_COMPRESS : ICON_EXPAND; }

fsBtn.addEventListener('click', async () => {
  try {
    if (!isFullscreen()) {
      const el = document.documentElement;
      if (el.requestFullscreen) await el.requestFullscreen();
      else if (el.webkitRequestFullscreen) el.webkitRequestFullscreen();
    } else {
      if (document.exitFullscreen) await document.exitFullscreen();
      else if (document.webkitExitFullscreen) document.webkitExitFullscreen();
    }
  } catch { /* iOS Safari blocks element fullscreen — ignore */ }
  updateFsIcon();
});
document.addEventListener('fullscreenchange', updateFsIcon);
document.addEventListener('webkitfullscreenchange', updateFsIcon);
updateFsIcon();

// ---- Boot ----------------------------------------------------------------
BG.init();
ClashFX.init($('clash-canvas'), $('battlefield'));
connect();
