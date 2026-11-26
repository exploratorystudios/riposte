# Riposte

**[▶ Play Riposte in your browser](https://exploratorystudios.github.io/riposte/)**: challenge the neural AI, or create a duel and send a friend the 4-letter code. Nothing to install.

Riposte is a simultaneous-action card duel for two people or one person
against a neural opponent. It runs two ways from the same code:

- **On your local network**, with the Node server (`npm start`).
- **As a static website** (GitHub Pages): no server needed. AI duels run
  entirely in the browser, and online duels connect the two browsers directly.

## Play on your local network

```sh
npm install
npm start
```

Open the printed URL and choose **Challenge the neural AI** or **Create a
duel**. Both open the house-rules screen (Vigor 12–50, hand size, fatigue,
Jokers, one or two decks). The included `public/ai-model.json` is ready to
play; training never runs when the server starts.

## Deploy to GitHub Pages (free)

1. Push this project to a GitHub repository (branch `main`).
2. In the repo: **Settings → Pages → Build and deployment → Source: GitHub
   Actions**.
3. Every push to `main` runs `.github/workflows/pages.yml`, which publishes the
   `public/` folder. The site appears at `https://<user>.github.io/<repo>/`.

How the static site works:

- **AI duels** run fully in the browser: `host.js` (the game rules host) and
  `ai.js` load as modules, and the model is fetched once. No server, works
  offline once loaded.
- **Online duels**: the creator's browser hosts the game. The room code is
  registered on PeerJS's free public matchmaking service, and the friend's
  browser connects to it directly over WebRTC (peer to peer). Caveats:
  - Depends on the free PeerJS service, which has no uptime guarantee.
  - Some strict corporate/mobile networks block direct WebRTC links.
  - If the host closes or reloads their tab, the duel ends (the page asks
    before closing). A guest who reloads rejoins automatically.
  - The host's browser referees, so it is trust-based, fine between friends.

Test the static build locally exactly as Pages serves it:

```sh
npm run serve-static   # http://localhost:8080
```

The client picks its mode automatically: if the page was served by the Node
server (it answers `/server-info`), it uses WebSockets; otherwise it runs the
host in the page.

## Project layout

- `public/`: everything the browser loads (and everything Pages publishes):
  `index.html`, `game.js` (UI + connection layer), `clash.js` (effects),
  `host.js` (rooms and rules enforcement, shared with Node), `rules.js`,
  `ai.js`, `ai-model.json`.
- `server.js`: the LAN server: static files + `host.js` over WebSockets.
- `train_ai.py`, `benchmark_ai.py`: model training and evaluation (Python).

## The neural opponent

The deployed agent combines:

- a history-aware policy network that sees its hand and public information
- a value head estimating the current position
- mixed-strategy sampling instead of an exploitable deterministic maximum
- a one-ply belief calculation over cards that could remain hidden
- optimal post-reveal Joker declarations

Public history includes revealed cards, damage, and action frequencies. The
encoder never receives the opponent's hand or current face-down card.

## Train the AI

The trainer requires Python 3 and NumPy. It has no effect on Node's runtime
dependencies.

```sh
npm run train-ai
```

The default 50,000-game curriculum is:

- 40% current-policy self-play
- 25% play against frozen league snapshots
- 20% play against an honest tactical heuristic
- 15% play against an omniscient adversary

The cheating adversary sees the network's selected card and chooses a best
response. This privileged information exists only in `train_ai.py`; it is
never exported as a model input.

To preserve an existing champion while expanding or fine-tuning it:

```sh
python3 train_ai.py --init-model public/ai-model.json --output ai-model-next.json
```

### One-deck and two-deck models

The game supports a separate model per deck mode: `public/ai-model.json`
(one deck) and an optional `public/ai-model-2deck.json` (two decks). When the
two-deck file is absent (the default) two-deck rooms use the one-deck model.
Benchmarks at 15, 30 and 50 Vigor showed a dedicated two-deck model was no
stronger, so none ships. To try one:

```sh
npm run train-ai-2deck   # = train_ai.py --decks 2 --init-model public/ai-model.json
```

By default half the training episodes use random legal house rules (Vigor
12–50, hand 4–7, fatigue 0–5, Jokers on/off) so the AI isn't tuned only for
the defaults; change this with `--vary-rules 0..1`. Card features are encoded
as copy fractions (count / decks), which is identical to the original one-hot
encoding in one-deck games.

Compare candidates through the same belief-aware mixed policy used by the
server:

```sh
python3 benchmark_ai.py public/ai-model.json ai-model-next.json --games 5000
python3 benchmark_ai.py public/ai-model.json public/ai-model-2deck.json --decks 2 --vigor 50
```

Every training run prints greedy and mixed-policy win rates against random,
honest heuristic, cheating, and league opponents. Scores, architecture, and
opponent mixture are also stored in the exported model metadata. Compare
multiple seeds before accepting a model; training variance is meaningful.

## Model format

The version-two network is a 200 → 96 → 27 policy MLP with a scalar value head.
Its 200 inputs cover the current public state, the AI's private hand, last
revealed actions, historical action frequencies, and recent damage. Inference
(`public/ai.js`) is dependency-free and runs in Node or the browser.
