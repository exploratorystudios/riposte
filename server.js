// server.js — RIPOSTE LAN server: static files + the shared game host over WebSockets.
// The same host (public/host.js) also runs in the browser for the GitHub Pages build.
import express from 'express';
import { WebSocketServer } from 'ws';
import http from 'http';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
import { createHost } from './public/host.js';
import { setModels, modelInfo } from './public/ai.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC = path.join(__dirname, 'public');
const PORT = process.env.PORT || 3000;

// Load the neural models from disk (the browser build fetches the same files).
const models = {};
for (const [decks, file] of Object.entries({ 1: 'ai-model.json', 2: 'ai-model-2deck.json' })) {
  try {
    models[decks] = JSON.parse(fs.readFileSync(path.join(PUBLIC, file), 'utf8'));
  } catch (err) {
    if (decks === '1') console.warn('Riposte AI model unavailable; using its tactical fallback:', err.message);
  }
}
setModels(models);

const app = express();
// Lets the client know a live server is present (GitHub Pages returns 404 here).
app.get('/server-info', (req, res) => res.json({ server: 'riposte' }));
app.use(express.static(PUBLIC));
const server = http.createServer(app);
const wss = new WebSocketServer({ server });
const host = createHost();

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.on('pong', () => { ws.isAlive = true; });
  const conn = {
    meta: { code: null, slot: null },
    send: (msg) => { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); },
  };
  ws.on('message', (raw) => {
    let msg;
    try { msg = JSON.parse(raw); } catch { return; }
    host.handleMessage(conn, msg);
  });
  ws.on('close', () => host.handleClose(conn));
});

// Keep-alive: drop dead sockets so rooms reflect reality.
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (ws.isAlive === false) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 15000);

// Sweep abandoned rooms after a grace period.
setInterval(() => host.sweep(), 60000);

function lanAddresses() {
  const nets = os.networkInterfaces();
  const out = [];
  for (const name of Object.keys(nets)) {
    for (const net of nets[name] || []) {
      if (net.family === 'IPv4' && !net.internal) out.push(net.address);
    }
  }
  return out;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log('\n  ⚔  RIPOSTE is live.\n');
  console.log(`  On this machine:   http://localhost:${PORT}`);
  for (const ip of lanAddresses()) {
    console.log(`  On your network:   http://${ip}:${PORT}`);
  }
  console.log('\n  Share a network URL with the other player, then trade the 4-letter room code.\n');
  const ai = modelInfo();
  console.log(ai.loaded
    ? `  Neural opponent ready (${ai.episodes || 'unknown'} self-play episodes; `
      + `${ai.twoDeck ? 'two-deck model loaded' : 'two-deck rooms use the one-deck model'}).\n`
    : '  Neural model missing; tactical AI fallback active. Run npm run train-ai.\n');
});
