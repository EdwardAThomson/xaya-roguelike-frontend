/**
 * Hostile names in a real browser (no devnet needed).
 *
 * A registered name may hold any character from U+0020 up, markup
 * included, and the page builds most of its panels with innerHTML.  This
 * serves the built app from a fake GSP whose every string a stranger
 * controls (player names, a segment's discoverer, a visit's initiator and
 * participants, item ids, slots, statuses, modes) is a markup payload, then
 * opens the panels that draw them and checks that:
 *
 *   1. no script ran (the payloads set window.__pwned by three routes:
 *      an element's onerror, and a handler smuggled out of a double-quoted
 *      and a single-quoted attribute);
 *   2. no payload became an element or an attribute anywhere in the page;
 *   3. the payloads were in fact drawn, as text, so the check is not
 *      passing because nothing was rendered.
 *
 * Three passes: an ordinary player in a hostile world, the same player
 * sitting in a hostile host's open visit, and a player whose own name is
 * the payload.
 *
 * Run:  npm run build && npm run e2e:hostile
 * Env:  ROG_HEADLESS=0 to watch; ROG_CHROMIUM=<path> for another browser;
 *       ROG_ROOT=<dir> to check another build (an unescaped one must FAIL).
 */
import { chromium } from "playwright";
import { createServer } from "node:http";
import { readFile } from "node:fs/promises";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = process.env.ROG_ROOT
  || join(fileURLToPath(new URL(".", import.meta.url)), "..", "..");
const TYPES = { ".js": "text/javascript", ".mjs": "text/javascript", ".html": "text/html",
                ".css": "text/css", ".json": "application/json", ".map": "application/json",
                ".wasm": "application/wasm", ".svg": "image/svg+xml", ".png": "image/png" };

/** A payload carrying `tag`, so a report can say which field was drawn. */
const evil = tag =>
  `${tag}" onmouseover="window.__pwned=2" a="' onfocus='window.__pwned=3' b='` +
  `<img src=x onerror="window.__pwned=1"><b id=xss-${tag}>`;

const E = {
  host: evil("HOST"), roamer: evil("ROAMER"), finder: evil("FINDER"),
  item: evil("ITEM"), slot: evil("SLOT"), spell: evil("SPELL"),
  staked: evil("STAKED"), status: evil("STATUS"), mode: evil("MODE"),
  dir: evil("DIR"), self: evil("SELF"),
};

/** The world the fake GSP reports, for a player called `me`. */
function world(me, { inVisit }) {
  const stats = { strength: 5, dexterity: 5, constitution: 5, intelligence: 5 };
  const lite = (name, segment) => ({
    name, level: 3, gold: 50, kills: 1, deaths: 0, visits_completed: 2,
    hp: 20, max_hp: 20, segment, in_channel: false,
  });
  const east = { x: 1, y: 0 };
  const coopVisit = {
    id: 5, segment: east, initiator: E.host, status: "open", depth: 1,
    max_players: 4, created_height: 990, players: inVisit ? 2 : 1, mode: "coop",
  };
  const duelVisit = {
    id: 6, segment: east, initiator: E.host, status: "open", depth: 1,
    max_players: 2, created_height: 991, players: 1, mode: "duel", fog: true,
    stake: 10, min_stake: 5, pot: 10,
    staked_items: [{ item_id: E.staked, quantity: 1, worth: 7 }],
  };
  const oddVisit = { ...coopVisit, id: 7, status: E.status, mode: E.mode };
  const player = {
    ...lite(me, { x: 0, y: 0 }), xp: 10, stats, skill_points: 0, stat_points: 1,
    combat_record: { kills: 1, deaths: 0, visits_completed: 2 },
    registered_height: 900, last_discover_height: 0,
    effective_stats: { attack_power: 6, defense: 3, equip_attack: 1, equip_defense: 1, ...stats },
    inventory: [
      { rowid: 1, item_id: E.item, quantity: 2, slot: "bag" },
      { rowid: 2, item_id: "short_sword", quantity: 1, slot: E.slot },
      { rowid: 3, item_id: E.item + "2", quantity: 1, slot: "weapon", item_data: E.item },
    ],
    known_spells: [E.spell],
    active_visit: inVisit
      ? { visit_id: 5, segment: east, entry_direction: "west", run_salt: "" }
      : null,
  };
  const parts = inVisit ? [E.host, me, E.roamer] : [E.host];
  const visitInfo = v => ({
    ...v, seed: "seed", participants: v.id === 5 ? parts : [E.host],
    joined_at: Object.fromEntries(parts.map(p => [p, 0])),
    entry_directions: Object.fromEntries(parts.map(p => [p, p === me ? "west" : E.dir])),
    confirms: { [E.host]: { h: "00", n: 3, height: 995 } },
    results: [{ name: E.host, survived: true, xp_gained: 1, gold_gained: 1, kills: 0,
                loot: [{ item_id: E.item, quantity: 1 }] }],
  });
  const segInfo = {
    x: 1, y: 0, discoverer: E.finder, seed: "abc", depth: 1, max_players: 4,
    created_height: 950, confirmed: true, constraint_dir: "west",
    gates: { west: { x: 1, y: 20 }, east: { x: 78, y: 20 } },
    links: { west: { to: { x: 0, y: 0 }, to_direction: "east" } },
    visits: [{ id: 5, initiator: E.host, status: "open", created_height: 990 },
             { id: 7, initiator: E.host, status: E.status, created_height: 990 }],
  };
  const state = {
    version: null,   // filled in from the build's own constants
    players: [lite(me, { x: 0, y: 0 }), lite(E.host, east), lite(E.roamer, { x: 0, y: 0 })],
    segments: [{ x: 1, y: 0, discoverer: E.finder, depth: 1, max_players: 4,
                 created_height: 950, visit_count: 3, confirmed: true }],
    visits: [coopVisit, duelVisit, oddVisit],
  };
  return { state, player, segInfo, visits: [coopVisit, duelVisit, oddVisit], visitInfo };
}

let current = null;   // the world being served

// The build's own versions, so the page does not stop at "out of date".
const mainJs = await readFile(join(ROOT, "dist", "main.js"), "utf8");
const constant = name => Number(new RegExp(`${name} = (\\d+)`).exec(mainJs)?.[1] ?? 0);
const version = { rules: constant("CLIENT_RULES_VERSION"),
                  banking: constant("CLIENT_BANKING_VERSION") };

function rpc(method, params) {
  const w = current;
  switch (method) {
    case "getcurrentstate":
      return { gamestate: { ...w.state, version }, height: 1000, blockhash: "bb", state: "up-to-date" };
    case "getplayerinfo":
      return { data: params[0] === w.player.name ? w.player : null };
    case "listsegments": return { data: w.state.segments };
    case "getsegmentinfo":
      return { data: params[0] === 1 && params[1] === 0 ? w.segInfo : null };
    case "getvisitinfo": {
      const v = w.visits.find(x => x.id === params[0]);
      return { data: v ? w.visitInfo(v) : null };
    }
    case "listvisits": return { data: w.visits.filter(v => v.status === params[0]) };
    case "waitforchange": return { data: "bb" };
  }
  return { data: null };
}

const readBody = req => new Promise(r => {
  let s = ""; req.on("data", c => { s += c; }); req.on("end", () => r(s));
});

const server = createServer(async (req, res) => {
  const path = normalize(decodeURIComponent(new URL(req.url, "http://x").pathname));
  if (path === "/gsp") {
    const q = JSON.parse(await readBody(req) || "{}");
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ jsonrpc: "2.0", id: q.id, result: rpc(q.method, q.params ?? []) }));
    return;
  }
  if (path.startsWith("/proxy")) {
    await readBody(req);
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ ok: true, messages: [] }));
    return;
  }
  try {
    const body = await readFile(join(ROOT, path === "/" ? "index.html" : path));
    res.writeHead(200, { "content-type": TYPES[extname(path)] ?? "text/html" });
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

let failed = false;
const fail = m => { failed = true; console.log("  ✗ " + m); };
const ok = m => console.log("  ✓ " + m);
const sleep = ms => new Promise(r => setTimeout(r, ms));

/** What a payload did to the page: script effects, elements, attributes. */
const probe = page => page.evaluate(() => {
  const made = [];
  for (const el of document.querySelectorAll("*")) {
    if (el.id.startsWith("xss-")) made.push(`element #${el.id}`);
    if (el.tagName === "IMG" && el.getAttribute("src") === "x") made.push("element <img src=x>");
    for (const a of el.attributes) {
      if (a.name === "onmouseover" || a.name === "onfocus" || a.name === "onerror" ||
          a.name === "a" || a.name === "b")
        made.push(`attribute ${a.name} on <${el.tagName.toLowerCase()}>`);
    }
  }
  const text = document.body.innerText + " " +
    [...document.querySelectorAll("input,button,[title]")]
      .map(e => `${e.value ?? ""} ${e.getAttribute("title") ?? ""}`).join(" ");
  const seen = [...new Set([...text.matchAll(/id=xss-([A-Z]+)/g)].map(m => m[1]))];
  return { pwned: globalThis.__pwned ?? null, made: [...new Set(made)], seen };
});

async function pass(label, me, opts) {
  console.log(`\n[hostile] ${label}`);
  current = world(me, opts);
  const context = await browser.newContext();
  const page = await context.newPage();
  const errors = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(`${base}/?e2e=1&gsp=${encodeURIComponent(base + "/gsp")}` +
                  `&proxy=${encodeURIComponent(base + "/proxy")}`);
  const play = await page.$("#landing-play-btn");
  if (play) await play.click();
  await page.fill("#player-name", me);
  await page.click("#connect-btn");
  const t0 = Date.now();
  while (Date.now() - t0 < 15000) {
    const s = await page.evaluate(() => globalThis.__rog?.state());
    if (s?.status === "connected" && s.player) break;
    await sleep(200);
  }
  const st = await page.evaluate(() => globalThis.__rog?.state());
  if (st?.status !== "connected" || !st.player) {
    fail(`did not connect as this player (status ${st?.status}, modal: ${st?.modal})`);
    await context.close();
    return;
  }
  await sleep(2500);   // a poll or two, so every panel has drawn

  const seen = new Set();
  const bad = new Map();   // what a payload became -> where first seen
  let pwned = null;
  const take = async where => {
    const r = await probe(page);
    r.seen.forEach(t => seen.add(t));
    r.made.forEach(m => { if (!bad.has(m)) bad.set(m, where); });
    if (r.pwned !== null && pwned === null) pwned = `${r.pwned} (${where})`;
  };
  // A dialog the page raised by itself is a surface too: read it, then
  // dismiss it so it does not cover what comes next.
  const dialogs = async where => {
    for (let i = 0; i < 4; i++) {
      const text = await page.$eval("#modal-root", e => e.innerText).catch(() => null);
      if (text === null) return;
      console.log(`  · dialog (${where}): ${text.replace(/\s+/g, " ").slice(0, 160)}`);
      await take(`dialog at ${where}`);
      const b = await page.$("#modal-root .modal-cancel, #modal-root .modal-dismiss, #modal-root .modal-confirm");
      if (!b) return;
      await b.evaluate(el => el.click());
      await sleep(300);
    }
  };
  await take("main page");
  await dialogs("main page");

  // Every tab of the game modal.
  await page.$eval("#game-canvas", el => el.click()).catch(() => {});
  await page.keyboard.press("i");
  await page.waitForSelector("#game-modal", { timeout: 5000 }).catch(() => {});
  const tabs = await page.$$eval("#game-modal [data-action='switch-tab'][data-tab]",
                                 els => [...new Set(els.map(e => e.dataset.tab))]);
  for (const tab of tabs) {
    const btn = await page.$(`#game-modal .modal-tab[data-tab="${tab}"]`);
    if (!btn) continue;
    await btn.evaluate(el => el.click());
    await sleep(400);
    await take(`modal tab ${tab}`);
    await dialogs(`modal tab ${tab}`);
    // Hover and focus what is there, so a smuggled handler would fire.
    for (const el of (await page.$$("#game-modal button, #game-modal [data-who]")).slice(0, 40)) {
      await el.hover({ timeout: 500 }).catch(() => {});
      await el.focus().catch(() => {});
    }
    await take(`modal tab ${tab}, after hover`);
  }
  // The duel offer opens the stake dialog, which lists what the host put
  // up.  It is read and cancelled; nothing is joined.
  const coopTab = await page.$('#game-modal .modal-tab[data-tab="coop"]');
  if (coopTab) {
    await coopTab.evaluate(el => el.click());
    await sleep(300);
    const duel = await page.$('#game-modal [data-action="coop-join"][data-duel="1"]');
    if (duel) {
      await duel.evaluate(el => el.click());
      await sleep(500);
      await dialogs("duel stake dialog");
    }
  }
  await page.keyboard.press("Escape");
  await sleep(300);
  await take("after closing the modal");

  // Select whatever is on the overworld map, for the "discovered by" row.
  const box = await (await page.$("#game-canvas"))?.boundingBox();
  if (box && !opts.inVisit) {
    await page.$eval("#mode-overworld", el => el.click()).catch(() => {});
    await sleep(500);
    for (let gx = 1; gx < 16; gx++) for (let gy = 1; gy < 10; gy++) {
      await page.mouse.click(box.x + box.width * gx / 16, box.y + box.height * gy / 10);
      const r = await probe(page);
      if (r.seen.includes("FINDER") || r.made.length || r.pwned !== null) { gx = gy = 99; }
    }
    await sleep(300);
    if (process.env.ROG_SHOTS) await page.screenshot({ path: `${process.env.ROG_SHOTS}/hostile-${label.length}.png` });
    await take("overworld selection");
    await dialogs("overworld selection");
  }
  for (const el of (await page.$$("#sidebar button, #sidebar [data-who], #sidebar div")).slice(0, 80)) {
    await el.hover({ timeout: 300 }).catch(() => {});
  }
  await take("sidebar, after hover");

  if (pwned !== null) fail(`a payload ran script: window.__pwned = ${pwned}`);
  else ok("no payload ran script");
  if (bad.size) fail(`payloads became markup:\n      ${[...bad].map(([m, w]) => `${m} (first at: ${w})`).join("\n      ")}`);
  else ok("no payload became an element or an attribute");
  if (seen.size >= opts.expect) ok(`drawn as text: ${[...seen].sort().join(", ")} (tabs: ${tabs.join(", ")})`);
  else fail(`only ${seen.size} payload(s) were drawn at all (${[...seen].join(", ")}); ` +
            `the check proves little`);
  if (errors.length) console.log(`  · page errors: ${errors.slice(0, 3).join(" | ")}`);
  await context.close();
}

try {
  await pass("an ordinary player in a hostile world", "alice", { inVisit: false, expect: 3 });
  await pass("the same player in a hostile host's open visit", "alice", { inVisit: true, expect: 3 });
  await pass("a player whose own name is the payload", E.self, { inVisit: false, expect: 3 });
} catch (e) {
  fail(`the run threw: ${e?.stack ?? e}`);
} finally {
  await browser.close();
  server.close();
}

console.log(failed ? "\n[hostile] ✗ FAILED" : "\n[hostile] ✓ OK");
process.exit(failed ? 1 : 0);
