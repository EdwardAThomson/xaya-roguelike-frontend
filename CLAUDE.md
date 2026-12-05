# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Commands

```bash
npm install            # TypeScript and Playwright (dev), plus three pinned runtime packages for the PSI module
npm run build          # tsc (src/ → dist/, strict; treat warnings as build failures), then tools/vendor.mjs copies the runtime packages into dist/vendor/
npx tsc --watch        # recompile on change during development (run `npm run build` once first so dist/vendor/ exists)
python3 -m http.server 8000   # serve the app; open http://localhost:8000
```

There is no test framework, linter, or bundler. The automated checks are the
compiler, `npm test` (compiles, then runs `dist/game/parity_test.js`, the
cross-language parity vectors pinned against the backend's tests, and
`dist/net/coop_test.js`, a two-runner convergence test of the co-op runtime
over an in-memory relay, and `dist/net/coop_scale_test.js`, which pins that
round latency is flat in party size from 2 to 8; exit code non-zero on any
failure), the Playwright
e2e suites under `tests/e2e/` (need a running devnet; `npm run coop` is the
two-browser co-op run), and `src/game/hash_test.ts`, whose `runHashTests()`
is meant to be called from the browser console.

To run against a live backend (connected mode), start the devnet from the
companion repo: `python3 devnet/frontend_devnet.py` in `~/Projects/xayaroguelike`
(see README.md for the full walkthrough). Standalone dungeon play needs no backend:
click Play on the title screen and press N.

## Critical constraint: determinism parity with the C++ backend

This frontend is the browser client for the Xaya Roguelike blockchain game; the
authoritative game logic lives in the C++ GSP at `~/Projects/xayaroguelike`.
Dungeon sessions run locally in the browser, and on exit the full action log is
submitted on-chain, where the GSP **replays it deterministically** to verify the
result. Any divergence between TS and C++ makes the chain reject legitimate play.

The parity-critical files — do not change behavior without verifying against the backend:

- `src/game/hash.ts` — SHA-256, matches backend `hash.hpp` byte-for-byte
- `src/game/rng.ts` — MT19937; `nextInt` uses Lemire's method `(uint64(raw) * n) >> 32`, **not** `raw % n`
- `src/game/dungeon.ts` — dungeon generation, verified tile-for-tile against `dungeon.cpp`
- `src/game/session.ts` — port of `dungeongame.cpp`: an N-participant engine (rounds of one action per active participant in canonical order, then one monster pass); the solo surface (`playerX`, `processAction(action)`, ...) is a view of participant 0 and must stay byte-identical for N = 1. Seed format is `seed + ":game:" + depth`; records `actionLog[]` (solo) and `mergedLog[]` (with actor indices) for settlement
- `src/game/settle.ts` — port of the settlement layer in `moveprocessor.cpp`: canonical action lines and the `sc` consent hash (`settleLogHash`), pro-rata `splitPool`, `computeClaims` (what the GSP verifies a multiplayer `s` settle against), and the compact proof encoding (`encodeCompactLog`, parsed by the GSP's `ParseCompactActions`; all settlement moves send it when `COMPACT_ACTIONS` is on). Spec: backend `docs/SPEC_multiplayer_coop.md`, `docs/STRATEGY_action_proofs.md`
- `src/game/monsters.ts` / `src/game/items.ts` — databases must match the backend's

`docs/PARITY_AND_ERRORS.md` is the parity audit and lists known gaps.

## Architecture

Plain TypeScript compiled by `tsc` to native ES2020
modules that the browser loads directly from `dist/`, with no bundler. The
only package imports are in `src/psi/` (fog duels): `@noble/curves`,
`@noble/hashes` and `libsodium-wrappers-sumo`, pinned exactly, copied into
`dist/vendor/` by `npm run build` and resolved by the import map in
`index.html`. A page served after plain `tsc` on a fresh checkout will not
load, because that map would point at nothing. A fog duel's PSI work runs
in a module web worker (`src/psi/worker.ts`, started by
`startPsiEngine()` in `worker_client.ts`), and a worker sees no import map,
so `tools/vendor.mjs` also rewrites the bare package specifiers in
`dist/psi/` and `dist/vendor/` into relative paths. If the worker cannot
start (or after plain `tsc`, which puts the bare specifiers back) the app
runs PSI inline on the main thread instead: same bytes, with a hitch per
flight. Sight sets are padded per sub-step to `mapSightCap` (net/fog.ts), the
most tiles any tile of the duel's map sees (about 70 to 86, against the
open-field 197): a function of the public map only, never of where anyone
stands, so it leaks nothing, and both clients must compute it alike (the
first two flights carry it as `pad`; a mismatch stops the duel as a version
mismatch). `npm test` runs the fog runtime inline and again with every
PSI step answered late, as the worker answers; `npm run psi:worker` checks the
worker itself in headless Chromium without a devnet. Because of this, **all
imports must use `.js` extensions** (e.g. `import { MT19937 } from "./rng.js"`)
even though the sources are `.ts`.

Names, item ids and every other string that comes from the GSP or a peer are
attacker-controlled (a registered name may contain markup), so anything
drawn with `innerHTML` must go through `escapeHtml` (`h` in main.ts) at the
sink. `npm run e2e:hostile` (no devnet) serves the built page from a fake GSP
whose strings are markup payloads and fails if one becomes an element, an
attribute or running script.

`src/main.ts` (~1500 lines) is the entry point and owns all DOM wiring, app
state, and the render loop. The app has two modes:

- **Overworld mode** — connected to the GSP via JSON-RPC. Renders the segment
  graph, shows on-chain player stats/inventory, and submits moves (register,
  discover, travel, equip, use, allocate stat).
- **Dungeon mode** — runs a local `DungeonSession`. Either standalone (random
  seed, no backend) or a *channel session* seeded from on-chain segment seed
  and real player stats, settled on-chain afterwards.

Layers under `src/`:

- `game/` — deterministic game engine (see parity section above) plus
  `overworld.ts` (BFS segment-graph layout) and `input.ts` (keyboard).
- `render/` — Canvas 2D drawing (`tiles.ts`, `entities.ts`), camera, fog of
  war, overworld map renderer. The dungeon view has three skins (`skin.ts`,
  cycled with V or the View button, kept in localStorage): Tiles (DawnLike
  sprite sheets in `assets/dawnlike/`, CC-BY-SA 3.0, mapped by monster name
  and item id in `dawnlike.ts`, 32px), ASCII, and Classic (the original
  procedural sprites). Presentation only; a monster or item missing from the
  sprite tables falls back to its glyph.
- `net/` —
  - `rpc.ts`: typed JSON-RPC 2.0 client for GSP read methods
  - `connection.ts`: connection manager polling the GSP every 2s and pushing
    `ConnectionState` into the main-loop callback
  - `moves.ts`: move submission via the devnet HTTP proxy (port 18380), which
    signs XayaAccounts contract calls; to be replaced by `window.ethereum`
    (MetaMask) in production (Phase F4b)
  - `validator.ts`: client-side pre-validation mirroring the backend's
    `moveparser.cpp`. This exists because the backend **silently drops**
    invalid moves (no error returned) — every new move type needs a validator
    here or the user gets no feedback on rejection
  - `pending.ts`: `waitFor` helpers to detect whether a submitted move actually
    took effect on-chain (post-submit revalidation)
  - `coop.ts`: the multiplayer runtime. `CoopTransport` is the pluggable
    message path between the players of one visit (`ProxyRelayTransport`
    talks to the devnet proxy's `relay_send`/`relay_recv`; WebRTC and the
    gamechannel broadcast come later); `CoopRunner` turns both players'
    real-time inputs into one merged action log by applying participant i's
    next action whenever the engine says it is i's turn. Each client sends
    only its own actions; waits are self-authored after a grace window; an
    action that is invalid by the time its turn comes is replaced by a wait
    on both clients identically. Co-op is LOCAL: you host or join through a
    gate where you stand, into the confirmed segment on its other side, so
    the lobby (the Co-op tab of the game modal, plus the choices offered
    when you step onto a gate) only ever lists runs reachable from your
    current segment. `main.ts` hosts/joins by direction, carrying the
    settlement for the run you walk out of, starts the run when the visit
    turns active, sends checkpoint
    confirms (`sc` with `n`) every few actions and as a heartbeat, and
    settles it (participant 0 sends `s` once the others' `sc` confirms are
    on chain). If a partner's checkpoint goes stale (`ABANDON_WINDOW_BLOCKS`
    in config.ts) the sidebar offers "continue alone": the run is rebuilt
    at that checkpoint, the partner marked absent, played out solo, and
    settled with `solo_from` (backend spec section 11)
- `ui/` — `modal.ts` (error/confirm dialogs) and `overlay.ts`.
- `config.ts` — default GSP URL (`localhost:18332`), proxy URL (`localhost:18380`),
  poll interval, game id `"rog"`.

Player stats shown in the UI must come from the GSP's `effective_stats`
(`getplayerinfo`), never from local state — this is the anti-stat-fabrication
contract documented in the backend's security docs.

ROADMAP.md tracks shipped/next work; PLAN.md has the full phase plan.
