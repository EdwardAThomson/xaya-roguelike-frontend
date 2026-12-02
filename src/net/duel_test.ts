/**
 * Convergence test for the duel runtime: two CoopRunners in duel mode, each
 * with its own DungeonSession, joined only by an in-memory relay with random
 * delivery delays.  Both players choose at random moments, the fixed tick
 * fills in rounds nobody chose in, and at the end both clients must hold the
 * SAME merged log (same settle hash), the same winner, and the same final
 * state.
 *
 * What this covers that the parity vectors cannot: the vectors drive a
 * SCRIPTED duel with pinned salts through the engine directly, so they say
 * nothing about whether two independent clients, each generating its own
 * secret salt and seeing the other's messages out of order and late, still
 * converge.  That is the runner's job (spec §2 and §2c) and this is where
 * it is checked.
 *
 * Run:  npx tsc && node dist/net/duel_test.js
 */
import { DungeonSession, GameAction, PlayerSetup } from "../game/session.js";
import { Tile, WIDTH, HEIGHT } from "../game/dungeon.js";
import { settleLogHash } from "../game/settle.js";
import { CoopMessage, CoopRunner, CoopTransport } from "./coop.js";

/** Deterministic LCG so a failure reproduces (the SALTS stay random). */
class Lcg {
  constructor(private s: number) {}
  next(): number { this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0; return this.s / 4294967296; }
  int(n: number): number { return Math.floor(this.next() * n); }
}

/** In-memory relay: a shared log with per-transport cursors and delays. */
class MemoryRelay {
  log: CoopMessage[] = [];
  constructor(private rng: Lcg, private maxDelayMs: number) {}
  transport(name: string): CoopTransport {
    let cursor = 0;
    const relay = this;
    return {
      async send(msg) {
        await sleep(relay.rng.int(relay.maxDelayMs));
        relay.log.push({ from: name, n: msg.n, action: msg.action });
      },
      async poll() {
        await sleep(relay.rng.int(relay.maxDelayMs));
        const out = relay.log.slice(cursor);
        cursor = relay.log.length;
        return out;
      },
    };
  }
}

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

const VISIT_ID = 4242;

/** Two duellists through the same entry gate: they spawn eight walking
    steps apart (pvp spec §2d), so every test first walks them together. */
function setups(): PlayerSetup[] {
  const base = {
    level: 3, strength: 13, dexterity: 11, constitution: 12,
    intelligence: 10, equipAttack: 5, equipDefense: 2,
  };
  return [
    { name: "alice", stats: { ...base }, hp: 120, maxHp: 120, entryDir: "south",
      potions: [{ itemId: "health_potion", quantity: 1 }],
      inventory: [{ rowid: 1, itemId: "short_sword", slot: "weapon" }] },
    { name: "bob", stats: { ...base }, hp: 120, maxHp: 120, entryDir: "south",
      potions: [{ itemId: "health_potion", quantity: 1 }],
      inventory: [{ rowid: 11, itemId: "short_sword", slot: "weapon" }] },
  ];
}

/**
 * Step toward the opponent: the first step of a shortest floor path, so
 * the walls between two spaced-out spawns do not stall it.  Adjacent means
 * the move lands as an attack.
 */
function towardOpponent(s: DungeonSession, me: number): GameAction {
  const p = s.players[me];
  const o = s.players[1 - me];
  if (p.x === o.x && p.y === o.y) return { type: "wait" };
  // Breadth-first from the opponent; the first tile found next to us is a
  // step along a shortest path (a monster in the way is just attacked).
  const seen = new Set<number>([o.y * WIDTH + o.x]);
  const queue: [number, number][] = [[o.x, o.y]];
  for (let h = 0; h < queue.length; h++) {
    const [x, y] = queue[h];
    if (Math.max(Math.abs(x - p.x), Math.abs(y - p.y)) === 1)
      return { type: "move", dx: x - p.x, dy: y - p.y };
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
        if (s.dungeon.getTile(nx, ny) === Tile.Wall || seen.has(ny * WIDTH + nx)) continue;
        seen.add(ny * WIDTH + nx);
        queue.push([nx, ny]);
      }
  }
  return { type: "wait" };
}

async function runScenario(seed: number): Promise<void> {
  const rng = new Lcg(seed);
  const names = ["alice", "bob"];
  const relay = new MemoryRelay(rng, 12);
  const sessions = names.map(() =>
    DungeonSession.createDuel("duel-runtime-" + seed, 3, setups(), VISIT_ID));

  const runners = names.map((n, i) => new CoopRunner({
    session: sessions[i],
    me: i,
    names,
    transport: relay.transport(n),
    tickMs: 120,
    pollMs: 15,
    onChange: () => {},
  }));
  for (const r of runners) r.start();

  // Both players mostly attack, but each round either may decide to sit the
  // WHOLE round out, so the fixed tick has to commit a wait for them.  The
  // decision is per round and sticky: a dawdle that only delays by one loop
  // iteration would never reach the deadline, and the tick would go
  // untested while the test still claimed to cover it.
  let choices = 0;
  const dawdleUntil = [-1, -1];
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && !sessions.every(s => s.gameOver)) {
    for (let i = 0; i < 2; i++) {
      const r = runners[i];
      if (!r.myChoicePending) continue;
      const round = sessions[i].roundIndex;
      if (dawdleUntil[i] === round) continue;
      if (rng.next() < 0.25) { dawdleUntil[i] = round; continue; }
      if (r.submitLocal(towardOpponent(sessions[i], i))) choices++;
    }
    await sleep(8);
  }

  // Let the last round settle out.
  const quiet = Date.now() + 800;
  while (Date.now() < quiet) await sleep(20);
  for (const r of runners) r.stop();

  const hashes = sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
  const rounds = sessions.map(s => s.roundIndex);
  const winners = sessions.map(s => s.duelWinner);
  const entries = sessions.map(s => s.mergedLog.length);

  // Rounds actually played, from the log: one commit per active
  // participant opens each round.
  const roundsPlayed = sessions[0].mergedLog.filter(
    la => la.action.type === "commit" && la.actor === 0).length;
  const ticked = roundsPlayed * 2 - choices;

  console.log(`[duel-runtime] seed ${seed}: ${choices} choices, ` +
              `${ticked} tick-waits, ${entries[0]}/${entries[1]} entries, ` +
              `round ${rounds[0]}/${rounds[1]}, ` +
              `winner ${winners[0]}/${winners[1]}, hash ${hashes[0].slice(0, 12)}...`);

  // The whole point of section 2c: a player who does not choose gets a wait
  // committed for them.  If this never fired the scenario is not covering
  // the tick and the assertions below prove less than they look like they do.
  if (ticked <= 0)
    throw new Error(`[duel-runtime] seed ${seed}: the commit tick never fired ` +
                    `(${choices} choices for ${roundsPlayed} rounds)`);

  // A duel still running when the clock stops the test (winner -1) keeps
  // ticking through the quiet period, since the tick commits waits by
  // itself, so stop() can catch one client a protocol entry ahead of the
  // other: its own commit or reveal is in the relay and the other has not
  // received it.  That is a cut, not a divergence.  What must hold is that
  // the shorter log is a prefix of the longer one, with at most one
  // in-flight entry per participant between them; state is compared only
  // when both stopped at the same entry.
  const common = Math.min(entries[0], entries[1]);
  const prefixHashes = sessions.map(
    s => settleLogHash(VISIT_ID, s.mergedLog.slice(0, common)));
  if (prefixHashes[0] !== prefixHashes[1] || Math.abs(entries[0] - entries[1]) > 2)
    throw new Error(`[duel-runtime] seed ${seed}: clients diverged\n  ${hashes[0]}\n  ${hashes[1]}`);
  if (entries[0] !== entries[1] && winners[0] !== -1)
    throw new Error(`[duel-runtime] seed ${seed}: logs differ after the duel ended`);
  if (winners[0] !== winners[1])
    throw new Error(`[duel-runtime] seed ${seed}: winners disagree ${winners[0]} vs ${winners[1]}`);
  for (let i = 0; i < 2 && entries[0] === entries[1]; i++) {
    if (sessions[0].players[i].hp !== sessions[1].players[i].hp)
      throw new Error(`[duel-runtime] seed ${seed}: HP disagrees for p${i}`);
    if (sessions[0].players[i].pvpDamage !== sessions[1].players[i].pvpDamage)
      throw new Error(`[duel-runtime] seed ${seed}: pvp damage disagrees for p${i}`);
  }

  // The log both clients hold must replay to exactly the same place: this
  // is what the GSP will do at settlement, and the only thing that makes
  // the run bankable.
  const longer = entries[0] >= entries[1] ? sessions[0] : sessions[1];
  const replay = DungeonSession.replayDuel(
    "duel-runtime-" + seed, 3, setups(), VISIT_ID, longer.mergedLog);
  if (replay.mergedLog.length !== longer.mergedLog.length)
    throw new Error(`[duel-runtime] seed ${seed}: replay stopped at ` +
                    `${replay.mergedLog.length}/${longer.mergedLog.length}`);
  if (replay.duelWinner !== winners[0])
    throw new Error(`[duel-runtime] seed ${seed}: replay winner ${replay.duelWinner}`);
  console.log(`[duel-runtime] seed ${seed}: replay agrees ✓ OK`);

  // Every round in the log is well formed: commits, then reveals, then
  // actions.  A client that emitted them out of order would have been
  // rejected by the engine, but this pins the SHAPE independently.
  let i = 0;
  const log = sessions[0].mergedLog;
  while (i < log.length) {
    const commits = countRun(log, i, "commit");
    const reveals = countRun(log, i + commits, "reveal");
    // The test stops on the clock, so the last round may still be open.
    if (i + commits + reveals === log.length) break;
    if (commits === 0 || reveals !== commits)
      throw new Error(`[duel-runtime] seed ${seed}: malformed round at entry ${i} ` +
                      `(${commits} commits, ${reveals} reveals)`);
    i += commits + reveals;
    // Then up to `commits` ordinary actions (fewer if the duel ended).
    let acts = 0;
    while (i < log.length && log[i].action.type !== "commit" && acts < commits) { i++; acts++; }
  }
}

function countRun(log: { action: GameAction }[], from: number, type: string): number {
  let n = 0;
  while (from + n < log.length && log[from + n].action.type === type) n++;
  return n;
}

/**
 * A press per round must fight, and a press mid-round must not be lost.
 *
 * Two bugs live here, both of which a player felt as "I cannot hit him":
 *
 *  1. A press has to REACH the runner. main.ts refuses a key when
 *     `inputFull` says so and never calls submitLocal, and a duel reported
 *     full for most of every round, so a press landing mid-round was gone.
 *
 *  2. A press must be ONE round's choice. Repeating it as a standing order
 *     was worse than losing it: a player who pressed east once committed
 *     `move 1,0` for eleven straight rounds while their opponent circled
 *     and killed them, never landing a blow, with the client cheerfully
 *     reporting that they were acting.
 *
 * So: press toward the opponent once per round, through the same guard the
 * UI uses, and require real damage. Acting is not fighting.
 */
async function pressingEachRoundLandsBlows(): Promise<void> {
  const rng = new Lcg(99);
  const names = ["alice", "bob"];
  const relay = new MemoryRelay(rng, 12);
  const sessions = names.map(() =>
    DungeonSession.createDuel("duel-held-intent", 3, setups(), VISIT_ID));
  const runners = names.map((n, i) => new CoopRunner({
    session: sessions[i],
    me: i,
    names,
    transport: relay.transport(n),
    tickMs: 120,
    pollMs: 15,
    onChange: () => {},
  }));
  for (const r of runners) r.start();

  /** Exactly what main.ts does with a keypress, guard and all. */
  const press = (i: number, a: GameAction): boolean => {
    if (runners[i].inputFull) return false;
    return runners[i].submitLocal(a);
  };

  // alice presses once per round, always freshly aimed at bob. Crucially
  // she presses whether or not the window is open, which is what a person
  // does: a press that arrives mid-round must be held, not dropped.
  let presses = 0;
  const deadline = Date.now() + 6000;
  while (Date.now() < deadline && !sessions.every(s => s.gameOver)) {
    if (runners[1].myChoicePending) press(1, towardOpponent(sessions[1], 1));
    if (!sessions[0].gameOver && press(0, towardOpponent(sessions[0], 0))) presses++;
    await sleep(40);
  }
  const quiet = Date.now() + 800;
  while (Date.now() < quiet) await sleep(20);
  for (const r of runners) r.stop();

  const mine = sessions[0].mergedLog.filter(e => e.actor === 0);
  const moves = mine.filter(e => e.action.type === "move").length;
  const waits = mine.filter(e => e.action.type === "wait").length;
  const dealt = sessions[0].players[0].pvpDamage;
  console.log(`[duel-input] ${presses} presses -> ${moves} moves, ${waits} ` +
              `tick-waits, ${dealt} damage over ${sessions[0].roundIndex} rounds`);
  if (moves === 0)
    throw new Error("[duel-input] no action of the player's own reached the log");
  if (waits > moves)
    throw new Error(`[duel-input] more tick-waits (${waits}) than the ` +
                    `player's own moves (${moves}): presses are being eaten`);
  if (dealt === 0)
    throw new Error("[duel-input] the player acted but dealt no damage: " +
                    "acting is not fighting");

  console.log("[duel-input] ✓ OK");
}

/**
 * One press is ONE round's choice, and must not repeat itself.
 *
 * Direction alone cannot show this: two duellists standing adjacent and
 * trading blows correctly aim the same way every round. So press exactly
 * once and then never again, and count. A standing order gave eleven
 * actions from one press and marched the player into a wall; a consumed
 * buffer gives one.
 */
async function onePressIsOneRound(): Promise<void> {
  const rng = new Lcg(7);
  const names = ["alice", "bob"];
  const relay = new MemoryRelay(rng, 12);
  const sessions = names.map(() =>
    DungeonSession.createDuel("duel-one-press", 3, setups(), VISIT_ID));
  const runners = names.map((n, i) => new CoopRunner({
    session: sessions[i],
    me: i,
    names,
    transport: relay.transport(n),
    tickMs: 120,
    pollMs: 15,
    onChange: () => {},
  }));
  for (const r of runners) r.start();

  const first = towardOpponent(sessions[0], 0);
  if (runners[0].inputFull || !runners[0].submitLocal(first))
    throw new Error("[duel-one-press] the UI path refused the first press");

  // bob keeps the rounds turning; alice never presses again.
  const deadline = Date.now() + 3000;
  while (Date.now() < deadline && !sessions.every(s => s.gameOver)) {
    if (runners[1].myChoicePending) runners[1].submitLocal(towardOpponent(sessions[1], 1));
    await sleep(8);
  }
  const quiet = Date.now() + 600;
  while (Date.now() < quiet) await sleep(20);
  for (const r of runners) r.stop();

  const mine = sessions[0].mergedLog.filter(e => e.actor === 0);
  const own = mine.filter(e => e.action.type === first.type).length;
  const waits = mine.filter(e => e.action.type === "wait").length;
  console.log(`[duel-one-press] 1 press -> ${own} own action(s), ${waits} ` +
              `tick-wait(s) over ${sessions[0].roundIndex} rounds`);
  if (own !== 1)
    throw new Error(`[duel-one-press] one press produced ${own} actions; a ` +
                    `choice is repeating into rounds the player never chose`);
  if (runners[0].heldIntent !== null)
    throw new Error("[duel-one-press] the buffer still holds the press after " +
                    "it was committed");
  console.log("[duel-one-press] ✓ OK");
}

/**
 * A player with only arrow keys must be able to fight back.
 *
 * Every other test here aims with towardOpponent, which returns a DIAGONAL
 * step, and so does the obvious greedy bot. Two diagonal fighters meet and
 * trade blows, which is why bot versus bot passed while a real player could
 * not land a single hit in four separate duels: the bot sat diagonally
 * adjacent and the player's arrow keys swung into empty floor every round.
 * Diagonals are Q/E/Z/C and nobody finds them mid-fight.
 *
 * So: alice may only move orthogonally, like the arrow keys and WASD. She
 * must still deal damage.
 */
async function arrowKeysCanFight(): Promise<void> {
  const rng = new Lcg(5);
  const names = ["alice", "bob"];
  const relay = new MemoryRelay(rng, 12);
  const sessions = names.map(() =>
    DungeonSession.createDuel("duel-orthogonal", 3, setups(), VISIT_ID));
  const runners = names.map((n, i) => new CoopRunner({
    session: sessions[i],
    me: i,
    names,
    transport: relay.transport(n),
    tickMs: 120,
    pollMs: 15,
    onChange: () => {},
  }));
  for (const r of runners) r.start();

  /** Orthogonal only: what an arrow key or WASD can express. */
  const orthogonalAt = (me: number): GameAction => {
    const p = sessions[me].players[me];
    const q = sessions[me].players[me === 0 ? 1 : 0];
    const dx = q.x - p.x, dy = q.y - p.y;
    if (dx === 0 && dy === 0) return { type: "wait" };
    if (Math.abs(dx) >= Math.abs(dy))
      return { type: "move", dx: Math.sign(dx), dy: 0 };
    return { type: "move", dx: 0, dy: Math.sign(dy) };
  };

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !sessions.every(s => s.gameOver)) {
    if (runners[1].myChoicePending) runners[1].submitLocal(orthogonalAt(1));
    if (!runners[0].inputFull && !sessions[0].gameOver)
      runners[0].submitLocal(orthogonalAt(0));
    await sleep(40);
  }
  const quiet = Date.now() + 800;
  while (Date.now() < quiet) await sleep(20);
  for (const r of runners) r.stop();

  const dealt = sessions[0].players[0].pvpDamage;
  const taken = sessions[0].players[1].pvpDamage;
  console.log(`[duel-orthogonal] arrow-key player dealt ${dealt}, took ${taken}, ` +
              `over ${sessions[0].roundIndex} rounds`);
  if (dealt === 0)
    throw new Error("[duel-orthogonal] a player restricted to arrow keys " +
                    "never landed a blow: the opponent is unreachable from " +
                    "an orthogonal keyboard");
  console.log("[duel-orthogonal] ✓ OK");
}

/**
 * A refreshed client rebuilds a duel from the relay alone.
 *
 * This is the path a page reload takes. Nothing about a multiplayer run is
 * persisted locally on purpose -- persistRun skips when `coop` is set --
 * because the relay holds every message for the visit and replaying it from
 * cursor 0 reconstructs the merged log exactly. co_op_test covers that for
 * a co-op run; a duel was never covered, and a duel is the harder case: its
 * log carries commit and reveal entries, and the round protocol has to come
 * back up in the right phase rather than mid-round.
 *
 * A rebuilt client that disagrees about the log cannot settle, because a
 * settle needs the opponents' confirms to match its own hash exactly.
 */
async function reloadRebuildsTheDuel(): Promise<void> {
  const rng = new Lcg(11);
  const names = ["alice", "bob"];
  const relay = new MemoryRelay(rng, 12);
  const sessions = names.map(() =>
    DungeonSession.createDuel("duel-reload", 3, setups(), VISIT_ID));
  const runners = names.map((n, i) => new CoopRunner({
    session: sessions[i], me: i, names, transport: relay.transport(n),
    tickMs: 120, pollMs: 15, onChange: () => {},
  }));
  for (const r of runners) r.start();

  const deadline = Date.now() + 8000;
  while (Date.now() < deadline && !sessions.every(s => s.gameOver)) {
    for (let i = 0; i < 2; i++)
      if (runners[i].myChoicePending) runners[i].submitLocal(towardOpponent(sessions[i], i));
    await sleep(20);
  }
  const quiet = Date.now() + 800;
  while (Date.now() < quiet) await sleep(20);
  for (const r of runners) r.stop();
  if (!sessions[0].gameOver)
    throw new Error("[duel-reload] the duel did not finish; nothing to rebuild");

  const original = settleLogHash(VISIT_ID, sessions[0].mergedLog);
  const winner = sessions[0].duelWinner;

  // The refresh: a brand new client for bob, no local state at all.
  const rebuilt = DungeonSession.createDuel("duel-reload", 3, setups(), VISIT_ID);
  const late = new CoopRunner({
    session: rebuilt, me: 1, names, transport: relay.transport("bob"),
    tickMs: 100000, pollMs: 20, onChange: () => {},
  });
  late.start();
  const until = Date.now() + 3000;
  while (Date.now() < until
         && rebuilt.mergedLog.length < sessions[0].mergedLog.length) await sleep(20);
  late.stop();

  const rebuiltHash = settleLogHash(VISIT_ID, rebuilt.mergedLog);
  console.log(`[duel-reload] rebuilt ${rebuilt.mergedLog.length}/` +
              `${sessions[0].mergedLog.length} entries, winner ` +
              `${rebuilt.duelWinner}/${winner}, hash ` +
              `${rebuiltHash === original ? "matches" : "DIFFERS"}`);
  if (rebuilt.mergedLog.length !== sessions[0].mergedLog.length)
    throw new Error(`[duel-reload] rebuilt ${rebuilt.mergedLog.length} of ` +
                    `${sessions[0].mergedLog.length} entries: a refreshed ` +
                    `client cannot reconstruct the run`);
  if (rebuiltHash !== original)
    throw new Error("[duel-reload] the rebuilt log hashes differently, so a " +
                    "refreshed client could never settle");
  if (rebuilt.duelWinner !== winner)
    throw new Error(`[duel-reload] rebuilt winner ${rebuilt.duelWinner} but ` +
                    `the duel was won by ${winner}`);
  if (!rebuilt.gameOver)
    throw new Error("[duel-reload] the rebuilt session does not know the " +
                    "duel is over, so it will never settle");
  console.log("[duel-reload] ✓ OK");
}

/** localStorage for node: one store for both seats, as two tabs in one
    browser profile share one. */
class MemoryStorage {
  private m = new Map<string, string>();
  get length(): number { return this.m.size; }
  key(i: number): string | null { return [...this.m.keys()][i] ?? null; }
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  setItem(k: string, v: string): void { this.m.set(k, String(v)); }
  removeItem(k: string): void { this.m.delete(k); }
  clear(): void { this.m.clear(); }
  keys(): string[] { return [...this.m.keys()]; }
  snapshot(): Map<string, string> { return new Map(this.m); }
  restore(s: Map<string, string>): void { this.m = new Map(s); }
}

/**
 * Both seats of a duel in one browser profile, with a reload in the middle
 * of a round.
 *
 * Each runner stores its sealed choice in localStorage so a reload can
 * still open its commitment.  The key used to name only the visit and the
 * round, so two tabs overwrote each other: the second seat to commit
 * restored the first seat's choice as its own, counted the round as
 * chosen and never committed, and the duel stalled.  Here both runners
 * share one store, bob commits a round, reloads before alice has chosen,
 * alice then commits the same round, and the rebuilt bob must reveal its
 * OWN salt.  The driver keeps pressing for bob straight after the reload,
 * which also covers a press landing before the rebuilt tab has read the
 * relay.  The duel has to finish, agree, and replay.
 */
async function twoSeatsOneProfileSurviveAReload(): Promise<void> {
  const storage = new MemoryStorage();
  const g = globalThis as unknown as { localStorage?: unknown };
  const had = g.localStorage;
  g.localStorage = storage;
  try {
    const rng = new Lcg(23);
    const names = ["alice", "bob"];
    const relay = new MemoryRelay(rng, 6);
    const make = () => DungeonSession.createDuel("duel-two-tabs", 3, setups(), VISIT_ID);
    const sessions = [make(), make()];
    const runner = (i: number) => new CoopRunner({
      session: sessions[i], me: i, names, transport: relay.transport(names[i]),
      tickMs: 3600000, foeGraceMs: 3600000, pollMs: 5, onChange: () => {},
    });
    const runners = [runner(0), runner(1)];
    for (const r of runners) r.start();

    // Alice sits out round RELOAD_ROUND until bob has reloaded.
    const RELOAD_ROUND = 3;
    let holdAlice = true;
    let reloading = false;
    let reloaded = false;
    const deadline = Date.now() + 20000;
    while (!sessions.every(s => s.gameOver)) {
      if (Date.now() > deadline)
        throw new Error(`[duel-two-tabs] stalled at round ${sessions[0].roundIndex}/` +
                        `${sessions[1].roundIndex} (phase ${sessions[0].phase}/` +
                        `${sessions[1].phase}); reloaded: ${reloaded}`);
      for (let i = 0; i < 2 && !reloading; i++) {
        if (!runners[i].myChoicePending) continue;
        if (i === 0 && holdAlice && sessions[0].roundIndex === RELOAD_ROUND) continue;
        runners[i].submitLocal(towardOpponent(sessions[i], i));
      }
      // Bob has sealed the held round: reload him before alice chooses.
      if (!reloaded && sessions[1].roundIndex === RELOAD_ROUND
          && !runners[1].myChoicePending && sessions[1].phase === "commit") {
        reloading = true;
        await sleep(30);                     // bob's commit reaches the relay
        const kept = storage.snapshot();     // stop() clears; a reload does not
        runners[1].stop();
        storage.restore(kept);
        sessions[1] = make();
        runners[1] = runner(1);
        runners[1].start();
        reloaded = true;
        reloading = false;
        holdAlice = false;
      }
      await sleep(4);
    }
    const quiet = Date.now() + 200;
    while (Date.now() < quiet) await sleep(20);
    for (const r of runners) r.stop();

    if (!reloaded) throw new Error("[duel-two-tabs] the duel ended before the reload");
    // A press in the reloaded tab before it has read the relay must not go
    // out on an ordinal it already used.
    const sent = new Set<string>();
    for (const m of relay.log) {
      const k = `${m.from}/${m.n}`;
      if (sent.has(k)) throw new Error(`[duel-two-tabs] ${k} was sent twice`);
      sent.add(k);
    }
    const hashes = sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
    if (hashes[0] !== hashes[1])
      throw new Error(`[duel-two-tabs] clients diverged\n  ${hashes[0]}\n  ${hashes[1]}`);
    if (sessions[0].duelWinner !== sessions[1].duelWinner || sessions[0].duelWinner < 0)
      throw new Error(`[duel-two-tabs] winners ${sessions[0].duelWinner} vs ${sessions[1].duelWinner}`);
    const replay = DungeonSession.replayDuel("duel-two-tabs", 3, setups(), VISIT_ID,
                                             sessions[0].mergedLog, []);
    if (replay.duelWinner !== sessions[0].duelWinner)
      throw new Error("[duel-two-tabs] the log does not replay to the live outcome");
    if (storage.keys().some(k => k.startsWith(`rog:duelchoice:${VISIT_ID}:`)))
      throw new Error(`[duel-two-tabs] stored choices left behind: ${storage.keys().join(", ")}`);
    console.log(`[duel-two-tabs] ${sessions[0].mergedLog.length} entries over ` +
                `${sessions[0].roundIndex} rounds, reloaded bob at round ${RELOAD_ROUND}, ` +
                `winner ${sessions[0].duelWinner}`);
    console.log("[duel-two-tabs] ✓ OK");
  } finally {
    g.localStorage = had;
  }
}

async function main(): Promise<void> {
  for (const seed of [1, 2, 3]) await runScenario(seed);
  console.log("[duel-runtime] ✓ OK");
  await pressingEachRoundLandsBlows();
  await onePressIsOneRound();
  await arrowKeysCanFight();
  await reloadRebuildsTheDuel();
  await twoSeatsOneProfileSurviveAReload();
}

// An unhandled rejection makes `node dist/net/duel_test.js` exit non-zero,
// which is how the other suites here signal failure (no @types/node, so no
// process.exit).
main().catch(e => { console.error(String(e)); throw e; });
