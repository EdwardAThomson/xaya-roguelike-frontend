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
 * Five passes: an ordinary player in a hostile world; the same player
 * sitting in a hostile host's open visit; a player whose own name is the
 * payload; a live co-op run with a hostile partner whose relay refuses this
 * client with a markup message; and a whole duel, fought and lost to a
 * hostile opponent (the real CoopRunner in this process, over a relay this
 * script serves), for the run panel, the checkpoint lines, the combat log
 * and the outcome line.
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
  dir: evil("DIR"), self: evil("SELF"), relay: evil("RELAY"),
};

/** The world the fake GSP reports, for a player called `me`. */
function world(me, { inVisit, run, partner, refuseRelay }) {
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
    // A live run feeds the inventory to the engine, so it gets a plain one.
    inventory: run ? [
      { rowid: 1, item_id: "short_sword", quantity: 1, slot: "weapon" },
      { rowid: 2, item_id: "health_potion", quantity: 1, slot: "bag" },
    ] : [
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
  // A run in progress: visit 9, active, this player and a hostile partner.
  // The partner is strong and this player frail, so a duel ends quickly.
  const runVisit = run && {
    id: 9, segment: east, initiator: partner, status: "active", depth: 1,
    max_players: run === "duel" ? 2 : 4, created_height: 990, players: 2,
    mode: run, stake: 0, pot: 0,
  };
  const others = {};
  if (run) {
    player.active_visit = { visit_id: 9, segment: east, entry_direction: "", run_salt: "salt" };
    const strong = { ...stats, strength: 60 };
    others[partner] = {
      ...player, name: partner, stats: strong, hp: 200, max_hp: 200, active_visit: player.active_visit,
      effective_stats: { attack_power: 60, defense: 30, equip_attack: 20, equip_defense: 20, ...strong },
    };
  }
  const runInfo = () => ({
    ...runVisit, seed: "abc", participants: [partner, me],
    joined_at: { [partner]: 0, [me]: 0 }, entry_directions: { [partner]: "", [me]: "" },
    // A checkpoint from long ago, so the "gone quiet" line is drawn too.
    confirms: { [partner]: { h: "00", n: 0, height: 900 } },
    started_height: 990, run_salt: "salt",
  });
  const visitInfo = v => v.id === 9 ? runInfo() : ({
    ...v, seed: "seed", participants: v.id === 5 ? parts : [E.host],
    joined_at: Object.fromEntries(parts.map(p => [p, 0])),
    entry_directions: Object.fromEntries(parts.map(p => [p, p === me ? "west" : E.dir])),
    confirms: { [E.host]: { h: "00", n: 3, height: 995 } },
    results: [{ name: E.host, survived: true, xp_gained: 1, gold_gained: 1, kills: 0,
                loot: [{ item_id: E.item, quantity: 1 }] }],
  });
  const segInfo = {
    x: 1, y: 0, discoverer: E.finder, seed: "abc", depth: 1, max_players: 4,
    created_height: 950, confirmed: true, constraint_dir: run ? "" : "west",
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
  const visits = run ? [runVisit] : [coopVisit, duelVisit, oddVisit];
  state.visits = visits;
  return { state, player, others, segInfo, visits, visitInfo, refuseRelay,
           relay: [], runInfo: run ? runInfo : null };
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
      return { data: params[0] === w.player.name ? w.player : w.others[params[0]] ?? null };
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

const sleep = ms => new Promise(r => setTimeout(r, ms));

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
    // The move proxy and its relay.  Moves are accepted and go nowhere; the
    // relay is a real one (a list per world), so a run can be played.
    const q = JSON.parse(await readBody(req) || "{}");
    const w = current;
    let out = { ok: true };
    if (q.action === "relay_send") {
      if (w.refuseRelay && q.name === w.player.name) {
        res.writeHead(403, { "content-type": "text/plain" });
        res.end(w.refuseRelay);
        return;
      }
      w.relay.push({ from: q.name, ...q.msg });
      out = { ok: true, index: w.relay.length - 1 };
    } else if (q.action === "relay_recv") {
      const since = Number(q.since) || 0;
      for (let i = 0; i < 20 && w.relay.length <= since && current === w; i++) await sleep(50);
      out = { messages: w.relay.slice(since), next: w.relay.length };
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify(out));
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

/**
 * The hostile partner's side of a duel: the real CoopRunner in this
 * process, over the fake relay, walking at the page's player and hitting
 * them.  The page's player never chooses, so their client waits each round
 * out and loses, which is the quickest way to the outcome line.
 */
async function startDuelBot(w, bot) {
  if (!globalThis.localStorage) {
    const m = new Map();
    globalThis.localStorage = {
      getItem: k => m.get(k) ?? null, setItem: (k, v) => { m.set(k, String(v)); },
      removeItem: k => { m.delete(k); }, key: i => [...m.keys()][i] ?? null,
      get length() { return m.size; }, clear: () => m.clear(),
    };
  }
  const dist = p => import(join(ROOT, "dist", p));
  const { DungeonSession } = await dist("game/session.js");
  const { CoopRunner, ProxyRelayTransport } = await dist("net/coop.js");
  const v = w.runInfo();
  const enc = new TextEncoder();
  const names = [...v.participants].sort((a, b) =>
    Buffer.compare(Buffer.from(enc.encode(a)), Buffer.from(enc.encode(b))));
  const setup = p => ({
    name: p.name,
    stats: { level: p.level, strength: p.effective_stats.strength,
             dexterity: p.effective_stats.dexterity, constitution: p.effective_stats.constitution,
             intelligence: p.effective_stats.intelligence,
             equipAttack: p.effective_stats.equip_attack, equipDefense: p.effective_stats.equip_defense },
    hp: p.hp, maxHp: p.max_hp,
    potions: p.inventory.filter(i => i.slot === "bag" && /health_potion/.test(i.item_id))
      .map(i => ({ itemId: i.item_id, quantity: i.quantity })),
    inventory: p.inventory.map(i => ({ rowid: i.rowid, itemId: i.item_id, slot: i.slot }))
      .sort((x, y) => x.rowid - y.rowid),
    entryDir: "", joinAt: 0,
  });
  const setups = names.map(n => setup(n === w.player.name ? w.player : w.others[n]));
  const session = DungeonSession.createDuel(w.segInfo.seed, w.segInfo.depth, setups, v.id, [],
                                            false, v.run_salt);
  const meIdx = names.indexOf(bot);
  const runner = new CoopRunner({
    session, me: meIdx, names,
    transport: new ProxyRelayTransport(base + "/proxy", v.id, bot),
    onChange: () => {}, onNote: () => {},
  });
  runner.start();
  (async () => {
    while (!session.gameOver && current === w) {
      if (runner.myChoicePending && !runner.inputFull) {
        const m = session.players[meIdx], f = session.players[1 - meIdx];
        const dx = f.x - m.x, dy = f.y - m.y;
        runner.submitLocal(dx === 0 && dy === 0 ? { type: "wait" }
          : Math.abs(dx) >= Math.abs(dy) ? { type: "move", dx: Math.sign(dx), dy: 0 }
          : { type: "move", dx: 0, dy: Math.sign(dy) });
      }
      await sleep(100);
    }
    runner.stop();
  })();
  return session;
}

let failed = false;
const fail = m => { failed = true; console.log("  ✗ " + m); };
const ok = m => console.log("  ✓ " + m);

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
  // Escaped twice shows the player "&lt;" where the name has "<".
  if (/&(lt|gt|quot|amp|#39);/.test(document.body.innerText)) made.push("text escaped twice");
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

  if (opts.run) {
    const rog = () => page.evaluate(() => {
      const s = globalThis.__rog.state();
      return { coop: !!s.coop, over: !!s.session?.gameOver, hp: s.session?.hp ?? null,
               turns: s.coop?.turns ?? null, err: s.coop?.transportError ?? null };
    });
    let r = await rog();
    for (let i = 0; i < 100 && !r.coop; i++) { await sleep(200); r = await rog(); }
    if (!r.coop) { fail("the run never started in the page"); await context.close(); return; }
    ok("the page started the run");
    if (opts.run === "duel") {
      const botSession = await startDuelBot(current, opts.partner);
      const t1 = Date.now();
      while (Date.now() - t1 < 240000 && !(r = await rog()).over) {
        await take("during the duel");
        await sleep(1500);
      }
      if (!r.over) fail(`the duel did not finish (page hp ${r.hp}, ${r.turns} turns, ` +
                        `bot sees ${botSession.mergedLog.length} log entries)`);
      else ok(`the duel was fought to the end (${r.turns} turns; winner: participant ` +
              `${botSession.duelWinner})`);
      await sleep(2500);
      await take("after the duel");
      await dialogs("after the duel");
    } else {
      // Act, so the client has something to send and the relay can refuse it.
      await page.$eval("#game-canvas", el => el.click()).catch(() => {});
      for (const k of ["ArrowRight", "ArrowLeft", "ArrowUp", "ArrowDown", "."]) {
        await page.keyboard.press(k);
        await sleep(400);
      }
      for (let i = 0; i < 40 && !(r = await rog()).err; i++) await sleep(250);
      if (opts.refuseRelay && !r.err) fail("the relay's refusal never reached the page");
      await take("during the run");
      await dialogs("during the run");
    }
    if (process.env.ROG_SHOTS)
      await page.screenshot({ path: `${process.env.ROG_SHOTS}/hostile-run-${opts.run}.png` });
  }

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
    const duel = !opts.run && await page.$('#game-modal [data-action="coop-join"][data-duel="1"]');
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
  if (box && !opts.inVisit && !opts.run) {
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
  if (bad.size) fail(`payloads were drawn wrongly:\n      ${[...bad].map(([m, w]) => `${m} (first at: ${w})`).join("\n      ")}`);
  else ok("no payload became an element or an attribute, and none was escaped twice");
  const missing = (opts.must ?? []).filter(t => !seen.has(t));
  if (missing.length) fail(`never drawn: ${missing.join(", ")}`);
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
  await pass("a co-op run with a hostile partner, on a relay that refuses with markup", "AAlice",
             { run: "coop", partner: E.roamer, refuseRelay: E.relay, expect: 2,
               must: ["ROAMER", "RELAY"] });
  await pass("a duel lost to a hostile opponent", "alice",
             { run: "duel", partner: E.host, expect: 1, must: ["HOST"] });
} catch (e) {
  fail(`the run threw: ${e?.stack ?? e}`);
} finally {
  await browser.close();
  server.close();
}

console.log(failed ? "\n[hostile] ✗ FAILED" : "\n[hostile] ✓ OK");
process.exit(failed ? 1 : 0);
