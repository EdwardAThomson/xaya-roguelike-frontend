# Headless E2E (Playwright)

Drives the **real** frontend in headless Chromium against a running devnet
stack, so gameplay-flow bugs (gate-walk, retreat, inventory, death/respawn)
can be caught automatically instead of by hand-clicking the browser.

It uses the `?e2e=1` debug hook (`window.__rog` in `src/main.ts`): read-only
state plus the same orchestration functions the UI calls. The hook is absent
without `?e2e=1`, so it never ships in normal play or the hosted demo.

## `npm run e2e:ui` — self-contained DOM UI suite (recommended)

`ui.mjs` is the **ship-with-confidence** suite. Unlike the harnesses below it
needs **nothing** running first: it spins up its OWN isolated full stack on
alt ports and drives the flows through the **real DOM** (clicking real buttons,
pressing real keys), asserting each feature genuinely works.

```bash
npm run e2e:ui
```

- **Isolated stack** (`stack.mjs`): its own anvil + xayax + GSP daemon + move
  proxy (via `devnet/frontend_devnet.py` with `ROG_GSP_PORT` / `ROG_PROXY_PORT`
  / `ROG_BASE_PORT`) plus a static server (`serve.py`), on ports
  **18432 / 18480 / 23100+ / 8100**. These never collide with a live devnet
  (18332 / 18380 / 8545 / 8000), so it is safe to run alongside one. The whole
  stack is torn down on exit.
- **Endpoint override**: the browser opens
  `http://localhost:8100/?e2e=1&gsp=...&proxy=...`. `src/config.ts` reads the
  `?gsp=` / `?proxy=` query params (or `window.__ROG_GSP` / `window.__ROG_PROXY`
  globals) so the page talks to THIS stack. Defaults are unchanged when the
  params are absent.
- **DOM-driven**: each flow clicks the actual buttons / presses the actual keys
  and asserts the observable outcome. The `window.__rog` hook is used only to
  read state to assert on and for setup navigation (walking a dungeon), never
  to stand in for the feature under test.

Flows covered (each an entry in `ui.mjs`, easy to extend):

| id  | flow |
|-----|------|
| T1  | landing → Play → connect + register; re-register the same name does **not** 500 (already-minted recovery) and the player persists |
| T6  | modal tabs switch (Inventory/Players/Help), Players tab lists the player, `?`/`I`/`M` keys, help + world-map toggles |
| T2a | hub inventory: full-HP potion guard shows its message |
| T4a | discover a frontier segment (provisional); cooldown message on a too-soon second discovery |
| T5  | pick up loot in a run (real `G` key), exit via a gate, loot persists into the bag; the survived run confirms the segment |
| T2b | hub inventory: equip a bag item to its slot, then unequip |
| T3  | in-dungeon: mid-run equip of banked bag gear from the modal is local and immediate, drink a potion from the modal raises HP |
| T4b | free transit hub ↔ confirmed segment, landing on the other side of the gate, and back to the hub |
| T7  | die in a dungeon → respawn at the hub with reduced HP |
| T8  | a provisional segment shows on the map, then disappears when it is pruned (the discoverer forfeits the run that would have confirmed it) without a reload, and the rest of the map survives |
| T2c | hub inventory: drink a potion while hurt raises HP and drops the count |
| T2d | hub inventory: discard removes a bag item |
| T1b | interrupted register (name pre-minted, no player) still registers via the DOM |

Env: `ROG_HEADED=1` to watch the browser, `ROG_STACK_VERBOSE=1` to stream the
stack's stdout/stderr, `ROG_ONLY="T1,T6"` to run a subset by id (note most
gameplay tests share state and must run in order), `ROG_KEEP=1` to leave the
stack running on exit for debugging. Alt ports are overridable via
`ROG_ALT_GSP_PORT` / `ROG_ALT_PROXY_PORT` / `ROG_ALT_FRONTEND_PORT` /
`ROG_ALT_BASE_PORT`.

Prerequisites: the backend built (`build/rogueliked`, `build/roguelike-play`),
the frontend built (`npx tsc` → `dist/`), the xayax venv at
`~/Explore/xayax/.venv`, and Foundry (anvil). Paths are overridable via
`ROG_FRONTEND_DIR` / `ROG_BACKEND_DIR` / `ROG_VENV_PY`.

## Harnesses (require a stack already running)

- `npm run e2e` — a fixed scenario (`run.mjs`), good for a quick check.
- `npm run agent` — one heuristic self-playing soak agent (`agent.mjs`,
  policy in `agentcore.mjs`): explores segment to segment, fights, equips,
  discovers NEW segments (confirming them on the way back) and freely
  transits OLD confirmed ones, checking invariants every tick.
- `npm run multi` — N agents in N browser contexts against one stack,
  competing in the same world (`multi.mjs`), plus a referee that polls the
  global GSP state and asserts cross-player invariants (coordinate
  uniqueness, player/segment sanity). Env: `ROG_AGENTS` (default 3).
- `npm run persist` — a long-lived bot population (`persist.mjs`): keeps N
  paced self-playing agents alive in the shared world indefinitely, each
  starting a fresh play cycle when its last one ends or errors, while a
  referee logs any cross-player invariant violation (coordinate uniqueness,
  no segment on the hub, players on valid segments, HP in range) and a
  periodic world-size heartbeat. Runs until Ctrl-C. Env: `ROG_AGENTS`
  (default 4), `ROG_OUTBOUND` (default 8), `ROG_TICKS` (per cycle, default
  1200), `ROG_URL`, `ROG_PROXY`, `ROG_HEADED`.
- `npm run coop` — two-player co-op run (`coop.mjs`): one player confirms
  a segment neighbouring the hub and hosts a run through the hub gate that
  leads to it (co-op is local, so hosting and joining are by direction),
  the other joins through the same gate, both play the shared
  dungeon over the proxy relay and exit; asserts identical merged-log hashes
  on both clients, an on-chain `completed` visit with a result row per
  player, and a clean teardown. A second scenario closes one browser
  mid-run, mines the abandonment window, and has the survivor continue
  alone from the partner's last checkpoint and settle (partner banked as a
  death).
- `npm run coop:play` — a two-browser co-op *driver* rather than an
  assertion suite (`coop_play.mjs`): it finds or confirms a segment
  bordering the hub, hosts and joins from the hub, then hunts every monster
  and collects every item before walking both players out. Headed by
  default so it can be watched. For long sessions the suites do not reach
  (its first full run took 602 turns), which also pushes the compact action
  proof well past anything the tests cover.
- `npm run duel` — a full two-player duel through the real UI
  (`duel.mjs`): one player walks onto a gate, picks "Wait here for a
  duel", and on the one stake dialog types the largest stake the character
  can cover, ticks every bag item and sets a floor of 1, the challenger joins
  from their own side of the same gate putting up only that floor, and they
  bump into each other until one falls. The run fails if the on-chain pot is
  simply twice the host's stake, so a silently matched join cannot pass for
  an uneven one. A second scenario walks both players back to the hub,
  opens another duel, and closes the challenger's browser after both sides
  have checkpointed; the host waits rather than walking (stepping on a gate
  in a duel is a concession), abandons once the checkpoint goes stale, and
  the run fails unless the duel resolves with the vanished side losing and
  the host free again. Both sides stake every bag row the picker offers,
  and each scenario then checks against the chain that the loser's rows
  are in the winner's bag, the loser's are gone, and the escrow is empty
  (by item and quantity, since a won potion merges into the winner's
  stack). It drives the real DOM because hosting a duel has no
  debug hook. Headed by default; env:
  `ROG_HEADLESS=1`, `ROG_URL`, `ROG_MAX_MIN` (default 12), `ROG_A` /
  `ROG_B` to reuse existing characters (they need gold to stake),
  `ROG_VIDEO=<dir>` to record each player's browser to a `.webm` there,
  `ROG_ONLY_DUEL=1` to stop after the fought-out duel and skip the stall
  scenario. `npm run duel:fog` hosts it as a fog duel; add
  `ROG_SHOTS=<dir>` to screenshot both screens (play view and the Map's
  Dungeon tab) at a hidden round, first contact, contact lost and a few
  rounds later, with each side's message log printed at those moments.
  For the third, the challenger runs after first contact while the host
  waits.
- `npm run duel:evil` — the adversarial duel suite (`duel_adversarial.mjs`):
  no browser, because a Playwright page runs honest code and cannot be made
  to lie. It opens with the stake cheats, each of which must open or join
  nothing and leave the pot untouched: a host staking a row they do not
  own, one row twice, the armour they are wearing, gold they do not have,
  or a row already in escrow; a challenger staking below the floor, the
  host's escrowed sword, one row counted twice to clear the floor, gold
  they do not have, or (a third player, `evilC`) a stake that would win
  them a sword with no bag row to put it in. That last one needs a full
  bag, which it fills honestly by running the arena about a dozen times
  (`bagfill.mjs` plans each run in process); `ROG_SKIP_FULL_BAG=1` skips
  it and `ROG_C` reuses a character. Both duellists are Node actors holding their own copy of the
  engine; they fight an honest duel in process, then take turns trying to
  steal the result over the real move path — settling with no confirm on
  file, abandoning a live opponent, claiming a win over a consented log, a
  truncated log, a reveal that does not open its commitment, and a
  commitment lifted from another round. Every case must be REJECTED, and
  the last case is the honest control that must be accepted, or the
  refusals would prove nothing; once it settles, the staked rows must be
  in the winner's bag. The wrong-token relay case reports itself
  as skipped on a devnet with claim tokens off, and the script says how to
  turn them on. Needs a devnet; the static server is not required.
- `npm run duel:bot`: a headless duel opponent (`duel_bot.mjs`), so one
  person can test a duel from a browser. It joins an open duel (or hosts
  one with `ROG_BOT_OPEN=1`, re-hosting until joined) and plays it by
  driving the real `CoopRunner` over the real relay, sending the checkpoint
  confirms the browser would, so the human can settle; it submits the
  settlement itself whenever it won or sits in seat 0, win or lose. It
  closes in on its opponent orthogonally so an arrow-key player can reach
  it. Env: `ROG_BOT` (name), `ROG_HOST` (only join this player's duels),
  `ROG_BOT_STAKE_ITEMS=0` (do not stake the bot's bag), `ROG_BOT_STRIP=1`
  (unequip the bot's gear first, so it can be staked from the bag),
  `ROG_BOT_WAIT` (seconds, default 300), `ROG_BOT_CONCEDE=1` (walk out and
  concede), `ROG_BOT_DIR` (gate, default east). Needs a devnet; on a fresh
  chain with no confirmed arena it confirms (1, 0) with a real run first.
- `npm run duel:bots`: two `duel:bot` processes fight a staked duel in one
  command (`duel_bots.mjs`), then it asserts against the chain that a duel
  completed and that exactly one bag grew while the other shrank, so escrow
  and the item transfer run live. Env: `ROG_BOTS_STAKE=0` (fight for
  nothing), `ROG_BOTS_TIMEOUT` (seconds, default 300). Needs a devnet.
- `npm run compete` — scripted competition tests with hard assertions
  (`compete.mjs`): coordinate race (one winner), provisional access +
  confirm-unlocks-others, concurrent reward/ownership isolation. Needs a
  fresh chain (uses fixed hub-adjacent coords).

## Run

In three terminals:

```bash
# 1. backend stack (GSP + move proxy). The per-IP rate limit defaults OFF
#    locally, so automated play isn't throttled — no flag needed.
source ~/Explore/xayax/.venv/bin/activate
python3 devnet/frontend_devnet.py         # in the xayaroguelike repo

# 2. frontend static server
python3 serve.py 8000                     # in this repo

# 3. play
npm run agent          # or: npm run e2e
```

Env: `ROG_URL` (default `http://localhost:8000`), `ROG_HEADED=1` to watch the
browser, `ROG_OUTBOUND` (agent, default 4) how many new segments to open,
`ROG_TICKS` (agent, default 600).

Note: the rate limit is OFF for the local devnet by default; the hosted
deploy (`run_sandbox.sh`) turns it on. Set `ROG_RATE_LIMIT_MAX=N` to enable
it locally if you want to test that path.

## Isolation caveat

The devnet chain **persists across runs**, so a previous run can leave state
(e.g. a provisional segment owned by a finished player) that affects the next
run. For reliable runs, restart `frontend_devnet.py` (fresh chain) before
each `npm run e2e`. A future improvement is to have the harness reset the
chain per run.
