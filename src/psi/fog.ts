/**
 * The fog-duel layer over the tag-mode primitives: backend
 * docs/SPEC_psi_fog_duels.md section 4.
 *
 * - 4a: element and padding strings, the sight set padded to exactly
 *   N_TRAVEL * cap elements, the positions set of N_TRAVEL.  The cap is the
 *   most tiles one sub-step can see: SIGHT_CELLS = 197 (an open disc) by
 *   default, or a smaller bound both duellists compute from the public map
 *   (DuellistInput.sightCap; net/fog.ts mapSightCap).
 * - 4b: psiSeed, and every set handed to the exchange in ascending byte
 *   order, so that given the seed every byte a duellist sends is fixed.
 * - 4c: both directions every round.  In direction `dir` the querier
 *   (Alice role) is participant `dir` with its own positions; the other
 *   duellist (Bob role) puts in its own padded sight set.  So participant i
 *   is Alice in dir i and Bob in dir 1 - i, and its randomness for the two
 *   roles comes from subseed(psiSeed_i, 0, dir, role): never shared.
 *
 * The six flights pack into three messages (spec 4c):
 *
 *   1. P0 -> P1: P0's tags (Bob, dir 1), P0's blinded positions (Alice, dir 0)
 *   2. P1 -> P0: P1's tags (Bob, dir 0), P1's blinded positions (Alice,
 *      dir 1), and P1's transform of P0's blinded points (Bob, dir 0)
 *   3. P0 -> P1: P0's transform of P1's blinded points (Bob, dir 1)
 *
 * P0 can compute k* after message 2, P1 after message 3.  The 4a commitment
 * that rides with each duellist's first message is the runner's business and
 * is not part of these bodies.
 *
 * Transport-free and stateless: everything a duellist needs at each step is
 * recomputed from its DuellistInput (the seed fixes every scalar), so the
 * only state to keep between steps is the input and the messages.
 */
import { sha256 } from "@noble/hashes/sha2.js";
import { compareBytes, utf8 } from "./bytes.js";
import { Dir, Match, aliceBlind, aliceFinalize, aliceScalars, bobScalar,
         bobTags, bobTransform, parseBody } from "./primitives.js";

/** TRAVEL_MAX_STEPS: sub-steps per hidden round (spec section 2). */
export const N_TRAVEL = 8;
/** The radius the sight predicate uses (spec section 2). */
export const SIGHT_RADIUS = 8;
/** Lattice points with dx*dx + dy*dy <= SIGHT_RADIUS^2. */
export const SIGHT_CELLS = 197;
/** Size every sight set is padded to with the default cap (spec 4a). */
export const PADDED_SIGHT_SIZE = N_TRAVEL * SIGHT_CELLS;

/** Checks a per-sub-step cap: a whole number from 1 to SIGHT_CELLS. */
function checkCap(cap: number): void {
  if (!Number.isSafeInteger(cap) || cap < 1 || cap > SIGHT_CELLS)
    throw new Error(`sight cap ${cap} is not between 1 and ${SIGHT_CELLS}`);
}

/** The padded sight set size for a per-sub-step cap. */
export function paddedSize(cap: number = SIGHT_CELLS): number {
  checkCap(cap);
  return N_TRAVEL * cap;
}

export interface Cell { x: number; y: number; }

function assertUint(v: number, what: string): void {
  if (!Number.isSafeInteger(v) || v < 0) throw new Error(`${what} must be a non-negative integer`);
}

function elementPrefix(visitId: number, round: number): string {
  return `rog-psi-elem-v1\n${visitId}\n${round}\n`;
}

/** "rog-psi-elem-v1\n" || visitId || "\n" || round || "\n" || k || "\n" || x || "\n" || y */
export function psiElement(visitId: number, round: number, k: number,
                           x: number, y: number): string {
  assertUint(visitId, "visitId"); assertUint(round, "round");
  assertUint(k, "k"); assertUint(x, "x"); assertUint(y, "y");
  return `${elementPrefix(visitId, round)}${k}\n${x}\n${y}`;
}

/** "rog-psi-pad-v1\n" || visitId || "\n" || round || "\n" || j */
export function psiPadding(visitId: number, round: number, j: number): string {
  assertUint(visitId, "visitId"); assertUint(round, "round"); assertUint(j, "j");
  return `rog-psi-pad-v1\n${visitId}\n${round}\n${j}`;
}

/**
 * psiSeed_i,t = SHA-256("rog-psi-seed-v1\n" || visitId || "\n" || t || "\n"
 *                       || i || "\n" || hex(s_i)), with hex(s_i) the 32
 * lowercase hex digits a duel reveal carries.
 */
export function psiSeed(visitId: number, round: number, participant: number,
                        saltHex: string): Uint8Array {
  assertUint(visitId, "visitId"); assertUint(round, "round");
  if (participant !== 0 && participant !== 1) throw new Error("participant must be 0 or 1");
  if (!/^[0-9a-f]{32}$/.test(saltHex)) throw new Error("salt must be 32 lowercase hex digits");
  return sha256(utf8(
    `rog-psi-seed-v1\n${visitId}\n${round}\n${participant}\n${saltHex}`));
}

/** Ascending byte order of the UTF-8 encodings.  A duplicate is an error:
    the inputs are sets, and an honest set builder never produces one. */
export function sortElements(elements: string[]): string[] {
  const keyed = elements.map(e => ({ e, b: utf8(e) }));
  keyed.sort((p, q) => compareBytes(p.b, q.b));
  for (let i = 1; i < keyed.length; i++)
    if (compareBytes(keyed[i - 1].b, keyed[i].b) === 0)
      throw new Error("duplicate PSI element");
  return keyed.map(p => p.e);
}

/** The position set: (k, positions[k-1]) for k = 1 .. N_TRAVEL. */
export function positionElements(visitId: number, round: number,
                                 positions: Cell[]): string[] {
  if (positions.length !== N_TRAVEL)
    throw new Error(`positions: need exactly ${N_TRAVEL}, got ${positions.length}`);
  return positions.map((c, i) => psiElement(visitId, round, i + 1, c.x, c.y));
}

/** The real sight set: (k, q) for every q in sightByK[k-1]. */
export function sightElements(visitId: number, round: number,
                              sightByK: Cell[][], cap: number = SIGHT_CELLS): string[] {
  checkCap(cap);
  if (sightByK.length !== N_TRAVEL)
    throw new Error(`sight: need exactly ${N_TRAVEL} sub-steps, got ${sightByK.length}`);
  const out: string[] = [];
  sightByK.forEach((cells, i) => {
    if (cells.length > cap) throw new Error(`sight at k=${i + 1} exceeds ${cap}`);
    for (const c of cells) out.push(psiElement(visitId, round, i + 1, c.x, c.y));
  });
  return out;
}

function checkRealElements(visitId: number, round: number, elements: string[],
                           what: string): void {
  const prefix = elementPrefix(visitId, round);
  for (const e of elements)
    if (!e.startsWith(prefix)) throw new Error(`${what}: element not of visit ${visitId} round ${round}`);
}

/**
 * The sight set as handed to the exchange: the real elements plus padding
 * j = 0, 1, ... up to exactly paddedSize(cap), all sorted together.
 */
export function paddedSightSet(visitId: number, round: number,
                               realSight: string[], cap: number = SIGHT_CELLS): string[] {
  checkRealElements(visitId, round, realSight, "sight");
  const size = paddedSize(cap);
  if (realSight.length > size)
    throw new Error(`sight set has ${realSight.length} elements, more than ${size}`);
  const all = realSight.slice();
  for (let j = 0; all.length < size; j++) all.push(psiPadding(visitId, round, j));
  return sortElements(all);
}

/** The position set as handed to the exchange: exactly N_TRAVEL, sorted. */
export function preparedPositions(visitId: number, round: number,
                                  positions: string[]): string[] {
  checkRealElements(visitId, round, positions, "positions");
  if (positions.length !== N_TRAVEL)
    throw new Error(`positions: need exactly ${N_TRAVEL}, got ${positions.length}`);
  return sortElements(positions);
}

/** k of an element string (its fourth line). */
export function kOfElement(element: string): number {
  const parts = element.split("\n");
  if (parts.length !== 6 || parts[0] !== "rog-psi-elem-v1") throw new Error("not a PSI element");
  return Number(parts[3]);
}

// ---------------------------------------------------------------------------
// The per-round exchange

/** Everything one duellist puts into one hidden round's exchange. */
export interface DuellistInput {
  visitId: number;
  round: number;
  participant: 0 | 1;
  /** psiSeed(visitId, round, participant, salt). */
  seed: Uint8Array;
  /** Real (unpadded) sight elements, any order. */
  sight: string[];
  /** Exactly N_TRAVEL position elements, any order. */
  positions: string[];
  /**
   * The most tiles one sub-step can see, which the sight set is padded to
   * per sub-step (default SIGHT_CELLS).  Both duellists must use the same
   * value: it is also the count each expects of the other's tags.  It must
   * come from public data only, never from where anyone stands.
   */
  sightCap?: number;
}

/** A duellist's own two bodies, which depend on nothing the peer sends:
    its tags (Bob role) and its blinded positions (Alice role). */
export interface Prepared { tags: string; blinded: string; }

export interface Message1 { tags: string; blinded: string; }
export interface Message2 { tags: string; blinded: string; transformed: string; }
export interface Message3 { transformed: string; }

/** What a duellist holds of a round so far (sent and received alike). */
export interface RoundTranscript { m1?: Message1; m2?: Message2; m3?: Message3; }

/** A peer's body that cannot be part of an honest exchange (wrong shape or
    size).  Caught on receipt; the runner treats it like a failed audit. */
export class PsiProtocolError extends Error {
  constructor(readonly msg: 1 | 2 | 3, readonly body: string, detail: string) {
    super(`message ${msg} ${body}: ${detail}`);
  }
}

function expectCount(msg: 1 | 2 | 3, name: string, letter: "T" | "A" | "R",
                     body: string | undefined, count: number): void {
  if (typeof body !== "string") throw new PsiProtocolError(msg, name, "missing");
  let n: number;
  try { n = parseBody(letter, body).length; }
  catch (e) { throw new PsiProtocolError(msg, name, String((e as Error).message)); }
  if (n !== count) throw new PsiProtocolError(msg, name, `count ${n}, expected ${count}`);
}

function requireParticipant(me: DuellistInput, p: 0 | 1, what: string): void {
  if (me.participant !== p) throw new Error(`${what} is participant ${p}'s step`);
}

/** Bob role of `me` (dir 1 - participant) over its padded sight set. */
function myTags(me: DuellistInput): string {
  const dir = (1 - me.participant) as Dir;
  return bobTags(paddedSightSet(me.visitId, me.round, me.sight, me.sightCap),
                 me.seed, dir).body;
}

/** The padded tag count `me` sends and expects. */
function tagCount(me: DuellistInput): number {
  return paddedSize(me.sightCap);
}

/** Alice role of `me` (dir = participant) over its positions. */
function myBlinded(me: DuellistInput): string {
  const dir = me.participant as Dir;
  return aliceBlind(preparedPositions(me.visitId, me.round, me.positions), me.seed, dir).body;
}

/** Bob role of `me`: transform the peer's blinded points. */
function myTransform(me: DuellistInput, peerBlinded: string): string {
  const dir = (1 - me.participant) as Dir;
  return bobTransform(peerBlinded, bobScalar(me.seed, dir));
}

/**
 * A duellist's tags and blinded positions: all the expensive work of its
 * flight, and none of it depends on the peer.  Participant 0's message 1 is
 * exactly this; participant 1 can compute it as soon as it has chosen,
 * before message 1 arrives, and answer with `reply`.
 */
export function prepare(me: DuellistInput): Prepared {
  return { tags: myTags(me), blinded: myBlinded(me) };
}

/** Participant 0's first message. */
export function message1(p0: DuellistInput): Message1 {
  requireParticipant(p0, 0, "message 1");
  return prepare(p0);
}

/** Participant 1's reply to message 1, from its prepared bodies.  The same
    bytes as message2: only the transform depends on message 1. */
export function reply(p1: DuellistInput, prepared: Prepared, m1: Message1): Message2 {
  requireParticipant(p1, 1, "message 2");
  expectCount(1, "tags", "T", m1.tags, tagCount(p1));
  expectCount(1, "blinded", "A", m1.blinded, N_TRAVEL);
  return { tags: prepared.tags, blinded: prepared.blinded,
           transformed: myTransform(p1, m1.blinded) };
}

/** Participant 1's reply to message 1. */
export function message2(p1: DuellistInput, m1: Message1): Message2 {
  requireParticipant(p1, 1, "message 2");
  expectCount(1, "tags", "T", m1.tags, tagCount(p1));
  expectCount(1, "blinded", "A", m1.blinded, N_TRAVEL);
  return reply(p1, prepare(p1), m1);
}

/** Participant 0's closing message, answering message 2's blinded points. */
export function message3(p0: DuellistInput, m2: Message2): Message3 {
  requireParticipant(p0, 0, "message 3");
  expectCount(2, "tags", "T", m2.tags, tagCount(p0));
  expectCount(2, "blinded", "A", m2.blinded, N_TRAVEL);
  expectCount(2, "transformed", "R", m2.transformed, N_TRAVEL);
  return { transformed: myTransform(p0, m2.blinded) };
}

export interface RoundResult {
  /** Smallest sub-step with a match, or null for no contact. */
  kStar: number | null;
  /** My own position elements that matched, in exchange order. */
  matches: Match[];
}

/**
 * The querier's answer for `me`, computed from the flights themselves:
 * participant 0 needs message 2, participant 1 needs messages 1 and 3.
 */
export function finalise(me: DuellistInput, t: RoundTranscript): RoundResult {
  const dir = me.participant as Dir;
  let tags: string | undefined, transformed: string | undefined;
  if (me.participant === 0) {
    if (!t.m2) throw new PsiProtocolError(2, "message", "missing");
    expectCount(2, "tags", "T", t.m2.tags, tagCount(me));
    expectCount(2, "transformed", "R", t.m2.transformed, N_TRAVEL);
    tags = t.m2.tags; transformed = t.m2.transformed;
  } else {
    if (!t.m1) throw new PsiProtocolError(1, "message", "missing");
    if (!t.m3) throw new PsiProtocolError(3, "message", "missing");
    expectCount(1, "tags", "T", t.m1.tags, tagCount(me));
    expectCount(3, "transformed", "R", t.m3.transformed, N_TRAVEL);
    tags = t.m1.tags; transformed = t.m3.transformed;
  }
  const positions = preparedPositions(me.visitId, me.round, me.positions);
  const scalars = aliceScalars(me.seed, dir, positions.length);
  const matches = aliceFinalize(tags, transformed, positions, scalars);
  let kStar: number | null = null;
  for (const m of matches) {
    const k = kOfElement(m.element);
    if (kStar === null || k < kStar) kStar = k;
  }
  return { kStar, matches };
}

/**
 * k* computed in the clear from opened sets: the smallest k of a position
 * element that is in the other duellist's sight set.  For the runner's check
 * at an opening that the exchange's k* is the one the replay gives.
 */
export function kStarInTheClear(sight: string[], positions: string[]): number | null {
  const s = new Set(sight);
  let kStar: number | null = null;
  for (const p of positions) {
    if (!s.has(p)) continue;
    const k = kOfElement(p);
    if (kStar === null || k < kStar) kStar = k;
  }
  return kStar;
}
