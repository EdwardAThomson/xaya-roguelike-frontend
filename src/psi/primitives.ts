/**
 * Tag-mode PSI primitives and deterministic derivation, byte-identical to
 * PSI_Cpp (src/crypto_utils.cpp, src/derivation.cpp, src/random_utils.cpp,
 * src/psi_protocol.cpp, src/serialization_utils.cpp).  Started from
 * psi-demo's src/psiCore.mjs, with every random draw replaced by the
 * seed-derived values of PSI_Cpp's DeterministicRng, and the hex JSON
 * messages replaced by PSI_Cpp's frozen line-based bodies.
 *
 *   H1   element -> SHA-512 -> ristretto255 from_hash (RFC 9496 element
 *        derivation, libsodium crypto_core_ristretto255_from_hash).  Unknown
 *        discrete log; never "simplify" it to h*G (PSI_Cpp
 *        docs/security_hardening.md, issue 2).
 *   H2   first 32 bytes of SHA-512 over the 32-byte point encoding.
 *   tag  BLAKE3 derive_key("PSI-membership-tag-v1", H2 key).
 *
 * Wire bodies (PSI_Cpp docs/commit_reveal_spec.md section 5, frozen v1):
 *
 *   letter || " " || decimal(count) || "\n" || (base64url(32 bytes) || "\n")*
 *
 * with letter 'T' (Bob's tags), 'A' (Alice's blinded points) or 'R' (Bob's
 * transformed points).  Bodies are ASCII and handled as JS strings.
 *
 * Every function is pure: given the same seed and inputs it returns the same
 * bytes, which is what makes a transcript auditable.  The group operations
 * and SHA-512 go through backend.ts (libsodium after initPsi(), @noble
 * otherwise); BLAKE3 is always @noble/hashes, as libsodium has none.
 */
import { blake3 } from "@noble/hashes/blake3.js";
import { backend } from "./backend.js";
import { concatBytes, fromBase64Url, toBase64Url, utf8 } from "./bytes.js";

/** A 32-byte canonical ristretto255 encoding. */
export type Point = Uint8Array;
/** A 32-byte little-endian scalar mod L (libsodium's scalar layout). */
export type Scalar = Uint8Array;

/** Frozen context strings (PSI_Cpp src/derivation.h and crypto_utils.cpp). */
export const SUBSEED_CONTEXT = "PSI-subseed-v1";
export const MEMBERSHIP_TAG_CONTEXT = "PSI-membership-tag-v1";
const SUBSEED_CONTEXT_BYTES = utf8(SUBSEED_CONTEXT);
const TAG_CONTEXT_BYTES = utf8(MEMBERSHIP_TAG_CONTEXT);

/** dir 0: participant 0 queries (takes the Alice role); dir 1: participant 1. */
export type Dir = 0 | 1;

/** Role bytes of subseed (PSI_Cpp derivation.h). */
export const ROLE_BOB_SCALAR = 0;
export const ROLE_ALICE_BLINDING = 1;

// ---------------------------------------------------------------------------
// Hashes and derivation

/** H1: element string (UTF-8 bytes) to a ristretto255 point. */
export function hashToGroup(element: string): Point {
  const b = backend();
  return b.fromHash(b.sha512(utf8(element)));
}

/** H2: 32-byte key from a point's canonical encoding. */
export function hashPointToKey(point: Point): Uint8Array {
  return backend().sha512(point).slice(0, 32);
}

/** One-way membership tag over an H2 key. */
export function keyToMembershipTag(key: Uint8Array): Uint8Array {
  return blake3(key, { context: TAG_CONTEXT_BYTES });
}

/**
 * subseed(seed, level, dir, role)
 *   = BLAKE3-derive_key("PSI-subseed-v1", seed || LE32(level) || dir || role)
 */
export function subseed(seed: Uint8Array, level: number, dir: number,
                        role: number): Uint8Array {
  if (seed.length !== 32) throw new Error("subseed: seed must be 32 bytes");
  const tail = new Uint8Array(6);
  tail[0] = level & 0xff; tail[1] = (level >>> 8) & 0xff;
  tail[2] = (level >>> 16) & 0xff; tail[3] = (level >>> 24) & 0xff;
  tail[4] = dir & 0xff; tail[5] = role & 0xff;
  return blake3(concatBytes(seed, tail), { context: SUBSEED_CONTEXT_BYTES });
}

/**
 * Zero-extends a 32-byte value to 64 bytes and reduces it mod the group
 * order (crypto_core_ristretto255_scalar_reduce); zero becomes one
 * (PSI_Cpp derivation.cpp scalarFromDerived).
 */
export function scalarFromDerived(input: Uint8Array): Scalar {
  if (input.length !== 32) throw new Error("scalarFromDerived: need 32 bytes");
  const wide = new Uint8Array(64);
  wide.set(input);
  const s = backend().scalarReduce(wide);
  let zero = true;
  for (const x of s) if (x !== 0) { zero = false; break; }
  if (zero) s[0] = 1;
  return s;
}

/** The BLAKE3 chain: v_1 = BLAKE3(seed), v_{i+1} = BLAKE3(v_i). */
export function deriveRandomValues(count: number, seed: Uint8Array): Uint8Array[] {
  const out: Uint8Array[] = [];
  let current = seed;
  for (let i = 0; i < count; i++) {
    current = blake3(current);
    out.push(current);
  }
  return out;
}

/** DeterministicRng(seed, level, dir).bobPrivateScalar(). */
export function bobScalar(seed: Uint8Array, dir: Dir, level = 0): Scalar {
  return scalarFromDerived(subseed(seed, level, dir, ROLE_BOB_SCALAR));
}

/** The per-element blinding scalars DeterministicRng(seed, level, dir)
    gives Alice for `count` elements. */
export function aliceScalars(seed: Uint8Array, dir: Dir, count: number,
                             level = 0): Scalar[] {
  return deriveRandomValues(count, subseed(seed, level, dir, ROLE_ALICE_BLINDING))
    .map(scalarFromDerived);
}

/**
 * libsodium's crypto_scalarmult_ristretto255 refuses an identity result, and
 * PSI_Cpp turns that into an exception; mirror it so a degenerate point is
 * an error on both sides, never a silently different body.  An invalid
 * point encoding fails the same way, as in PSI_Cpp's scalarMultiply.
 */
export function scalarMult(point: Point, scalar: Scalar, what: string): Point {
  const r = backend().scalarMult(scalar, point);
  if (!r) throw new Error(`ristretto255 scalar multiplication failed: ${what}`);
  return r;
}

// ---------------------------------------------------------------------------
// Bodies

export type BodyLetter = "T" | "A" | "R";

export function serializeBody(letter: BodyLetter, values: Uint8Array[]): string {
  let out = `${letter} ${values.length}\n`;
  for (const v of values) out += toBase64Url(v) + "\n";
  return out;
}

/**
 * Parses a body.  Strict: only the exact canonical form the serializer
 * writes is accepted (PSI_Cpp's parsers are more lenient, but the audit
 * byte-compares against a re-serialization anyway, so a non-canonical body
 * from a peer is a deviation either way).  Every value must be 32 bytes.
 */
export function parseBody(letter: BodyLetter, body: string): Uint8Array[] {
  const nl = body.indexOf("\n");
  if (nl < 0) throw new Error(`${letter} body: no header line`);
  const header = body.slice(0, nl);
  const m = /^([TAR]) (0|[1-9][0-9]{0,8})$/.exec(header);
  if (!m || m[1] !== letter) throw new Error(`${letter} body: bad header "${header}"`);
  const count = Number(m[2]);
  if (body.length !== nl + 1 + 44 * count)
    throw new Error(`${letter} body: length ${body.length} does not fit count ${count}`);
  const out: Uint8Array[] = [];
  for (let i = 0; i < count; i++) {
    const start = nl + 1 + 44 * i;
    if (body[start + 43] !== "\n") throw new Error(`${letter} body: line ${i} malformed`);
    const v = fromBase64Url(body.slice(start, start + 43));
    if (v.length !== 32) throw new Error(`${letter} body: line ${i} not 32 bytes`);
    out.push(v);
  }
  return out;
}

// ---------------------------------------------------------------------------
// The four phases (one direction)

/** Phase 1, Bob: one membership tag per element, in input order. */
export function bobTags(elements: string[], seed: Uint8Array, dir: Dir,
                        level = 0): { scalar: Scalar; tags: Uint8Array[]; body: string } {
  const scalar = bobScalar(seed, dir, level);
  const tags = elements.map(e =>
    keyToMembershipTag(hashPointToKey(scalarMult(hashToGroup(e), scalar, "Bob's tagging"))));
  return { scalar, tags, body: serializeBody("T", tags) };
}

/**
 * Phase 2, Alice: r_i * H1(x_i) per element, in input order.  Depends on
 * nothing Bob sends, which is what lets the fog protocol send it before any
 * tags arrive (PSI_Cpp's aliceProcessBobTagMessageFromElements parses Bob's
 * tags into its state but blinds from the elements and the rng only).
 */
export function aliceBlind(elements: string[], seed: Uint8Array, dir: Dir,
                           level = 0): { scalars: Scalar[]; points: Uint8Array[]; body: string } {
  const scalars = aliceScalars(seed, dir, elements.length, level);
  const points = elements.map((e, i) =>
    scalarMult(hashToGroup(e), scalars[i], "Alice's blinding"));
  return { scalars, points, body: serializeBody("A", points) };
}

/** Phase 3, Bob: b * A_i for each received blinded point, in order. */
export function bobTransform(blindedBody: string, scalar: Scalar): string {
  const blinded = parseBody("A", blindedBody);
  const out = blinded.map(p => scalarMult(p, scalar, "Bob's response"));
  return serializeBody("R", out);
}

export interface Match { index: number; element: string; }

/**
 * Phase 4, Alice: unblind each transformed point, recompute key and tag, and
 * look it up among Bob's tags.  Returns Alice's own matching elements in
 * ascending index order, each tag at most once (aliceFinalizeIntersectionTags
 * semantics, including min() over the three lengths).
 */
export function aliceFinalize(tagsBody: string, transformedBody: string,
                              elements: string[], scalars: Scalar[]): Match[] {
  const tagSet = new Set(parseBody("T", tagsBody).map(t => toKey(t)));
  const transformed = parseBody("R", transformedBody);
  const count = Math.min(transformed.length, scalars.length, elements.length);
  const matched = new Set<string>();
  const out: Match[] = [];
  for (let i = 0; i < count; i++) {
    const inv = backend().scalarInvert(scalars[i]);
    if (!inv) throw new Error("Failed to invert Alice's blinding scalar");
    const shared = scalarMult(transformed[i], inv, "Alice's unblinding");
    const tag = toKey(keyToMembershipTag(hashPointToKey(shared)));
    if (tagSet.has(tag) && !matched.has(tag)) {
      matched.add(tag);
      out.push({ index: i, element: elements[i] });
    }
  }
  return out;
}

function toKey(b: Uint8Array): string {
  let s = "";
  for (const x of b) s += String.fromCharCode(x);
  return s;
}
