/**
 * N-scaling harness for the co-op runtime (backend
 * docs/ENGINE_BATCH_checklist.md item 22).  It pins what was measured by
 * hand on 2026-09-16: the time a co-op ROUND takes does not grow with the
 * party, because every client sends its own action as soon as it has one
 * and the round closes when the last of them arrives, so N players cost
 * one relay hop, not N.
 *
 * N CoopRunners share an in-memory relay with a FIXED delivery delay (no
 * randomness, so the comparison is fair) and every player has their next
 * key press ready at once, i.e. no human think time: what is left is the
 * protocol floor.  Each N plays the same number of rounds; the test prints
 * milliseconds per round and fails if N = 8 is more than 1.6 times N = 2.
 * The bound is loose on purpose: timer jitter on a loaded machine is real,
 * a protocol that serialised the players would be about 4 times slower.
 *
 * Run:  npm run build && node dist/net/coop_scale_test.js
 */
import { DungeonSession, PlayerSetup } from "../game/session.js";
import { settleLogHash } from "../game/settle.js";
import { CoopMessage, CoopRunner, CoopTransport } from "./coop.js";

const RELAY_DELAY_MS = 15;
const POLL_MS = 25;
const ROUNDS = 12;

function sleep(ms: number): Promise<void> { return new Promise(r => setTimeout(r, ms)); }

/** A shared log with per-transport cursors and a fixed delay each way. */
class FixedRelay {
  log: CoopMessage[] = [];
  transport(name: string): CoopTransport {
    let cursor = 0;
    const relay = this;
    return {
      async send(msg) {
        await sleep(RELAY_DELAY_MS);
        relay.log.push({ from: name, n: msg.n, action: msg.action });
      },
      async poll() {
        await sleep(RELAY_DELAY_MS);
        const out = relay.log.slice(cursor);
        cursor = relay.log.length;
        return out;
      },
    };
  }
}

function party(n: number): { names: string[]; setups: PlayerSetup[] } {
  const stats = { level: 3, strength: 12, dexterity: 11, constitution: 14,
                  intelligence: 10, equipAttack: 5, equipDefense: 2 };
  const names: string[] = [];
  const setups: PlayerSetup[] = [];
  for (let i = 0; i < n; i++) {
    const name = "p" + i;
    names.push(name);
    setups.push({ name, stats: { ...stats }, hp: 500, maxHp: 500, potions: [],
                  inventory: [], entryDir: "" });
  }
  return { names, setups };
}

/** Milliseconds per round for a party of n, with every press instant. */
async function msPerRound(n: number): Promise<number> {
  const { names, setups } = party(n);
  const relay = new FixedRelay();
  const sessions = names.map(() => DungeonSession.createMulti("coop-scale", 1, setups));
  const runners = names.map((_, i) => new CoopRunner({
    session: sessions[i], me: i, names, transport: relay.transport(names[i]),
    // No auto-waits: every entry is a real press, so the round time is the
    // protocol's alone.
    graceMs: 1000000, pollMs: POLL_MS, onChange: () => {},
  }));
  runners.forEach(r => r.start());

  const target = ROUNDS * n;
  const start = Date.now();
  while (sessions.some(s => s.mergedLog.length < target && !s.gameOver)
         && Date.now() - start < 30000) {
    for (let i = 0; i < n; i++)
      if (!runners[i].hasPendingOwn) runners[i].submitLocal({ type: "wait" });
    await sleep(2);
  }
  const elapsed = Date.now() - start;
  runners.forEach(r => r.stop());

  const hashes = sessions.map(s => settleLogHash(1, s.mergedLog.slice(0, target)));
  if (sessions.some(s => s.mergedLog.length < target) || hashes.some(h => h !== hashes[0]))
    throw new Error(`[coop-scale] N=${n}: the clients did not reach ${ROUNDS} agreed rounds`);
  return elapsed / ROUNDS;
}

async function main(): Promise<void> {
  const results: Array<[number, number]> = [];
  for (const n of [2, 4, 8]) {
    const ms = await msPerRound(n);
    results.push([n, ms]);
    console.log(`[coop-scale] N=${n}: ${ms.toFixed(0)} ms per round`);
  }
  const base = results[0][1];
  const worst = results[results.length - 1][1];
  const ok = worst <= base * 1.6;
  console.log(`[coop-scale] ${ok ? "✓ OK — round latency is flat in N"
                                 : "✗ FAIL — round latency grows with the party"}`);
  if (!ok) throw new Error("co-op round latency is not flat in N");
}

main().catch(e => { console.error(e); throw e; });
