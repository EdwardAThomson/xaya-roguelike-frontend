/**
 * The PSI web worker in a real browser (no devnet needed).
 *
 * `npm test` covers the fog duel runtime with PSI steps that finish late,
 * but it runs in node, where there is no Web Worker.  This loads the built
 * app's modules in headless Chromium and checks what only a browser can:
 *
 *   1. the worker starts from dist/ with no import map (tools/vendor.mjs
 *      made its package imports relative) and loads libsodium;
 *   2. it produces the same bytes as the main thread for a whole round
 *      (all three flights, both answers, the audit);
 *   3. the page stays responsive while it works: the longest gap between
 *      two timer ticks during four flights, inline and on the worker;
 *   4. two CoopRunners, both on the worker, fight the fixture fog duel to
 *      the end over an in-memory relay, agree on the log, and the log
 *      replays.  The hidden-round and opening times are reported.
 *
 * Run:  npm run build && npm run psi:worker
 * Env:  ROG_HEADLESS=0 to watch; ROG_CHROMIUM=<path> for a browser other
 *       than the one this Playwright version downloads.
 */
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html",
                ".json": "application/json", ".map": "application/json" };

const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (path === "/" || path === "/check.html") {
    res.writeHead(200, { "content-type": "text/html" });
    res.end("<!doctype html><meta charset=utf-8><title>psi worker check</title><body>");
    return;
  }
  try {
    const body = await readFile(join(ROOT, path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "application/octet-stream" });
    res.end(body);
  } catch {
    res.writeHead(404); res.end();
  }
});
await new Promise(r => server.listen(0, "127.0.0.1", r));
const base = `http://127.0.0.1:${server.address().port}`;

const browser = await chromium.launch({
  headless: process.env.ROG_HEADLESS !== "0",
  executablePath: process.env.ROG_CHROMIUM || undefined,
});
const page = await browser.newPage();
const logs = [];
page.on("console", m => logs.push(`${m.type()}: ${m.text()}`));
page.on("pageerror", e => logs.push(`pageerror: ${e.message}`));
await page.goto(`${base}/check.html`);

let failed = false;
const fail = m => { failed = true; console.log("  ✗ " + m); };
const ok = m => console.log("  ✓ " + m);

try {
  // 1-3: start, bytes, responsiveness.
  const r = await page.evaluate(async () => {
    const { startPsiEngine } = await import("/dist/psi/worker_client.js");
    const { inlinePsi } = await import("/dist/psi/engine.js");
    const { initPsi, backend } = await import("/dist/psi/backend.js");
    const fog = await import("/dist/psi/fog.js");
    const engine = await startPsiEngine();
    await initPsi();

    const sight = [];
    for (let x = 0; x < 17; x++) for (let y = 0; y < 10; y++) sight.push({ x, y });
    const walk = [];
    for (let k = 0; k < 8; k++) walk.push({ x: 4 + k, y: 5 });
    const input = (p, salt) => ({
      visitId: 7, round: 3, participant: p, seed: fog.psiSeed(7, 3, p, salt),
      sight: fog.sightElements(7, 3, walk.map(() => sight)),
      positions: fog.positionElements(7, 3, walk),
    });
    const a = input(0, "00112233445566778899aabbccddeeff");
    const b = input(1, "ffeeddccbbaa99887766554433221100");

    const round = async e => {
      const m1 = await e.message1(a);
      const m2 = await e.message2(b, m1);
      const m3 = await e.message3(a, m2);
      const t = { m1, m2, m3 };
      const f0 = await e.finalise(a, t), f1 = await e.finalise(b, t);
      const audit = await e.audit({ visitId: 7, round: 3, participant: 1,
                                    seed: b.seed, sight: b.sight, positions: b.positions }, t);
      return JSON.stringify({ m1, m2, m3, f0, f1, audit });
    };
    const viaWorker = await round(engine);
    const viaInline = await round(inlinePsi);

    // The longest gap between two ticks of a 0 ms timer while `work` runs.
    const maxGap = async work => {
      let last = performance.now(), worst = 0, done = false;
      const tick = () => {
        const now = performance.now();
        worst = Math.max(worst, now - last);
        last = now;
        if (!done) setTimeout(tick, 0);
      };
      setTimeout(tick, 0);
      const t0 = performance.now();
      await work();
      const total = performance.now() - t0;
      done = true;
      await new Promise(r => setTimeout(r, 20));
      return { worst: Math.round(worst), total: Math.round(total) };
    };
    const flights = e => async () => {
      for (let i = 0; i < 2; i++) { const m1 = await e.message1(a); await e.message2(b, m1); }
    };
    // Yield once per call even inline, so the timer has a chance between.
    const inlineYielding = {
      message1: async x => { await new Promise(r => setTimeout(r, 0)); return inlinePsi.message1(x); },
      message2: async (x, y) => { await new Promise(r => setTimeout(r, 0)); return inlinePsi.message2(x, y); },
    };
    return {
      kind: engine.kind, backendName: engine.backendName, mainBackend: backend().name,
      same: viaWorker === viaInline, audit: JSON.parse(viaWorker).audit,
      inline: await maxGap(flights(inlineYielding)),
      worker: await maxGap(flights(engine)),
    };
  });

  if (r.kind === "worker") ok(`worker started (backend ${r.backendName})`);
  else fail(`no worker: the engine is ${r.kind}`);
  if (r.backendName !== "libsodium") fail(`the worker runs ${r.backendName}, not libsodium`);
  if (r.same && r.audit.ok) ok("worker and main thread give the same bytes for a whole round");
  else fail(`worker and main thread differ (audit ${JSON.stringify(r.audit)})`);
  console.log(`    four flights inline: ${r.inline.total} ms, longest stall ${r.inline.worst} ms`);
  console.log(`    four flights worker: ${r.worker.total} ms, longest stall ${r.worker.worst} ms`);
  if (r.worker.worst < 50 && r.worker.worst * 3 < r.inline.worst)
    ok("the page keeps ticking while the worker computes");
  else fail("the page stalls while the worker computes");

  // 4: a whole fog duel, both runners on the worker.
  const d = await page.evaluate(async () => {
    const { startPsiEngine } = await import("/dist/psi/worker_client.js");
    const { DungeonSession } = await import("/dist/game/session.js");
    const { Tile, WIDTH, HEIGHT } = await import("/dist/game/dungeon.js");
    const { settleLogHash } = await import("/dist/game/settle.js");
    const { CoopRunner } = await import("/dist/net/coop.js");
    const psi = await startPsiEngine();
    const sleep = ms => new Promise(r => setTimeout(r, ms));
    const VISIT = 4242, SEED = "duel-parity-1", DEPTH = 3;
    const setups = () => {
      const s = { level: 3, strength: 13, dexterity: 11, constitution: 12,
                  intelligence: 10, equipAttack: 5, equipDefense: 2 };
      return ["alice", "bob"].map((name, i) => ({
        name, stats: { ...s }, hp: 60, maxHp: 60, entryDir: "south", potions: [],
        inventory: [{ rowid: 1 + 10 * i, itemId: "short_sword", slot: "weapon" }] }));
    };
    const log = [];
    const transport = name => {
      let cursor = 0;
      return {
        async send(m) { await sleep(1); log.push({ from: name, n: m.n, action: m.action }); },
        async poll() { await sleep(1); const out = log.slice(cursor); cursor = log.length; return out; },
      };
    };
    const stepToward = (s, from, to) => {
      if (from.x === to.x && from.y === to.y) return { type: "wait" };
      const seen = new Set([to.y * WIDTH + to.x]);
      const q = [[to.x, to.y]];
      for (let h = 0; h < q.length; h++) {
        const [x, y] = q[h];
        if (Math.max(Math.abs(x - from.x), Math.abs(y - from.y)) === 1)
          return { type: "move", dx: x - from.x, dy: y - from.y };
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
          const nx = x + dx, ny = y + dy;
          if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
          if (s.dungeon.getTile(nx, ny) === Tile.Wall || seen.has(ny * WIDTH + nx)) continue;
          seen.add(ny * WIDTH + nx); q.push([nx, ny]);
        }
      }
      return { type: "wait" };
    };
    // Both seats share this page's storage.  An open round's stored choice
    // is keyed without the participant (one seat per browser profile), so
    // keep only the hidden-round keys, which name it, as fog_test.ts does.
    localStorage.clear();
    const setItem = Storage.prototype.setItem;
    Storage.prototype.setItem = function (k, v) {
      if (String(k).includes(":fog:")) setItem.call(this, k, v);
    };
    const names = ["alice", "bob"];
    const sessions = names.map(() => DungeonSession.createDuel(SEED, DEPTH, setups(), VISIT, [], true));
    const timings = { round: [], opening: [] };
    const warnings = [];
    const runners = names.map((n, i) => new CoopRunner({
      session: sessions[i], me: i, names, transport: transport(n), psi, pollMs: 5,
      tickMs: 3600000, foeGraceMs: 3600000, fogTickMs: 3600000, fogFoeGraceMs: 3600000,
      onFogTiming: (what, ms, rounds) => timings[what].push(what === "round" ? ms : [ms, rounds]),
      onChange: () => {},
      onNote: (t, kind) => { if (kind === "warning") warnings.push(`${n}: ${t}`); },
    }));
    for (const r of runners) r.start();
    let hidden = 0, open = 0;
    const t0 = Date.now();
    while (Date.now() - t0 < 180000 && !sessions.every(s => s.gameOver)) {
      for (let i = 0; i < 2; i++) {
        const r = runners[i];
        if (r.fogProblem) return { error: `${names[i]} gave up: ${r.fogProblem}` };
        if (!r.myChoicePending) continue;
        const h = r.inHiddenStretch;
        // Two waits first, so the stretch is several rounds long.
        const a = h && hidden < 4 ? { type: "wait" }
          : stepToward(sessions[i], r.ownPosition, runners[1 - i].ownPosition);
        if (r.submitLocal(a)) { if (h) hidden++; else open++; }
      }
      await sleep(5);
    }
    await sleep(300);
    for (const r of runners) r.stop();
    const hashes = sessions.map(s => settleLogHash(VISIT, s.mergedLog));
    const replay = DungeonSession.replayDuel(SEED, DEPTH, setups(), VISIT, sessions[0].mergedLog, [], true);
    return {
      over: sessions.every(s => s.gameOver), hidden, open, warnings, timings,
      entries: sessions.map(s => s.mergedLog.length), same: hashes[0] === hashes[1],
      winners: sessions.map(s => s.duelWinner),
      replays: replay.mergedLog.length === sessions[0].mergedLog.length
        && replay.duelWinner === sessions[0].duelWinner,
      seconds: Math.round((Date.now() - t0) / 1000),
    };
  });

  if (d.error) fail(d.error);
  else {
    console.log(`    ${d.hidden} hidden and ${d.open} open choices, ${d.entries.join("/")} entries, `
                + `winner ${d.winners.join("/")}, ${d.seconds} s`);
    if (d.warnings.length) fail("warnings: " + d.warnings.join("; "));
    if (!d.over) fail("the duel did not finish");
    else if (d.hidden === 0 || d.open === 0) fail("the duel did not cover both kinds of round");
    else if (!d.same || d.winners[0] !== d.winners[1]) fail("the two clients diverged");
    else if (!d.replays) fail("the log does not replay to the live outcome");
    else ok("a fog duel on the worker converged and replays");
    const rounds = d.timings.round;
    if (rounds.length) {
      const avg = Math.round(rounds.reduce((x, y) => x + y, 0) / rounds.length);
      console.log(`    hidden round, choice to answer: avg ${avg} ms, max ${Math.max(...rounds)} ms `
                  + `over ${rounds.length} (both seats, in-memory relay)`);
    }
    for (const [ms, n] of d.timings.opening)
      console.log(`    opening of ${n} round(s): ${ms} ms from reveal to written`);
  }
} catch (e) {
  fail(String(e));
} finally {
  if (failed) for (const l of logs) console.log("    page " + l);
  await browser.close();
  server.close();
}
console.log(failed ? "PSI worker check FAILED" : "PSI worker check passed");
process.exit(failed ? 1 : 0);
