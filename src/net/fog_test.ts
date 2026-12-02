/**
 * Convergence test for fog duels (backend docs/SPEC_psi_fog_duels.md,
 * build step 8): two CoopRunners, each with its own DungeonSession, joined
 * only by an in-memory relay.  Neither client is ever told where the other
 * is: during a hidden stretch each learns only what the PSI exchange
 * gives it, and the shared log is written at the opening.  At the end both
 * must hold the SAME merged log, the same winner and the same state, and
 * that log must replay in fog mode exactly as the GSP will replay it.
 *
 * The second half is the adversarial side, which lives here and not in the
 * devnet tests because the GSP never sees an exchange: a peer that lies in
 * each of the spec's section 7 ways, against an honest FogStretch that
 * must catch it at the opening (or on receipt) and write nothing.
 *
 * Run:  npx tsc && node dist/net/fog_test.js
 */

import { DungeonSession, GameAction, PlayerSetup } from "../game/session.js";
import { Tile, WIDTH, HEIGHT } from "../game/dungeon.js";
import { settleLogHash } from "../game/settle.js";
import { CoopMessage, CoopRunner, CoopTransport } from "./coop.js";
import { FogStretch, FogWire, mapSightCap } from "./fog.js";
import { SIGHT_CELLS, SIGHT_RADIUS } from "../psi/fog.js";
import { initPsi } from "../psi/backend.js";
import { PsiEngine, inlinePsi } from "../psi/engine.js";
import { finalise, message1, message2, message3, positionElements, prepare, psiSeed, reply,
         sightElements } from "../psi/fog.js";
import { auditPeer } from "../psi/audit.js";

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

/**
 * The inline engine, but every step finishes a few milliseconds after the
 * call, as on the web worker.  The runs below go once with each engine:
 * the worker's ordering (a stretch busy between a call and its answer) is
 * then covered by `npm test` without a browser.
 */
let delayN = 0;
function later<T>(f: () => T): Promise<T> {
  return new Promise((resolve, reject) => setTimeout(() => {
    try { resolve(f()); } catch (e) { reject(e); }
  }, 1 + (delayN++ % 4)));
}
const delayedPsi: PsiEngine = {
  kind: "worker",
  message1: p0 => later(() => message1(p0)),
  message2: (p1, m1) => later(() => message2(p1, m1)),
  message3: (p0, m2) => later(() => message3(p0, m2)),
  prepare: me => later(() => prepare(me)),
  reply: (p1, prepared, m1) => later(() => reply(p1, prepared, m1)),
  finalise: (me, t) => later(() => finalise(me, t)),
  audit: (o, t) => later(() => auditPeer(o, t)),
};
/** The engine the runners and stretches of the current pass use. */
let PSI: PsiEngine = inlinePsi;
/** Runner options shared by every runner here: only the driver chooses. */
function quietDeadlines() {
  return { tickMs: 3600000, foeGraceMs: 3600000, fogTickMs: 3600000,
           fogFoeGraceMs: 3600000, psi: PSI };
}

const VISIT_ID = 4242;
const SEED = "duel-parity-1";
const DEPTH = 3;

/** The parity fixture's arena: both through the south gate, spawning out
    of sight of each other at (56,38) and (51,34). */
function setups(): PlayerSetup[] {
  const base = {
    level: 3, strength: 13, dexterity: 11, constitution: 12,
    intelligence: 10, equipAttack: 5, equipDefense: 2,
  };
  return [
    { name: "alice", stats: { ...base }, hp: 60, maxHp: 60, entryDir: "south",
      potions: [], inventory: [{ rowid: 1, itemId: "short_sword", slot: "weapon" }] },
    { name: "bob", stats: { ...base }, hp: 60, maxHp: 60, entryDir: "south",
      potions: [], inventory: [{ rowid: 11, itemId: "short_sword", slot: "weapon" }] },
  ];
}

function fogSession(): DungeonSession {
  return DungeonSession.createDuel(SEED, DEPTH, setups(), VISIT_ID, [], true);
}

/**
 * Holds back delivery to one transport: a poll returns nothing from the
 * first message (by relay index) that `blocked` names, so order is kept.
 */
interface Gate { blocked: (m: CoopMessage, index: number) => boolean; }

/** In-memory relay: a shared log with per-transport cursors. */
class MemoryRelay {
  log: CoopMessage[] = [];
  transport(name: string, gate?: Gate): CoopTransport {
    let cursor = 0;
    const relay = this;
    return {
      async send(msg) {
        await sleep(1);
        relay.log.push({ from: name, n: msg.n, action: msg.action });
      },
      async poll() {
        await sleep(1);
        let end = relay.log.length;
        if (gate)
          for (let i = cursor; i < end; i++)
            if (gate.blocked(relay.log[i], i)) { end = i; break; }
        const out = relay.log.slice(cursor, end);
        cursor = end;
        return out;
      },
    };
  }
}

/**
 * localStorage for node, where there is none.  One for the whole test
 * process, which holds BOTH seats, so it keeps only the hidden-round
 * choices, whose keys name the participant.  An open round's key does not
 * (one seat per browser profile), and sharing it let one seat's pumpDuel
 * restore the other's choice and stall; the reloads below all happen in
 * hidden stretches, and the open rounds after them need no stored choice.
 */
class MemoryStorage {
  private m = new Map<string, string>();
  get length(): number { return this.m.size; }
  key(i: number): string | null { return [...this.m.keys()][i] ?? null; }
  getItem(k: string): string | null { return this.m.get(k) ?? null; }
  setItem(k: string, v: string): void { if (k.includes(":fog:")) this.m.set(k, String(v)); }
  removeItem(k: string): void { this.m.delete(k); }
  clear(): void { this.m.clear(); }
  keys(): string[] { return [...this.m.keys()]; }
  snapshot(): Map<string, string> { return new Map(this.m); }
  restore(s: Map<string, string>): void { this.m = new Map(s); }
}
const storage = new MemoryStorage();
(globalThis as unknown as { localStorage: unknown }).localStorage = storage;

function fogKind(a: unknown): string | null {
  const w = a as { type?: unknown; kind?: unknown };
  return w && w.type === "fog" ? String(w.kind) : null;
}

/** First step of a shortest walk from `from` to `to` over the terrain.
    The DRIVER knows both positions; the clients under test do not. */
function stepToward(s: DungeonSession, from: { x: number; y: number },
                    to: { x: number; y: number }): GameAction {
  if (from.x === to.x && from.y === to.y) return { type: "wait" };
  const seen = new Set<number>([to.y * WIDTH + to.x]);
  const queue: [number, number][] = [[to.x, to.y]];
  for (let h = 0; h < queue.length; h++) {
    const [x, y] = queue[h];
    if (Math.max(Math.abs(x - from.x), Math.abs(y - from.y)) === 1)
      return { type: "move", dx: x - from.x, dy: y - from.y };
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

async function honestPairConverges(): Promise<void> {
  const names = ["alice", "bob"];
  const relay = new MemoryRelay();
  const sessions = names.map(() => fogSession());
  if (!sessions[0].isRoundHidden())
    throw new Error("[fog-runtime] the fixture duel does not start hidden");

  const notes: string[] = [];
  const runners = names.map((n, i) => new CoopRunner({
    session: sessions[i], me: i, names, transport: relay.transport(n),
    // Only the driver chooses: the exchange is slow enough on the current
    // crypto backend that a short tick would commit waits over it.
    ...quietDeadlines(), pollMs: 5,
    onChange: () => {},
    onNote: (t, kind) => { if (kind === "warning") notes.push(`${n}: ${t}`); },
  }));
  for (const r of runners) r.start();

  let hiddenChoices = 0, openChoices = 0;
  let sawSplitView = false;
  const t0 = Date.now();
  const deadline = t0 + 240000;
  while (Date.now() < deadline && !sessions.every(s => s.gameOver)) {
    for (let i = 0; i < 2; i++) {
      const r = runners[i];
      if (r.fogProblem) throw new Error(`[fog-runtime] ${names[i]} gave up: ${r.fogProblem}`);
      if (!r.myChoicePending) continue;
      const hidden = r.inHiddenStretch;
      const a = stepToward(sessions[i], r.ownPosition, runners[1 - i].ownPosition);
      if (!r.submitLocal(a)) continue;
      if (hidden) hiddenChoices++; else openChoices++;
      // In a hidden stretch a client's own player has walked on while its
      // session stands still: that gap is the fog.
      const p = sessions[i].players[i];
      if (hidden && (p.x !== r.ownPosition.x || p.y !== r.ownPosition.y))
        sawSplitView = true;
    }
    await sleep(5);
  }
  const quiet = Date.now() + 500;
  while (Date.now() < quiet) await sleep(20);
  for (const r of runners) r.stop();

  if (notes.length) throw new Error("[fog-runtime] warnings:\n  " + notes.join("\n  "));
  if (!sessions.every(s => s.gameOver))
    throw new Error("[fog-runtime] the duel did not finish in time");

  const hashes = sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
  const winners = sessions.map(s => s.duelWinner);
  console.log(`[fog-runtime] ${hiddenChoices} hidden and ${openChoices} open choices, ` +
              `${sessions[0].mergedLog.length}/${sessions[1].mergedLog.length} entries, ` +
              `winner ${winners[0]}/${winners[1]}, hash ${hashes[0].slice(0, 12)}..., ` +
              `${Math.round((Date.now() - t0) / 1000)} s`);

  if (hiddenChoices === 0 || openChoices === 0)
    throw new Error("[fog-runtime] the run did not cover both kinds of round");
  if (!sawSplitView)
    throw new Error("[fog-runtime] no client ever walked ahead of its session");
  if (hashes[0] !== hashes[1])
    throw new Error(`[fog-runtime] clients diverged\n  ${hashes[0]}\n  ${hashes[1]}`);
  if (winners[0] !== winners[1] || winners[0] < 0)
    throw new Error(`[fog-runtime] winners ${winners[0]} vs ${winners[1]}`);
  for (let i = 0; i < 2; i++) {
    const a = sessions[0].players[i], b = sessions[1].players[i];
    if (a.hp !== b.hp || a.x !== b.x || a.y !== b.y)
      throw new Error(`[fog-runtime] state disagrees for p${i}`);
  }

  // What the GSP does at settlement: replay the log alone, in fog mode.
  const replay = DungeonSession.replayDuel(SEED, DEPTH, setups(), VISIT_ID,
                                           sessions[0].mergedLog, [], true);
  if (replay.mergedLog.length !== sessions[0].mergedLog.length
        || replay.duelWinner !== winners[0])
    throw new Error("[fog-runtime] the log does not replay to the live outcome");
  console.log("[fog-runtime] ✓ OK");
}

/* ------------------------------------------------------------------ */

const SALTS = ["00112233445566778899aabbccddeeff", "ffeeddccbbaa99887766554433221100"];

/**
 * Two FogStretches wired straight to each other, one round, with a hook
 * that can tamper with what travels.  In the fixture arena participant 0
 * travelling north comes into participant 1's view at sub-step 4, so one
 * round is a whole stretch: exchange, contact, openings, audit.
 */
function directPair(tamper: (from: number, w: FogWire) => FogWire | null,
                    prepare?: (st: FogStretch[], sessions: DungeonSession[]) => void) {
  const sessions = [fogSession(), fogSession()];
  const queues: FogWire[][] = [[], []];     // queues[i]: messages FOR i
  const frauds: (string | null)[] = [null, null];
  const halts: (string | null)[] = [null, null];
  const closed = [false, false];
  const st = [0, 1].map(i => new FogStretch(sessions[i], i as 0 | 1, {
    send: w => {
      const out = tamper(i, JSON.parse(JSON.stringify(w)) as FogWire);
      if (out) queues[1 - i].push(out);
    },
    onClosed: () => { closed[i] = true; },
    onFraud: r => { frauds[i] = r; },
    onHalt: r => { halts[i] = r; },
  }));
  prepare?.(st, sessions);

  st[1].choose({ type: "wait" }, SALTS[1]);
  st[0].choose({ type: "travel", dx: 0, dy: -1 }, SALTS[0]);
  for (let guard = 0; guard < 50 && (queues[0].length || queues[1].length); guard++)
    for (let i = 0; i < 2; i++)
      while (queues[i].length) st[i].onPeer(queues[i].shift()!);
  return { sessions, frauds, closed, halts, stretches: st };
}

/**
 * The padding cap is the map's, not the duellists': the same for any two
 * sessions of the map wherever the players stand, at least what any tile
 * sees, below the open-field 197, and the exact size of every tag body
 * whatever the real sight was, so a flight's size and work never vary.
 */
function padIsPublicAndConstant(): void {
  const a = fogSession(), b = fogSession();
  b.players[0].x = a.players[1].x; b.players[0].y = a.players[1].y;   // moved
  const cap = mapSightCap(a);
  if (mapSightCap(b) !== cap || mapSightCap(fogSession()) !== cap)
    throw new Error("[fog-pad] the cap depends on more than the map");
  if (cap >= SIGHT_CELLS || cap < 1) throw new Error(`[fog-pad] cap ${cap}`);
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      if (a.dungeon.getTile(x, y) === Tile.Wall) continue;
      let n = 0;
      for (let qy = 0; qy < HEIGHT; qy++)
        for (let qx = 0; qx < WIDTH; qx++)
          if (a.dungeon.getTile(qx, qy) !== Tile.Wall
                && Math.abs(qx - x) <= SIGHT_RADIUS && Math.abs(qy - y) <= SIGHT_RADIUS
                && a.sees(x, y, qx, qy)) n++;
      if (n > cap) throw new Error(`[fog-pad] ${x},${y} sees ${n} > cap ${cap}`);
    }
  // Every tag body in a real exchange holds exactly 8 * cap tags.
  const counts: number[] = [];
  const pads: number[] = [];
  const r = directPair((_f, w) => {
    if (w.kind === "m1" || w.kind === "m2") {
      counts.push(Number(w.tags.split("\n")[0].split(" ")[1]));
      pads.push(w.pad);
    }
    return w;
  });
  if (r.frauds[0] || r.frauds[1] || !r.closed[0] || !r.closed[1])
    throw new Error(`[fog-pad] honest pair failed: ${r.frauds.join(" / ")}`);
  if (counts.length !== 2 || counts.some(c => c !== 8 * cap) || pads.some(p => p !== cap))
    throw new Error(`[fog-pad] tag counts [${counts}] pads [${pads}], expected ${8 * cap}/${cap}`);
  console.log(`[fog-pad] cap ${cap} from the map alone (open field ${SIGHT_CELLS}); `
              + `both flights carry exactly ${8 * cap} tags`);

  // And the bytes a duellist sends are the same length whatever it sees:
  // one tile a step (a dead end) or the cap itself (the widest view).
  const walk = Array.from({ length: 8 }, () => ({ x: 40, y: 20 }));
  const lengths = [1, 8, 36, cap].map(n => {
    const cells = Array.from({ length: n }, (_, i) => ({ x: 30 + (i % 10), y: 10 + Math.floor(i / 10) }));
    const p = prepare({
      visitId: VISIT_ID, round: 3, participant: 1, seed: psiSeed(VISIT_ID, 3, 1, SALTS[1]),
      sight: sightElements(VISIT_ID, 3, walk.map(() => cells), cap),
      positions: positionElements(VISIT_ID, 3, walk), sightCap: cap,
    });
    return p.tags.length + p.blinded.length;
  });
  if (new Set(lengths).size !== 1)
    throw new Error(`[fog-pad] flight length varies with what is seen: [${lengths}]`);
  console.log(`[fog-pad] a flight is ${lengths[0]} bytes whether 1, 8, 36 or ${cap} tiles a step are seen`);

  // A peer that pads differently, or an older client that sends no pad,
  // stops the duel as a version mismatch, not as an accusation.
  for (const [what, pad] of [["a different pad", cap + 1], ["no pad (older client)", undefined],
                             ["a pad that is markup", "<img src=x onerror=alert(1)>"]] as
       [string, unknown][]) {
    const m = directPair((from, w) => {
      if (from === 0 && w.kind === "m1") (w as { pad?: unknown }).pad = pad;
      return w;
    });
    if (!m.halts[1] || !m.halts[1].includes("same version") || m.frauds[1]
          || m.halts[1].includes("<"))
      throw new Error(`[fog-pad] ${what}: halt "${m.halts[1]}", fraud "${m.frauds[1]}"`);
    if (m.closed[1] || m.sessions[1].mergedLog.length !== 0)
      throw new Error(`[fog-pad] ${what}: wrote rounds anyway`);
    console.log(`[fog-pad] ${what}: stopped, not accused (${m.halts[1]})`);
  }
}

function flipChar(body: string, at: number): string {
  const c = body[at] === "A" ? "B" : "A";
  return body.slice(0, at) + c + body.slice(at + 1);
}

function expectCaught(name: string, who: number,
                      r: { sessions: DungeonSession[]; frauds: (string | null)[];
                           closed: boolean[] }, needle: string): void {
  const reason = r.frauds[who];
  if (!reason)
    throw new Error(`[fog-liar] ${name}: participant ${who} did not catch it`);
  if (!reason.includes(needle))
    throw new Error(`[fog-liar] ${name}: caught, but as "${reason}"`);
  if (r.closed[who] || r.sessions[who].mergedLog.length !== 0)
    throw new Error(`[fog-liar] ${name}: the honest side wrote the rounds anyway`);
  console.log(`[fog-liar] ${name}: caught (${reason})`);
}

function liarsAreCaught(): void {
  // The control: nobody lies, both close, both hold the same six entries.
  const honest = directPair((_f, w) => w);
  if (honest.frauds[0] || honest.frauds[1] || !honest.closed[0] || !honest.closed[1])
    throw new Error(`[fog-liar] honest pair failed: ${honest.frauds.join(" / ")}`);
  const h = honest.sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
  if (h[0] !== h[1] || honest.sessions[0].mergedLog.length !== 6)
    throw new Error("[fog-liar] honest pair did not write the same round");
  const p0 = honest.sessions[1].players[0];
  if (p0.x !== 56 || p0.y !== 34 || honest.sessions[0].isRoundHidden())
    throw new Error(`[fog-liar] honest pair: p0 at ${p0.x},${p0.y}, expected the cut at 56,34`);
  console.log("[fog-liar] honest pair: contact at sub-step 4, both wrote the round");

  // Opens a different action from the one it committed to.
  expectCaught("opening a different action", 1, directPair((from, w) => {
    if (from === 0 && w.kind === "open") w.rounds[0].action = { type: "wait" };
    return w;
  }), "does not match the commitment");

  // A corrupted flight: one tag changed in transit (or by the sender).
  expectCaught("a wrong tag", 1, directPair((from, w) => {
    if (from === 0 && w.kind === "m1") w.tags = flipChar(w.tags, 20);
    return w;
  }), "message 1 tags");

  // Probing: more blinded points than a duellist has positions.
  expectCaught("too many blinded points", 1, directPair((from, w) => {
    if (from === 0 && w.kind === "m1") {
      const lines = w.blinded.split("\n");
      w.blinded = `A ${lines.length - 1}\n` + lines.slice(1, -1).concat(lines[1]).join("\n") + "\n";
    }
    return w;
  }), "count");

  // Lying about where it stands: its sets are honest sets for a tile it
  // is not on (one step along the corridor, still in view, so the round
  // still ends in contact and an opening).  The walk replayed from where
  // the session has it gives different bytes.
  expectCaught("a false position", 0, directPair((_f, w) => w, st => {
    st[1].pos = { x: 52, y: 34 };
  }), "differs at byte");

  // A lie that produces NO contact (hiding, or a false position out of
  // view) opens nothing that round: see liarWhoHidesIsCaughtLater.
}

/** A distinct salt per participant and round. */
function saltFor(who: number, round: number): string {
  return (who === 0 ? "a" : "b") + round.toString(16).padStart(31, "0");
}

/**
 * directPair over several rounds: script[r] is [participant 0's action,
 * participant 1's action] for hidden round r, played for as long as both
 * still owe a choice.  With `lie`, participant 1 computes its round
 * `lie.round` sets from `lie.at` instead of where it stands, then goes back
 * to where its true walk put it and plays honestly after that.
 */
function directRounds(script: [GameAction, GameAction][],
                      lie?: { round: number; at: { x: number; y: number } }) {
  const sessions = [fogSession(), fogSession()];
  const queues: FogWire[][] = [[], []];
  const frauds: (string | null)[] = [null, null];
  const closed = [false, false];
  const st = [0, 1].map(i => new FogStretch(sessions[i], i as 0 | 1, {
    send: w => { queues[1 - i].push(JSON.parse(JSON.stringify(w)) as FogWire); },
    onClosed: () => { closed[i] = true; },
    onFraud: r => { frauds[i] = r; },
  }));
  /** Rounds that ended with neither side opening. */
  const quiet: number[] = [];
  let played = 0;
  for (let r = 0; r < script.length; r++) {
    if (!st[0].needChoice || !st[1].needChoice) break;
    played++;
    let truth: { x: number; y: number } | null = null;
    if (lie && lie.round === r) { truth = { ...st[1].pos }; st[1].pos = { ...lie.at }; }
    st[1].choose(script[r][1], saltFor(1, r));
    st[0].choose(script[r][0], saltFor(0, r));
    for (let guard = 0; guard < 50 && (queues[0].length || queues[1].length); guard++)
      for (let i = 0; i < 2; i++)
        while (queues[i].length) st[i].onPeer(queues[i].shift()!);
    if (truth) {
      const w = sessions[1].hiddenWalkFrom(truth.x, truth.y, script[r][1]);
      st[1].pos = { x: w[w.length - 1][0], y: w[w.length - 1][1] };
    }
    if (!st[0].isClosing && !st[1].isClosing) quiet.push(r);
  }
  return { sessions, frauds, closed, quiet, played };
}

/** A floor tile far from both spawns, out of anyone's sight. */
function farTile(s: DungeonSession): { x: number; y: number } {
  let best = { x: 0, y: 0 }, bestD = -1;
  for (let y = 0; y < HEIGHT; y++)
    for (let x = 0; x < WIDTH; x++) {
      if (s.dungeon.getTile(x, y) !== Tile.Floor) continue;
      const d = Math.min(Math.abs(x - 56) + Math.abs(y - 38), Math.abs(x - 51) + Math.abs(y - 34));
      if (d > bestD) { bestD = d; best = { x, y }; }
    }
  return best;
}

/**
 * The cheat that hides (spec section 7): participant 1 lies about where it
 * stands in round 1, when participant 0's travel north honestly brings them
 * into sight at sub-step 4.  The lie hides it, so neither side opens and
 * play goes on, participant 0's travel uncut to the end of the corridor at
 * (56,34).  In round 2 both wait there, in plain sight, so contact comes at
 * sub-step 1, both open rounds 0 to 2, and participant 0's audit, which
 * replays participant 1 from its true start, must name round 1.
 */
function liarWhoHidesIsCaughtLater(): void {
  const north: GameAction = { type: "travel", dx: 0, dy: -1 };
  const wait: GameAction = { type: "wait" };
  const script: [GameAction, GameAction][] = [[wait, wait], [north, wait], [wait, wait]];

  // Control: the same script with nobody lying.  Round 0 passes in the
  // dark, round 1 ends in contact, and both write the two-round stretch.
  const honest = directRounds(script);
  if (honest.frauds[0] || honest.frauds[1] || !honest.closed[0] || !honest.closed[1])
    throw new Error(`[fog-hider] control failed: ${honest.frauds.join(" / ")}`);
  const hh = honest.sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
  if (hh[0] !== hh[1] || honest.sessions[0].mergedLog.length !== 12
        || honest.quiet.join() !== "0")
    throw new Error(`[fog-hider] control: ${honest.sessions[0].mergedLog.length} entries, `
                    + `quiet rounds [${honest.quiet}], hashes ${hh[0] === hh[1] ? "agree" : "differ"}`);
  console.log(`[fog-hider] control: round 0 dark, contact in round 1, both wrote `
              + `${honest.sessions[0].mergedLog.length} entries, hash ${hh[0].slice(0, 12)}...`);

  // A longer honest stretch through the same harness: two dark rounds,
  // contact in the third, eighteen identical entries on both sides.
  const longer = directRounds([[wait, wait], [wait, wait], [north, wait]]);
  const lh = longer.sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
  if (longer.frauds[0] || longer.frauds[1] || !longer.closed[0] || !longer.closed[1]
        || lh[0] !== lh[1] || longer.sessions[0].mergedLog.length !== 18)
    throw new Error(`[fog-hider] three-round control failed: ${longer.frauds.join(" / ")}`);
  console.log(`[fog-hider] control: rounds 0-1 dark, contact in round 2, both wrote 18 entries`);

  const at = farTile(honest.sessions[0]);
  const liar = directRounds(script, { round: 1, at });
  if (!liar.quiet.includes(1))
    throw new Error(`[fog-hider] the lie at ${at.x},${at.y} did not hide round 1's contact`);
  if (liar.played !== 3 || liar.quiet.includes(2))
    throw new Error(`[fog-hider] no later opening happened (quiet rounds [${liar.quiet}])`);
  const reason = liar.frauds[0];
  if (!reason)
    throw new Error("[fog-hider] participant 0 accepted a stretch with a hidden lie in it");
  if (!reason.startsWith("round 1:"))
    throw new Error(`[fog-hider] caught, but not for round 1: "${reason}"`);
  if (liar.closed[0] || liar.sessions[0].mergedLog.length !== 0)
    throw new Error("[fog-hider] the honest side wrote the rounds anyway");
  console.log(`[fog-hider] a lie from ${at.x},${at.y} hid round 1's contact, round 2 `
              + `opened, caught (${reason})`);
}

/* ------------------------------------------------------------------ */
/* Reloads in the middle of a hidden stretch                          */
/* ------------------------------------------------------------------ */

const NAMES = ["alice", "bob"];
/** Hidden rounds both spend standing still before hunting, so the
    stretch is several rounds long before anyone can meet. */
const WAIT_ROUNDS = 3;

interface Rig {
  relay: MemoryRelay;
  sessions: DungeonSession[];
  runners: CoopRunner[];
  gates: Gate[];
  /** While set, `who` is not given a choice for hidden round `round`. */
  block: { who: number; round: number } | null;
  notes: string[];
  reloading: boolean;
  halted: boolean;
}

function rigRunner(rig: Rig, i: number): CoopRunner {
  return new CoopRunner({
    session: rig.sessions[i], me: i, names: NAMES,
    transport: rig.relay.transport(NAMES[i], rig.gates[i]),
    ...quietDeadlines(), pollMs: 5,
    onChange: () => {},
    onNote: (t, kind) => { if (kind === "warning") rig.notes.push(`${NAMES[i]}: ${t}`); },
  });
}

function newRig(): Rig {
  storage.clear();
  const rig: Rig = {
    relay: new MemoryRelay(), sessions: [fogSession(), fogSession()], runners: [],
    gates: [{ blocked: () => false }, { blocked: () => false }],
    block: null, notes: [], reloading: false, halted: false,
  };
  rig.runners = [0, 1].map(i => rigRunner(rig, i));
  for (const r of rig.runners) r.start();
  return rig;
}

/** The driver: wait out the first hidden rounds, then hunt. */
async function driveRig(rig: Rig): Promise<void> {
  const deadline = Date.now() + 120000;
  while (!rig.halted && !rig.sessions.every(s => s.gameOver)) {
    if (Date.now() > deadline) throw new Error("[fog-reload] the duel did not finish in time");
    for (let i = 0; i < 2 && !rig.reloading; i++) {
      const r = rig.runners[i];
      if (r.fogProblem || !r.myChoicePending) continue;
      const hr = r.hiddenRound;
      if (rig.block && rig.block.who === i && hr === rig.block.round) continue;
      r.submitLocal(hr !== null && hr < WAIT_ROUNDS ? { type: "wait" }
                    : stepToward(rig.sessions[i], r.ownPosition, rig.runners[1 - i].ownPosition));
    }
    await sleep(5);
  }
}

async function until(what: string, pred: () => boolean, ms = 30000): Promise<void> {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`[fog-reload] timed out waiting for ${what}`);
    await sleep(5);
  }
}

/** Relay index of the first `kind` message from `from` (of `round`, if
    given) at or after `start`, or -1. */
function relayFind(rig: Rig, from: string, kind: string, round?: number, start = 0): number {
  for (let i = start; i < rig.relay.log.length; i++) {
    const m = rig.relay.log[i];
    if (m.from !== from || fogKind(m.action) !== kind) continue;
    if (round !== undefined && (m.action as unknown as { round: number }).round !== round) continue;
    return i;
  }
  return -1;
}

function sentBy(rig: Rig, from: string): number {
  return rig.relay.log.filter(m => m.from === from).length;
}

/**
 * A page reload for participant `who`: the runner and its session are
 * gone, storage survives (stop() clears the duel's choices, which a real
 * reload does not, hence the snapshot), and a fresh client reads the relay
 * from index 0.  `meddle` runs between, to change what storage holds.
 */
async function reload(rig: Rig, who: number, meddle?: () => void): Promise<void> {
  rig.reloading = true;
  const kept = storage.snapshot();
  rig.runners[who].stop();
  storage.restore(kept);
  await sleep(20);                 // anything already in flight lands
  meddle?.();
  rig.sessions[who] = fogSession();
  rig.runners[who] = rigRunner(rig, who);
  rig.runners[who].start();
  rig.reloading = false;
}

/** Plays the rest of the duel out and checks both clients agree. */
async function finishRig(rig: Rig, label: string, driving: Promise<void>,
                         rebuiltAt: string): Promise<void> {
  await driving;
  const quiet = Date.now() + 300;
  while (Date.now() < quiet) await sleep(20);
  for (const r of rig.runners) r.stop();

  if (rig.notes.length) throw new Error(`[fog-reload] ${label}: warnings:\n  ` + rig.notes.join("\n  "));
  const seen = new Set<string>();
  for (const m of rig.relay.log) {
    const k = `${m.from}/${m.n}`;
    if (seen.has(k)) throw new Error(`[fog-reload] ${label}: ${k} was sent twice`);
    seen.add(k);
  }
  const s = rig.sessions;
  const hashes = s.map(x => settleLogHash(VISIT_ID, x.mergedLog));
  const winners = s.map(x => x.duelWinner);
  if (hashes[0] !== hashes[1])
    throw new Error(`[fog-reload] ${label}: clients diverged\n  ${hashes[0]}\n  ${hashes[1]}`);
  if (winners[0] !== winners[1] || winners[0] < 0)
    throw new Error(`[fog-reload] ${label}: winners ${winners[0]} vs ${winners[1]}`);
  const replay = DungeonSession.replayDuel(SEED, DEPTH, setups(), VISIT_ID, s[0].mergedLog, [], true);
  if (replay.mergedLog.length !== s[0].mergedLog.length || replay.duelWinner !== winners[0])
    throw new Error(`[fog-reload] ${label}: the log does not replay to the live outcome`);
  console.log(`[fog-reload] ${label}: rebuilt ${rebuiltAt}; ${s[0].mergedLog.length}/`
              + `${s[1].mergedLog.length} entries, winner ${winners[0]}/${winners[1]}, `
              + `hash ${hashes[0].slice(0, 12)}..., replays`);
  storage.clear();
}

/** Between two hidden rounds, three rounds ahead of the session. */
async function reloadBetweenRounds(who: number): Promise<void> {
  const rig = newRig();
  const driving = driveRig(rig);
  rig.block = { who, round: WAIT_ROUNDS };
  const me = rig.runners[who];
  await until("round 3", () => me.hiddenRound === WAIT_ROUNDS && me.myChoicePending
              && relayFind(rig, "alice", "m3", WAIT_ROUNDS - 1) >= 0);
  const before = sentBy(rig, NAMES[who]);
  await reload(rig, who);
  const back = rig.runners[who];
  await until("the rebuild", () => back.hiddenRound === WAIT_ROUNDS && back.myChoicePending
              && !back.hasPendingOwn);
  if (sentBy(rig, NAMES[who]) !== before || rig.sessions[who].mergedLog.length !== 0)
    throw new Error("[fog-reload] the rebuild sent or wrote something");
  rig.block = null;
  await finishRig(rig, `${NAMES[who]}, between rounds`, driving,
                  `at hidden round ${WAIT_ROUNDS} with the session at round `
                  + `${rig.sessions[who].roundIndex}`);
}

/** Participant 0 has sent its m1 and participant 1 has not answered. */
async function reloadAfterOwnM1(): Promise<void> {
  const rig = newRig();
  const driving = driveRig(rig);
  rig.block = { who: 1, round: WAIT_ROUNDS };
  await until("alice's m1", () => relayFind(rig, "alice", "m1", WAIT_ROUNDS) >= 0);
  const before = sentBy(rig, "alice");
  await reload(rig, 0);
  const back = rig.runners[0];
  await until("the rebuild", () => back.hiddenRound === WAIT_ROUNDS && !back.myChoicePending
              && !back.hasPendingOwn);
  if (sentBy(rig, "alice") !== before) throw new Error("[fog-reload] the rebuild resent m1");
  rig.block = null;
  await finishRig(rig, "alice, m1 out and unanswered", driving,
                  `with round ${WAIT_ROUNDS} sealed from storage`);
}

/** Participant 1 has sealed its choice; nothing of it has gone out, since
    participant 0's m1 has not arrived. */
async function reloadAfterSealingUnsent(): Promise<void> {
  const rig = newRig();
  const driving = driveRig(rig);
  rig.block = { who: 0, round: WAIT_ROUNDS };
  const bob = rig.runners[1];
  await until("bob's choice", () => bob.hiddenRound === WAIT_ROUNDS && !bob.myChoicePending);
  await reload(rig, 1);
  const back = rig.runners[1];
  await until("the rebuild", () => back.hiddenRound === WAIT_ROUNDS && !back.myChoicePending
              && !back.hasPendingOwn);
  rig.block = null;
  await finishRig(rig, "bob, sealed but nothing sent", driving,
                  `with round ${WAIT_ROUNDS} sealed from storage`);
}

/** Participant 1 has sent its m2 and participant 0's m3 is not in yet. */
async function reloadBetweenM2AndM3(): Promise<void> {
  const rig = newRig();
  const driving = driveRig(rig);
  rig.gates[1].blocked = m => m.from === "alice" && fogKind(m.action) === "m3"
    && (m.action as unknown as { round: number }).round === WAIT_ROUNDS;
  await until("bob's m2", () => relayFind(rig, "bob", "m2", WAIT_ROUNDS) >= 0
              && relayFind(rig, "alice", "m3", WAIT_ROUNDS) >= 0);
  const before = sentBy(rig, "bob");
  await reload(rig, 1);
  const back = rig.runners[1];
  await until("the rebuild", () => back.hiddenRound === WAIT_ROUNDS && !back.myChoicePending
              && !back.hasPendingOwn);
  if (sentBy(rig, "bob") !== before) throw new Error("[fog-reload] the rebuild resent m2");
  rig.gates[1].blocked = () => false;
  await finishRig(rig, "bob, between m2 and m3", driving,
                  `waiting on round ${WAIT_ROUNDS}'s m3`);
}

/**
 * Contact, with one opening outstanding.  Bob is kept from seeing each of
 * alice's m3 until it is clear whether an opening came with it; the first
 * one that does is the contact round, so alice has opened and bob has not.
 * Then either alice (her opening out, bob's outstanding) or bob (alice's
 * opening waiting for him, his own not yet made) reloads.
 */
async function reloadWithOneOpening(who: number): Promise<void> {
  const rig = newRig();
  const driving = driveRig(rig);
  let released = -1;
  rig.gates[1].blocked = (m, i) => i > released && m.from === "alice" && fogKind(m.action) === "m3";
  let contact = -1;
  for (;;) {
    await until("an m3 from alice", () => relayFind(rig, "alice", "m3", undefined, released + 1) >= 0);
    const at = relayFind(rig, "alice", "m3", undefined, released + 1);
    await sleep(40);
    const open = relayFind(rig, "alice", "open");
    if (open >= 0) {
      contact = (rig.relay.log[at].action as unknown as { round: number }).round;
      break;
    }
    released = at;
  }
  if (relayFind(rig, "bob", "open") >= 0) throw new Error("[fog-reload] bob opened through the gate");
  const before = sentBy(rig, NAMES[who]);
  await reload(rig, who);
  const back = rig.runners[who];
  await until("the rebuild", () => back.inHiddenStretch && back.hiddenRound === contact
              && !back.myChoicePending && !back.hasPendingOwn);
  if (sentBy(rig, NAMES[who]) !== before || rig.sessions[who].mergedLog.length !== 0)
    throw new Error("[fog-reload] the rebuild sent or wrote something");
  rig.gates[1].blocked = () => false;
  await finishRig(rig, who === 0 ? "alice, her opening out and bob's outstanding"
                                 : "bob, alice's opening waiting and his not made",
                  driving, `at the contact in hidden round ${contact}`);
}

/**
 * The negatives: a choice the relay shows was made is missing from storage
 * ("missing"), or storage holds one that does not reproduce the m1 the relay
 * holds ("altered": same action, another salt).
 */
async function reloadWithBadStoredChoice(how: "missing" | "altered"): Promise<void> {
  const rig = newRig();
  const driving = driveRig(rig);
  rig.block = { who: 1, round: WAIT_ROUNDS };
  await until("alice's m1", () => relayFind(rig, "alice", "m1", WAIT_ROUNDS) >= 0);
  const before = sentBy(rig, "alice");
  let dropped = 0;
  await reload(rig, 0, () => {
    for (const k of storage.keys())
      if (k.includes(":fog:0:") && k.endsWith(`:${WAIT_ROUNDS}`)) {
        if (how === "missing") storage.removeItem(k);
        else {
          const c = JSON.parse(storage.getItem(k)!) as { action: GameAction; salt: string };
          storage.setItem(k, JSON.stringify({ action: c.action, salt: saltFor(0, 99) }));
        }
        dropped++;
      }
  });
  if (dropped !== 1) throw new Error(`[fog-reload] expected one stored choice to change, found ${dropped}`);
  const back = rig.runners[0];
  await until("the refusal", () => back.fogProblem !== null);
  await sleep(200);
  rig.halted = true;
  await driving;
  for (const r of rig.runners) r.stop();
  const problem = back.fogProblem!;
  const want = how === "missing" ? [`hidden round ${WAIT_ROUNDS}`, "not in storage"]
                                 : [`m1 of round ${WAIT_ROUNDS}`, "does not come out the same"];
  if (!want.every(w => problem.includes(w)))
    throw new Error(`[fog-reload] stopped, but as "${problem}"`);
  if (sentBy(rig, "alice") !== before || rig.sessions[0].mergedLog.length !== 0)
    throw new Error("[fog-reload] the client sent or wrote something without its choice");
  if (back.myChoicePending) throw new Error("[fog-reload] the client still asks for a choice");
  console.log(`[fog-reload] alice with her stored round ${WAIT_ROUNDS} ${how}: stopped, `
              + `sent and wrote nothing (${problem})`);
  storage.clear();
}

async function reloadsResume(): Promise<void> {
  await reloadBetweenRounds(0);
  await reloadBetweenRounds(1);
  await reloadAfterOwnM1();
  await reloadAfterSealingUnsent();
  await reloadBetweenM2AndM3();
  await reloadWithOneOpening(0);
  await reloadWithOneOpening(1);
  await reloadWithBadStoredChoice("missing");
  await reloadWithBadStoredChoice("altered");
}

/**
 * directPair with the delayed engine: messages are handed over only while
 * the receiving stretch is not busy, as the runner does.
 */
async function directPairLater(tamper: (from: number, w: FogWire) => FogWire | null) {
  const sessions = [fogSession(), fogSession()];
  const queues: FogWire[][] = [[], []];
  const frauds: (string | null)[] = [null, null];
  const closed = [false, false];
  const st = [0, 1].map(i => new FogStretch(sessions[i], i as 0 | 1, {
    send: w => {
      const out = tamper(i, JSON.parse(JSON.stringify(w)) as FogWire);
      if (out) queues[1 - i].push(out);
    },
    onClosed: () => { closed[i] = true; },
    onFraud: r => { frauds[i] = r; },
  }, delayedPsi));
  st[1].choose({ type: "wait" }, SALTS[1]);
  st[0].choose({ type: "travel", dx: 0, dy: -1 }, SALTS[0]);
  for (let guard = 0; guard < 2000; guard++) {
    if (!queues[0].length && !queues[1].length && !st[0].isBusy && !st[1].isBusy) break;
    for (let i = 0; i < 2; i++)
      while (queues[i].length && !st[i].isBusy) st[i].onPeer(queues[i].shift()!);
    await sleep(2);
  }
  return { sessions, frauds, closed };
}

async function liarsAreCaughtLater(): Promise<void> {
  const honest = await directPairLater((_f, w) => w);
  if (honest.frauds[0] || honest.frauds[1] || !honest.closed[0] || !honest.closed[1])
    throw new Error(`[fog-liar] honest pair, later: ${honest.frauds.join(" / ")}`);
  const h = honest.sessions.map(s => settleLogHash(VISIT_ID, s.mergedLog));
  if (h[0] !== h[1] || honest.sessions[0].mergedLog.length !== 6)
    throw new Error("[fog-liar] honest pair, later: did not write the same round");
  console.log("[fog-liar] honest pair, later: both wrote the round");
  expectCaught("a wrong tag, later", 1, await directPairLater((from, w) => {
    if (from === 0 && w.kind === "m1") w.tags = flipChar(w.tags, 20);
    return w;
  }), "message 1 tags");
  expectCaught("too many blinded points, later", 1, await directPairLater((from, w) => {
    if (from === 0 && w.kind === "m1") {
      const lines = w.blinded.split("\n");
      w.blinded = `A ${lines.length - 1}\n` + lines.slice(1, -1).concat(lines[1]).join("\n") + "\n";
    }
    return w;
  }), "count");
  expectCaught("opening a different action, later", 1, await directPairLater((from, w) => {
    if (from === 0 && w.kind === "open") w.rounds[0].action = { type: "wait" };
    return w;
  }), "does not match the commitment");
}

async function main(): Promise<void> {
  // The one async step: load libsodium.  Without it everything below still
  // passes, on the slow fallback backend.
  await initPsi();
  padIsPublicAndConstant();
  console.log("[fog-pad] ✓ OK");
  liarsAreCaught();
  console.log("[fog-liar] ✓ OK");
  liarWhoHidesIsCaughtLater();
  console.log("[fog-hider] ✓ OK");
  await honestPairConverges();
  await reloadsResume();
  console.log("[fog-reload] ✓ OK");

  // Again, with every PSI step answered later, as by the web worker.
  console.log("[fog-later] the same runs with each PSI step finishing after its call");
  PSI = delayedPsi;
  await liarsAreCaughtLater();
  await honestPairConverges();
  await reloadsResume();
  console.log("[fog-later] ✓ OK");
}

main().catch(e => { console.error(String(e)); throw e; });
