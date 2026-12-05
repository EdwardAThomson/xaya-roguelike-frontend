/**
 * Treasure chests end to end (backend docs/SPEC_chests.md).
 *
 * Drives the real frontend in headless Chromium against a running devnet:
 * registers, gate-walks into a fresh neighbour of the hub, checks the run shows this
 * player's chests (from the anchor the GSP fixed), walks onto every one of
 * them and out through a gate, then checks the GSP banked exactly the
 * chests the client showed as opened, and that their items are in the bag.
 *
 * Prerequisites, as for run.mjs:
 *   1. python3 devnet/frontend_devnet.py   (backend repo)
 *   2. python3 serve.py                    (this repo, after npm run build)
 *
 * Run:  node tests/e2e/chests.mjs
 * Env:  ROG_URL (default http://localhost:8000), ROG_GSP (default
 *       http://localhost:18332), ROG_SHOTS=<dir> to save screenshots of a
 *       closed and an opened chest, ROG_HEADED=1 to watch.
 */
import { chromium } from "playwright";
import { ctx, runOutViaGate, sleep, summary } from "./helpers.mjs";
import { isHub } from "./agentcore.mjs";

const BASE = process.env.ROG_URL || "http://localhost:8000";
const GSP = process.env.ROG_GSP || "http://localhost:18332";
const SHOTS = process.env.ROG_SHOTS || "";
const NAME = "chest" + Date.now().toString(36).slice(-6);

async function gsp(method, params) {
  const r = await fetch(GSP, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const j = await r.json();
  const res = j.result;
  return res && typeof res === "object" && "data" in res ? res.data : res;
}

const browser = await chromium.launch({ headless: !process.env.ROG_HEADED });
const page = await browser.newPage({ viewport: { width: 1280, height: 820 } });
page.on("pageerror", (e) => console.log("[page error]", e.message));
const c = ctx(page);

const fail = [];
function check(desc, cond, extra) {
  console.log(`${cond ? "PASS" : "FAIL"}: ${desc}`, extra !== undefined ? JSON.stringify(extra) : "");
  if (!cond) fail.push(desc);
}

try {
  await page.goto(`${BASE}/?e2e=1`);
  await page.waitForFunction(() => !!globalThis.__rog, null, { timeout: 15000 });
  console.log(`player name: ${NAME}`);

  const full = await gsp("getcurrentstate", []);
  const feats = (full?.gamestate ?? full)?.features;
  check("getcurrentstate reports chests on", feats?.chests === true, feats);

  await c.call("connect", NAME);
  let s = await c.waitState((s) => s.status === "connected", "connected");
  if (!s.player) {
    await c.call("register");
    s = await c.waitState((s) => !!s.player, "registered");
  }
  check("registered at the hub", isHub(s.player?.segment), summary(s));

  // Gate-walk from the hub into a neighbour nobody has discovered yet, so
  // the run is a fresh frontier segment of our own (a devnet that earlier
  // runs used keeps the cells they claimed).
  const DIRS = { north: [0, 1], east: [1, 0], south: [0, -1], west: [-1, 0] };
  const taken = new Set(s.segments.map((g) => `${g.x},${g.y}`));
  const dir = Object.keys(DIRS).find((d) => !taken.has(DIRS[d].join(",")));
  if (!dir) throw new Error("every neighbour of the hub is taken: restart the devnet");
  console.log(`gate-walking ${dir}`);
  await c.call("gateWalk", dir);
  await sleep(800);
  await c.acceptRootModal();
  s = await c.waitState((s) => s.player?.in_channel && s.session && s.channelSession,
                        `in a run on (${DIRS[dir].join(", ")})`, 40000);
  const anchor = s.player.active_visit?.chest_anchor ?? "";
  check("the run carries a chest anchor", anchor.length === 64, anchor);

  const mine = s.session.chests.filter((ch) => ch.owner === s.session.me);
  check("the client shows 1 to 3 chests of mine", mine.length >= 1 && mine.length <= 3, mine);
  check("none is open at the start", mine.every((ch) => !ch.opened));

  // Screenshots: walk towards the first chest and photograph it closed
  // once it is in view, then opened once stood on.
  const first = mine[0];
  let shotClosed = false;
  const shoot = async (name) => {
    if (!SHOTS) return;
    await page.screenshot({ path: `${SHOTS}/${name}.png` });
    console.log(`screenshot ${SHOTS}/${name}.png`);
  };
  const watcher = (async () => {
    for (let t = 0; t < 2000 && SHOTS; t++) {
      const x = await c.state().catch(() => null);
      const ss = x?.session;
      if (!ss || !x.player?.in_channel) break;
      const ch = ss.chests.find((k) => k.owner === ss.me && k.index === first.index);
      if (!ch) break;
      const d = Math.max(Math.abs(ch.x - ss.playerX), Math.abs(ch.y - ss.playerY));
      if (!shotClosed && !ch.opened && d <= 3) { shotClosed = true; await shoot("chest-closed"); }
      if (ch.opened) { await sleep(250); await shoot("chest-opened"); break; }
      await sleep(60);
    }
  })();

  const visitId = s.player.active_visit.visit_id;
  const bagBefore = {};
  for (const it of s.player.inventory)
    bagBefore[it.item_id] = (bagBefore[it.item_id] ?? 0) + it.quantity;

  // Walk onto every chest, then back out through the entry gate (every
  // other gate of a fresh frontier segment opens onto unexplored cells,
  // which would be a new discovery under its cooldown). The chests are at
  // least 15 steps in, so this is a genuine traversal all the same.
  let opened = [];
  const tracker = (async () => {
    for (;;) {
      const x = await c.state().catch(() => null);
      if (!x?.player?.in_channel || !x.session) break;
      const now = x.session.chests.filter((k) => k.owner === x.session.me && k.opened);
      if (now.length > opened.length) opened = now;
      await sleep(100);
    }
  })();
  s = await runOutViaGate(c, { waypoints: mine.map((ch) => ({ x: ch.x, y: ch.y })),
                               maxSteps: 1500 });
  await Promise.all([tracker, watcher]);
  check("walked out of the run", !s.player?.in_channel, summary(s));
  check("the client showed every chest opened", opened.length === mine.length,
        { opened: opened.length, chests: mine.length });

  // The GSP banked exactly those.
  let vinfo = null;
  for (let t = 0; t < 30; t++) {
    vinfo = await gsp("getvisitinfo", [visitId]);
    if (vinfo?.status === "completed") break;
    await sleep(1000);
  }
  check("the visit settled", vinfo?.status === "completed", vinfo?.status);
  const banked = (vinfo?.chests ?? {})[NAME] ?? [];
  const key = (ch) => `${ch.x},${ch.y},${ch.item}`;
  check("the GSP banked the chests the client opened",
        banked.map(key).sort().join(";") === opened.map(key).sort().join(";"),
        { banked, opened });

  s = await c.waitState((x) => {
    const bag = {};
    for (const it of x.player?.inventory ?? []) bag[it.item_id] = (bag[it.item_id] ?? 0) + it.quantity;
    return banked.every((ch) => (bag[ch.item] ?? 0) > (bagBefore[ch.item] ?? 0));
  }, "chest items in the bag", 20000).catch(() => null);
  check("every banked chest item is in the bag", s !== null);
} catch (e) {
  console.log("ERROR:", e.message);
  fail.push(e.message);
} finally {
  await browser.close();
}

console.log(fail.length ? `\n${fail.length} FAILED` : "\nALL PASSED");
process.exit(fail.length ? 1 : 0);
