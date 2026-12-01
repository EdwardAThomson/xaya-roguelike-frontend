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
import { FogStretch, FogWire } from "./fog.js";
import { initPsi } from "../psi/backend.js";

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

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

/** In-memory relay: a shared log with per-transport cursors. */
class MemoryRelay {
  log: CoopMessage[] = [];
  transport(name: string): CoopTransport {
    let cursor = 0;
    const relay = this;
    return {
      async send(msg) {
        await sleep(1);
        relay.log.push({ from: name, n: msg.n, action: msg.action });
      },
      async poll() {
        await sleep(1);
        const out = relay.log.slice(cursor);
        cursor = relay.log.length;
        return out;
      },
    };
  }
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
    tickMs: 3600000, foeGraceMs: 3600000, pollMs: 5,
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
  const closed = [false, false];
  const st = [0, 1].map(i => new FogStretch(sessions[i], i as 0 | 1, {
    send: w => {
      const out = tamper(i, JSON.parse(JSON.stringify(w)) as FogWire);
      if (out) queues[1 - i].push(out);
    },
    onClosed: () => { closed[i] = true; },
    onFraud: r => { frauds[i] = r; },
  }));
  prepare?.(st, sessions);

  st[1].choose({ type: "wait" }, SALTS[1]);
  st[0].choose({ type: "travel", dx: 0, dy: -1 }, SALTS[0]);
  for (let guard = 0; guard < 50 && (queues[0].length || queues[1].length); guard++)
    for (let i = 0; i < 2; i++)
      while (queues[i].length) st[i].onPeer(queues[i].shift()!);
  return { sessions, frauds, closed };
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

  // Not covered here: a lie that produces NO contact (hiding, or a false
  // position out of view).  Nothing opens that round, so nothing can catch
  // it yet; it is caught by this same audit at the next opening, which
  // replays every round of the stretch.
}

async function main(): Promise<void> {
  // The one async step: load libsodium.  Without it everything below still
  // passes, on the slow fallback backend.
  await initPsi();
  liarsAreCaught();
  console.log("[fog-liar] ✓ OK");
  await honestPairConverges();
}

main().catch(e => { console.error(String(e)); throw e; });
