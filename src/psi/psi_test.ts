/**
 * Tests for the fog-duel PSI module (backend docs/SPEC_psi_fog_duels.md
 * sections 4, 6 and 10):
 *
 *   (i)   byte-for-byte reproduction of PSI_Cpp's vectors (tools/psi_vectors,
 *         pinned in psi_vectors.json): primitives, intermediates and all
 *         three flight bodies, both directions, matching and empty
 *         intersections, and the realistic size (1576 padded against 8);
 *   (ii)  full rounds through the three-message API, where both duellists
 *         must compute the same k*, which must equal the k* in the clear;
 *   (iii) the audit: an honest peer passes, each kind of liar is caught;
 *   (iv)  timing of one round at the realistic size, and flight sizes.
 *
 * (i) to (iii) run once per backend (backend.ts: @noble, then libsodium),
 * and (v) cross-checks the two backends on random inputs, byte for byte.
 *
 * The fixture's fog inputs (element, padding and psiSeed strings) were
 * built by an independent Python implementation of section 4a/4b
 * (gen_psi_vectors.py next to the fixture), so this also cross-checks
 * fog.ts's builders.
 *
 * Run:  npx tsc && node dist/psi/psi_test.js
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { bytesEqual, concatBytes, fromHex, toHex, utf8 } from "./bytes.js";
import { BackendName, GroupBackend, backend, initPsi, libsodiumBackend, nobleBackend,
         useBackend } from "./backend.js";
import { Dir, Scalar, aliceBlind, aliceFinalize, bobScalar, bobTags, bobTransform,
         hashPointToKey, hashToGroup, keyToMembershipTag, scalarMult, subseed, aliceScalars,
         deriveRandomValues, parseBody, serializeBody } from "./primitives.js";
import { Cell, DuellistInput, Message1, Message2, Message3, N_TRAVEL, PADDED_SIGHT_SIZE,
         PsiProtocolError, finalise, kStarInTheClear, message1, message2, message3,
         paddedSightSet, positionElements, preparedPositions, psiElement, psiPadding,
         psiSeed, sightElements } from "./fog.js";
import { auditPeer, firstMismatch } from "./audit.js";

// ---------------------------------------------------------------------------
// Fixture loading (no @types/node in this project, so node:fs is imported
// through a variable and typed by hand)

interface Body { length: number; sha256: string; body?: string; }
type ElementList = string[] | { count: number; listDigest: string };
interface VectorCase {
  dir: number; bobSeed: string; aliceSeed: string;
  bobElements: ElementList; aliceElements: ElementList;
  intermediate: {
    bobSubseedRole0: string; bobSubseedRole1: string;
    aliceSubseedRole0: string; aliceSubseedRole1: string;
    bobScalar: string; aliceChain: string[]; aliceBlindingScalars: string[];
    hashToGroup: { element: string; point: string }[];
    bobFirst?: { sharedPoint: string; h2Key: string; tag: string };
  };
  bobTagMessage: Body; aliceBlindedMessage: Body; bobTransformedMessage: Body;
  blindedIndependentOfTags: boolean;
  intersection: { index: number; element: string }[];
}
interface Fixture {
  scenario: {
    visitId: number; salts: string[];
    positions: Record<string, [number, number][][]>;
    realSightCounts: Record<string, number[]>;
    psiSeeds: Record<string, string[]>;
    elementExample: string; paddingExample: string;
  };
  cases: Record<string, VectorCase>;
}

async function loadFixture(): Promise<Fixture> {
  const fsName = "node:fs";
  const fs = await import(fsName) as { readFileSync(p: URL, enc: string): string };
  return JSON.parse(fs.readFileSync(new URL("../../src/psi/psi_vectors.json", import.meta.url),
                                    "utf8")) as Fixture;
}

// ---------------------------------------------------------------------------
// Helpers

let failures = 0;
function check(cond: boolean, label: string): void {
  if (!cond) { failures++; console.error(`FAIL ${label}`); }
}
function eq(got: string, want: string, label: string): void {
  if (got !== want) {
    failures++;
    console.error(`FAIL ${label}\n  got  ${JSON.stringify(got).slice(0, 200)}\n` +
                  `  want ${JSON.stringify(want).slice(0, 200)}`);
  }
}
function sha256Hex(s: string): string { return toHex(sha256(utf8(s))); }

function checkBody(got: string, want: Body, label: string): void {
  if (want.body !== undefined) {
    const off = firstMismatch(got, want.body);
    if (off >= 0) { failures++; console.error(`FAIL ${label}: first mismatch at byte ${off}`); }
  }
  check(utf8(got).length === want.length, `${label} length ${utf8(got).length} vs ${want.length}`);
  eq(sha256Hex(got), want.sha256, `${label} sha256`);
}

function listDigest(list: string[]): string {
  const parts: Uint8Array[] = [];
  for (const e of list) {
    const b = utf8(e);
    const len = new Uint8Array([b.length & 0xff, (b.length >>> 8) & 0xff,
                                (b.length >>> 16) & 0xff, (b.length >>> 24) & 0xff]);
    parts.push(len, b);
  }
  return toHex(sha256(concatBytes(...parts)));
}

/** The fixture's synthetic open-field sight: radius 3 + (k % 6). */
function scenarioSight(positions: Cell[]): Cell[][] {
  return positions.map((p, i) => {
    const k = i + 1, r = 3 + (k % 6), out: Cell[] = [];
    for (let x = 0; x < 80; x++)
      for (let y = 0; y < 40; y++)
        if ((x - p.x) * (x - p.x) + (y - p.y) * (y - p.y) <= r * r) out.push({ x, y });
    return out;
  });
}

function scenarioInput(fx: Fixture, round: number, p: 0 | 1, salt?: string): DuellistInput {
  const visitId = fx.scenario.visitId;
  const cells = fx.scenario.positions[String(round)][p].map(([x, y]) => ({ x, y }));
  return {
    visitId, round, participant: p,
    seed: psiSeed(visitId, round, p, salt ?? fx.scenario.salts[p]),
    sight: sightElements(visitId, round, scenarioSight(cells)),
    positions: positionElements(visitId, round, cells),
  };
}

function hex32(s: Scalar): string { return toHex(s); }

// ---------------------------------------------------------------------------
// (i) vectors

function vectorCase(name: string, c: VectorCase, fx: Fixture): void {
  const dir = c.dir as Dir;
  const bobSeed = fromHex(c.bobSeed), aliceSeed = fromHex(c.aliceSeed);

  // Element lists: given in full, or rebuilt from the scenario by fog.ts.
  let bob: string[], alice: string[];
  const m = /^round(\d+)_dir(\d)$/.exec(name);
  if (m) {
    const round = Number(m[1]), d = Number(m[2]) as 0 | 1;
    const bobP = (1 - d) as 0 | 1, aliceP = d;
    const bobIn = scenarioInput(fx, round, bobP), aliceIn = scenarioInput(fx, round, aliceP);
    check(bobIn.sight.length === fx.scenario.realSightCounts[String(round)][bobP],
          `${name} real sight count`);
    bob = paddedSightSet(fx.scenario.visitId, round, bobIn.sight);
    alice = preparedPositions(fx.scenario.visitId, round, aliceIn.positions);
    eq(toHex(bobIn.seed), c.bobSeed, `${name} psiSeed of Bob (participant ${bobP})`);
    eq(toHex(aliceIn.seed), c.aliceSeed, `${name} psiSeed of Alice (participant ${aliceP})`);
  } else {
    if (!Array.isArray(c.bobElements) || !Array.isArray(c.aliceElements))
      throw new Error(`${name}: small case must list its elements`);
    bob = c.bobElements; alice = c.aliceElements;
  }
  for (const [got, want, side] of [[bob, c.bobElements, "bob"], [alice, c.aliceElements, "alice"]] as
       [string[], ElementList, string][]) {
    if (Array.isArray(want)) eq(JSON.stringify(got), JSON.stringify(want), `${name} ${side} elements`);
    else {
      check(got.length === want.count, `${name} ${side} element count`);
      eq(listDigest(got), want.listDigest, `${name} ${side} element list digest`);
    }
  }
  check(bob.length === 0 || !m || bob.length === PADDED_SIGHT_SIZE, `${name} padded size`);

  // Intermediates.
  const im = c.intermediate;
  eq(toHex(subseed(bobSeed, 0, dir, 0)), im.bobSubseedRole0, `${name} subseed(bob,0)`);
  eq(toHex(subseed(bobSeed, 0, dir, 1)), im.bobSubseedRole1, `${name} subseed(bob,1)`);
  eq(toHex(subseed(aliceSeed, 0, dir, 0)), im.aliceSubseedRole0, `${name} subseed(alice,0)`);
  eq(toHex(subseed(aliceSeed, 0, dir, 1)), im.aliceSubseedRole1, `${name} subseed(alice,1)`);
  const chain = deriveRandomValues(3, subseed(aliceSeed, 0, dir, 1)).map(toHex);
  eq(JSON.stringify(chain), JSON.stringify(im.aliceChain), `${name} blinding chain`);
  const scalars = aliceScalars(aliceSeed, dir, Math.min(3, alice.length)).map(hex32);
  eq(JSON.stringify(scalars), JSON.stringify(im.aliceBlindingScalars), `${name} blinding scalars`);
  for (const h of im.hashToGroup)
    eq(toHex(hashToGroup(h.element)), h.point, `${name} hashToGroup`);

  // The exchange.  The large tag bodies (round cases) are produced and
  // checked through the three-message API in roundAgainstVectors, which
  // computes exactly the same bodies; computing them twice costs seconds.
  const scalar = bobScalar(bobSeed, dir);
  eq(hex32(scalar), im.bobScalar, `${name} Bob scalar`);
  if (im.bobFirst) {
    const shared = scalarMult(hashToGroup(bob[0]), scalar, "test");
    const key = hashPointToKey(shared);
    eq(toHex(shared), im.bobFirst.sharedPoint, `${name} shared point`);
    eq(toHex(key), im.bobFirst.h2Key, `${name} H2 key`);
    eq(toHex(keyToMembershipTag(key)), im.bobFirst.tag, `${name} membership tag`);
  }
  const a = aliceBlind(alice, aliceSeed, dir);  // before, and without, any tags
  const r = bobTransform(a.body, scalar);
  checkBody(a.body, c.aliceBlindedMessage, `${name} A body`);
  checkBody(r, c.bobTransformedMessage, `${name} R body`);
  check(c.blindedIndependentOfTags, `${name} C++ says blinded bytes depend on the tags`);
  if (m) {
    log(`[psi-vectors] ${name}: dir ${dir}, ${bob.length} vs ${alice.length}, ` +
                `inputs, seeds, intermediates, A and R bodies match (T body and ` +
                `intersection: see psi-round)`);
    return;
  }
  const t = bobTags(bob, bobSeed, dir);
  check(bytesEqual(t.scalar, scalar), `${name} bobTags scalar`);
  checkBody(t.body, c.bobTagMessage, `${name} T body`);
  const got = aliceFinalize(t.body, r, alice, a.scalars);
  eq(JSON.stringify(got.map(x => [x.index, x.element])),
     JSON.stringify(c.intersection.map(x => [x.index, x.element])), `${name} intersection`);
  log(`[psi-vectors] ${name}: dir ${dir}, ${bob.length} vs ${alice.length}, ` +
              `${got.length} match(es), all bodies match`);
}

/** The three-message API against the same vectors: a round is the dir 0
    and dir 1 cases of one round number, packed per spec 4c. */
interface PlayedRound {
  p0: DuellistInput; p1: DuellistInput; m1: Message1; m2: Message2; m3: Message3;
  ms: { m1: number; m2: number; m3: number; f0: number; f1: number };
}

function timed<T>(f: () => T): [T, number] {
  const t = performance.now();
  const v = f();
  return [v, performance.now() - t];
}

function roundAgainstVectors(fx: Fixture, round: number, expectK: number | null): PlayedRound {
  const d0 = fx.cases[`round${round}_dir0`], d1 = fx.cases[`round${round}_dir1`];
  const p0 = scenarioInput(fx, round, 0), p1 = scenarioInput(fx, round, 1);
  const [m1, t1] = timed(() => message1(p0));
  checkBody(m1.tags, d1.bobTagMessage, `round ${round} m1.tags`);
  checkBody(m1.blinded, d0.aliceBlindedMessage, `round ${round} m1.blinded`);
  const [m2, t2] = timed(() => message2(p1, m1));
  checkBody(m2.tags, d0.bobTagMessage, `round ${round} m2.tags`);
  checkBody(m2.blinded, d1.aliceBlindedMessage, `round ${round} m2.blinded`);
  checkBody(m2.transformed, d0.bobTransformedMessage, `round ${round} m2.transformed`);
  const [m3, t3] = timed(() => message3(p0, m2));
  checkBody(m3.transformed, d1.bobTransformedMessage, `round ${round} m3.transformed`);
  const [r0, f0] = timed(() => finalise(p0, { m1, m2 }));
  const [r1, f1] = timed(() => finalise(p1, { m1, m2, m3 }));
  check(r0.kStar === expectK && r1.kStar === expectK,
        `round ${round} k*: P0 ${r0.kStar}, P1 ${r1.kStar}, expected ${expectK}`);
  eq(JSON.stringify(r0.matches.map(x => x.index)),
     JSON.stringify(d0.intersection.map(x => x.index)), `round ${round} P0 matches`);
  eq(JSON.stringify(r1.matches.map(x => x.index)),
     JSON.stringify(d1.intersection.map(x => x.index)), `round ${round} P1 matches`);
  eq(JSON.stringify(r0.matches.map(x => x.element)),
     JSON.stringify(d0.intersection.map(x => x.element)), `round ${round} P0 matched elements`);
  eq(JSON.stringify(r1.matches.map(x => x.element)),
     JSON.stringify(d1.intersection.map(x => x.element)), `round ${round} P1 matched elements`);
  log(`[psi-round] round ${round} vs PSI_Cpp: all six bodies match, ` +
              `k* = ${r0.kStar} on both sides`);
  return { p0, p1, m1, m2, m3, ms: { m1: t1, m2: t2, m3: t3, f0, f1 } };
}

function parityLines(fx: Fixture): void {
  const v = fx.scenario.visitId;
  // Section 10's "element strings, padding strings and psiSeed" vector, as
  // PARITY lines for the GSP side to reproduce when it gains fog support.
  const elem = psiElement(v, 7, 5, 12, 10), pad = psiPadding(v, 7, 0);
  eq(elem, fx.scenario.elementExample, "element string");
  eq(pad, fx.scenario.paddingExample, "padding string");
  console.log(`PARITY psi-elem ${JSON.stringify(elem)} sha256=${sha256Hex(elem)}`);
  console.log(`PARITY psi-pad ${JSON.stringify(pad)} sha256=${sha256Hex(pad)}`);
  for (const r of ["7", "8"]) for (const i of [0, 1]) {
    const s = toHex(psiSeed(v, Number(r), i, fx.scenario.salts[i]));
    eq(s, fx.scenario.psiSeeds[r][i], `psiSeed round ${r} participant ${i}`);
    console.log(`PARITY psi-seed visit=${v} round=${r} i=${i} salt=${fx.scenario.salts[i]} ${s}`);
  }
}

// ---------------------------------------------------------------------------
// (ii) more two-party rounds, randomised positions

class Lcg {
  constructor(private s: number) {}
  next(): number { this.s = (Math.imul(this.s, 1664525) + 1013904223) >>> 0; return this.s; }
  /** High bits, since an LCG's low bits have short periods. */
  int(n: number): number { return Number((BigInt(this.next()) * BigInt(n)) >> 32n); }
}

function walk(rng: Lcg, near?: Cell): Cell[] {
  // Starting next to `near` guarantees contact at k = 1 (radius 4 there).
  let x = near ? near.x + 1 : 8 + rng.int(64);
  let y = near ? near.y : 8 + rng.int(24);
  const dx = rng.int(3) - 1, dy = rng.int(3) - 1, out: Cell[] = [];
  for (let k = 0; k < N_TRAVEL; k++) {
    x = Math.max(0, Math.min(79, x + dx)); y = Math.max(0, Math.min(39, y + dy));
    out.push({ x, y });
  }
  return out;
}

function randomRounds(): void {
  const rng = new Lcg(20261201);
  let contacts = 0;
  const ROUNDS = 2;  // each costs two 1576-element flights
  for (let n = 0; n < ROUNDS; n++) {
    const visitId = 900 + n, round = 3 + n;
    // Odd rounds start the two close together, so some rounds have contact.
    let first: Cell | undefined;
    const inputs = ([0, 1] as const).map(p => {
      const cells = walk(rng, p === 1 && n % 2 === 1 ? first : undefined);
      first = cells[0];
      const salt = Array.from({ length: 16 }, () => rng.int(256).toString(16).padStart(2, "0")).join("");
      return { visitId, round, participant: p, seed: psiSeed(visitId, round, p, salt),
               sight: sightElements(visitId, round, scenarioSight(cells)),
               positions: positionElements(visitId, round, cells) } as DuellistInput;
    });
    const [p0, p1] = inputs;
    const m1 = message1(p0), m2 = message2(p1, m1), m3 = message3(p0, m2);
    const k0 = finalise(p0, { m1, m2 }).kStar, k1 = finalise(p1, { m1, m2, m3 }).kStar;
    const clear0 = kStarInTheClear(p1.sight, p0.positions);
    const clear1 = kStarInTheClear(p0.sight, p1.positions);
    check(k0 === k1 && k0 === clear0 && k1 === clear1,
          `random round ${n}: P0 ${k0}, P1 ${k1}, clear ${clear0}/${clear1}`);
    if (k0 !== null) contacts++;
  }
  check(contacts > 0 && contacts < ROUNDS, "randomised rounds should include contact and no contact");
  log(`[psi-round] ${ROUNDS} randomised rounds: both sides agree with the clear k* ` +
              `(${contacts} with contact)`);
}

// ---------------------------------------------------------------------------
// (iii) audit

function auditTests(fx: Fixture, played: PlayedRound): number {
  const round = played.p0.round;
  const honest0 = played.p0, honest1 = played.p1;
  const opening = (p: DuellistInput, salt: string) => ({
    visitId: p.visitId, round: p.round, participant: p.participant, saltHex: salt,
    sight: p.sight, positions: p.positions });
  const open0 = opening(honest0, fx.scenario.salts[0]);
  const open1 = opening(honest1, fx.scenario.salts[1]);

  // Honest round: both audits pass.
  const { m1, m2, m3 } = played;
  const honestT = { m1, m2, m3 };
  const [honest0Audit, auditMs] = timed(() => auditPeer(open0, honestT));
  check(honest0Audit.ok, "audit: honest P0 passes");
  check(auditPeer(open1, honestT).ok, "audit: honest P1 passes");
  log("[psi-audit] honest P0 and P1 pass");

  const expectFraud = (label: string, res: ReturnType<typeof auditPeer>,
                       msg: number, body: string, offset?: number) => {
    if (res.ok) { failures++; console.error(`FAIL audit: ${label} passed`); return; }
    check(res.message === msg && res.body === body &&
          (offset === undefined || res.byteOffset === offset),
          `audit: ${label} flagged at message ${res.message} ${res.body} byte ${res.byteOffset}`);
    log(`[psi-audit] ${label}: caught at message ${res.message} ${res.body} ` +
                `(dir ${res.dir}) byte ${res.byteOffset}`);
  };

  // Wrong set: P1 inflates its sight set to see more (still 1576 padded).
  {
    const cells = fx.scenario.positions["7"][1].map(([x, y]) => ({ x, y }));
    const sight = scenarioSight(cells).map(s => s.slice());
    sight[0].push({ x: 0, y: 0 });  // a cell it cannot see
    const liar = { ...honest1, sight: sightElements(fx.scenario.visitId, round, sight) };
    const lm2 = message2(liar, m1);
    expectFraud("P1 with an inflated sight set", auditPeer(open1, { m1, m2: lm2 }), 2, "tags");
  }
  // Wrong set: P1 lies about where it walked, to hide.  Its tags are
  // honest, so only its blinded flight (dir 1, Alice role) is swapped.
  {
    const cells = fx.scenario.positions["7"][1].map(([x, y]) => ({ x: x + 30, y }));
    const lies = preparedPositions(fx.scenario.visitId, round,
                                   positionElements(fx.scenario.visitId, round, cells));
    const lm2: Message2 = { ...m2, blinded: aliceBlind(lies, honest1.seed, 1).body };
    expectFraud("P1 with false positions", auditPeer(open1, { m1, m2: lm2 }), 2, "blinded");
  }
  // Wrong seed: P0 runs the exchange from a seed that is not psiSeed(salt).
  {
    const liar = { ...honest0, seed: psiSeed(fx.scenario.visitId, round, 0,
                                             "ffffffffffffffffffffffffffffffff") };
    const lm1 = message1(liar);
    expectFraud("P0 with a wrong seed", auditPeer(open0, { m1: lm1, m2, m3 }), 1, "tags");
  }
  // Corrupted flight: one character of P0's closing transform changed.
  {
    const body = m3.transformed;
    const at = body.indexOf("\n") + 10;
    const swapped = body[at] === "A" ? "B" : "A";
    const bad: Message3 = { transformed: body.slice(0, at) + swapped + body.slice(at + 1) };
    expectFraud("P0 with a corrupted message 3", auditPeer(open0, { m1, m2, m3: bad }),
                3, "transformed", at);
  }
  // Corrupted flight: P1's transform of P0's points answered with the wrong scalar.
  {
    const wrong = psiSeed(fx.scenario.visitId, round, 1, "00000000000000000000000000000000");
    const lm2: Message2 = { ...m2, transformed: bobTransform(m1.blinded, bobScalar(wrong, 0)) };
    expectFraud("P1 with a forged transform", auditPeer(open1, { m1, m2: lm2 }),
                2, "transformed");
  }
  // Withholding message 3 (spec section 7): the audit flags it as missing.
  expectFraud("P0 withholding message 3", auditPeer(open0, { m1, m2 }), 3, "transformed", 0);

  // A body of the wrong size is refused on receipt, before any audit.
  {
    const short: Message1 = { ...m1, tags: "T 0\n" };
    let threw = false;
    try { message2(honest1, short); }
    catch (e) { threw = e instanceof PsiProtocolError; }
    check(threw, "a tag body of the wrong size is refused on receipt");
    const points = parseBody("A", m2.blinded);
    const tooMany: Message2 = { ...m2, blinded: serializeBody("A", [...points, points[0]]) };
    threw = false;
    try { message3(honest0, tooMany); } catch (e) { threw = e instanceof PsiProtocolError; }
    check(threw, "a blinded body of the wrong size is refused on receipt");
    log("[psi-audit] wrongly sized bodies are refused on receipt");
  }
  return auditMs;
}

// ---------------------------------------------------------------------------
// (iv) timing

interface Timing { backend: BackendName; ms: PlayedRound["ms"]; auditMs: number; }

function timing(played: PlayedRound, results: Timing[]): void {
  const { m1, m2, m3 } = played;
  const size = (...b: string[]) => b.reduce((n, s) => n + utf8(s).length, 0);
  console.log(`[psi-timing] ${PADDED_SIGHT_SIZE} padded vs ${N_TRAVEL}, one round (ms):`);
  const cols = ["backend", "m1", "m2", "m3", "final P0", "final P1", "audit P0"];
  const row = (cells: string[]) => console.log("[psi-timing]   " +
    cells.map((c, i) => i === 0 ? c.padEnd(10) : c.padStart(9)).join(""));
  row(cols);
  for (const r of results)
    row([r.backend, r.ms.m1.toFixed(0), r.ms.m2.toFixed(0), r.ms.m3.toFixed(1),
         r.ms.f0.toFixed(1), r.ms.f1.toFixed(1), r.auditMs.toFixed(0)]);
  console.log(`[psi-timing] flight sizes: m1 ${size(m1.tags, m1.blinded)} B ` +
              `(tags ${size(m1.tags)}, blinded ${size(m1.blinded)}), ` +
              `m2 ${size(m2.tags, m2.blinded, m2.transformed)} B, m3 ${size(m3.transformed)} B`);
}

// ---------------------------------------------------------------------------
// (v) backend cross-check on random inputs

function randomBytes(n: number): Uint8Array {
  const out = new Uint8Array(n);
  globalThis.crypto.getRandomValues(out);
  return out;
}

function crossCheck(a: GroupBackend, b: GroupBackend): void {
  const same = (x: Uint8Array | null, y: Uint8Array | null, label: string) => {
    if (x === null || y === null) check(x === y, `cross-check ${label}: null on one side only`);
    else eq(toHex(x), toHex(y), `cross-check ${label}`);
  };
  const N = 200;
  let invalid = 0;
  for (let i = 0; i < N; i++) {
    const uniform = randomBytes(64);
    const pa = a.fromHash(uniform), pb = b.fromHash(uniform);
    same(pa, pb, `fromHash ${i}`);
    const wide = randomBytes(64);
    const sa = a.scalarReduce(wide), sb = b.scalarReduce(wide);
    same(sa, sb, `scalarReduce ${i}`);
    same(a.scalarMult(sa, pa), b.scalarMult(sb, pa), `scalarMult ${i}`);
    same(a.scalarInvert(sa), b.scalarInvert(sa), `scalarInvert ${i}`);
    const msg = randomBytes(i);
    same(a.sha512(msg), b.sha512(msg), `sha512 ${i}`);
    // Random 32 bytes are mostly not canonical encodings: both must agree
    // on validity, and on refusing to multiply.
    const junk = randomBytes(32);
    check(a.isValidPoint(junk) === b.isValidPoint(junk), `cross-check isValidPoint ${i}`);
    if (!a.isValidPoint(junk)) invalid++;
    same(a.scalarMult(sa, junk), b.scalarMult(sb, junk), `scalarMult on junk ${i}`);
    // Non-canonical scalars (top bits set, >= L) are reduced the same way.
    const big = randomBytes(32);
    same(a.scalarMult(big, pa), b.scalarMult(big, pa), `scalarMult big scalar ${i}`);
  }
  // Edge cases: the identity, a zero scalar, an identity result.
  const zero32 = new Uint8Array(32), one = new Uint8Array(32);
  one[0] = 1;
  const p = a.fromHash(new Uint8Array(64).fill(7));
  check(a.isValidPoint(zero32) && b.isValidPoint(zero32), "cross-check identity is a valid encoding");
  check(a.scalarMult(one, zero32) === null && b.scalarMult(one, zero32) === null,
        "cross-check identity times a scalar is refused");
  check(a.scalarMult(zero32, p) === null && b.scalarMult(zero32, p) === null,
        "cross-check zero scalar is refused");
  check(a.scalarInvert(zero32) === null && b.scalarInvert(zero32) === null,
        "cross-check zero has no inverse");
  same(a.scalarMult(one, p), b.scalarMult(one, p), "scalarMult by one");
  same(a.scalarMult(one, p), p, "scalarMult by one is the point");
  check(invalid > N / 2, `cross-check: ${invalid} of ${N} random encodings invalid`);

  // A full round on random seeds and positions, bodies compared across
  // backends.
  const rng = new Lcg(7);
  const visitId = 4242, round = 11;
  let first: Cell | undefined;
  const inputs = ([0, 1] as const).map(p => {
    const cells = walk(rng, first);  // P1 starts next to P0: contact
    first = cells[0];
    return { visitId, round, participant: p, seed: randomBytes(32),
             sight: sightElements(visitId, round, scenarioSight(cells)),
             positions: positionElements(visitId, round, cells) } as DuellistInput;
  });
  const [p0, p1] = inputs;
  const play = (be: BackendName) => {
    useBackend(be);
    const m1 = message1(p0), m2 = message2(p1, m1), m3 = message3(p0, m2);
    return { m1, m2, m3, k0: finalise(p0, { m1, m2 }).kStar,
             k1: finalise(p1, { m1, m2, m3 }).kStar };
  };
  const ra = play(a.name), rb = play(b.name);
  eq(JSON.stringify(rb), JSON.stringify(ra), "cross-check: full random round");
  check(ra.k0 !== null && ra.k1 !== null, "cross-check: the random round has contact");
  console.log(`[psi-cross] ${a.name} vs ${b.name}: ${N} random fromHash, scalarReduce, scalarMult, ` +
      `scalarInvert, sha512, validity (${invalid} invalid encodings), edge cases and one ` +
      `full random round (k* ${ra.k0}/${ra.k1}): identical bytes`);
}

function log(line: string): void {
  console.log(`[${backend().name}] ${line}`);
}

async function suite(fx: Fixture, name: BackendName): Promise<{ played: PlayedRound; t: Timing }> {
  useBackend(name);
  for (const [n, c] of Object.entries(fx.cases)) vectorCase(n, c, fx);
  const played = roundAgainstVectors(fx, 7, 5);
  roundAgainstVectors(fx, 8, null);
  randomRounds();
  const auditMs = auditTests(fx, played);
  return { played, t: { backend: name, ms: played.ms, auditMs } };
}

async function main(): Promise<void> {
  const fx = await loadFixture();
  parityLines(fx);
  check(backend().name === "noble", "noble is active before initPsi()");
  await initPsi();
  check(backend().name === "libsodium", "initPsi() makes libsodium the active backend");
  const sodium = libsodiumBackend()!;
  crossCheck(nobleBackend, sodium);
  const results: Timing[] = [];
  let played: PlayedRound | null = null;
  for (const name of ["noble", "libsodium"] as BackendName[]) {
    const r = await suite(fx, name);
    results.push(r.t);
    played = r.played;
  }
  timing(played!, results);
  if (failures > 0) throw new Error(`[psi] ${failures} check(s) failed`);
  console.log("[psi] ✓ OK");
}

// Unhandled rejection = non-zero exit, as in the other suites (no
// @types/node, so no process.exit).
main().catch(e => { console.error(String(e)); throw e; });
