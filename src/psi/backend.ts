/**
 * The ristretto255 and SHA-512 operations the PSI primitives need, behind a
 * small interface with two interchangeable implementations:
 *
 *   noble      @noble/curves + @noble/hashes, pure TypeScript, synchronous
 *              from the first call.  Always available.
 *   libsodium  libsodium-wrappers-sumo (WebAssembly), the library PSI_Cpp
 *              itself calls, about an order of magnitude faster.  Needs one
 *              asynchronous load before use.
 *
 * Both must produce identical bytes for every call (psi_test.ts runs the
 * PSI_Cpp vectors on each and cross-checks them on random inputs).
 *
 * Usage: `await initPsi()` once at startup; it loads libsodium and makes it
 * the active backend.  Every PSI function stays synchronous and reads the
 * active backend at call time.  Before (or without) initPsi the noble
 * backend is active, so nothing breaks if init is skipped, it is just slow.
 * `useBackend("noble")` switches back, for cross-checking.
 *
 * Every value crossing this interface is bytes in libsodium's layout:
 * points are 32-byte canonical ristretto255 encodings and scalars are
 * 32-byte little-endian integers.
 */
import { ristretto255, ristretto255_hasher } from "@noble/curves/ed25519.js";
import { sha512 as nobleSha512 } from "@noble/hashes/sha2.js";

export type BackendName = "noble" | "libsodium";

export interface GroupBackend {
  readonly name: BackendName;
  /** crypto_core_ristretto255_from_hash: the RFC 9496 element derivation
      from 64 uniform bytes, as a 32-byte encoding. */
  fromHash(uniform: Uint8Array): Uint8Array;
  /**
   * crypto_scalarmult_ristretto255: scalar times the encoded point.  null
   * where libsodium returns -1, i.e. the point is not a valid canonical
   * encoding or the result is the identity.
   */
  scalarMult(scalar: Uint8Array, point: Uint8Array): Uint8Array | null;
  /** crypto_core_ristretto255_scalar_reduce: 64 bytes, little-endian, mod L. */
  scalarReduce(wide: Uint8Array): Uint8Array;
  /** crypto_core_ristretto255_scalar_invert; null for zero. */
  scalarInvert(scalar: Uint8Array): Uint8Array | null;
  /** crypto_core_ristretto255_is_valid_point: a canonical encoding (the
      identity counts as valid). */
  isValidPoint(point: Uint8Array): boolean;
  /** crypto_hash_sha512. */
  sha512(message: Uint8Array): Uint8Array;
}

// ---------------------------------------------------------------------------
// noble

const Point = ristretto255.Point;
const Fn = Point.Fn;
const L: bigint = Fn.ORDER;

function leToBigInt(bytes: Uint8Array): bigint {
  let n = 0n;
  for (let i = bytes.length - 1; i >= 0; i--) n = (n << 8n) | BigInt(bytes[i]);
  return n;
}

function bigIntToLE32(s: bigint): Uint8Array {
  const out = new Uint8Array(32);
  let n = s;
  for (let i = 0; i < 32; i++) { out[i] = Number(n & 0xffn); n >>= 8n; }
  return out;
}

function nobleDecode(point: Uint8Array): InstanceType<typeof Point> | null {
  if (point.length !== 32) return null;
  try { return Point.fromBytes(point); } catch { return null; }
}

export const nobleBackend: GroupBackend = {
  name: "noble",
  fromHash(uniform) {
    if (uniform.length !== 64) throw new Error("fromHash: need 64 bytes");
    return ristretto255_hasher.deriveToCurve!(uniform).toBytes();
  },
  scalarMult(scalar, point) {
    if (scalar.length !== 32) throw new Error("scalarMult: need a 32-byte scalar");
    const p = nobleDecode(point);
    if (!p) return null;
    // libsodium ignores the scalar's top bit; the point has order L.
    const t = scalar.slice();
    t[31] &= 127;
    const s = leToBigInt(t) % L;
    if (s === 0n) return null;
    const r = p.multiply(s);
    return r.is0() ? null : r.toBytes();
  },
  scalarReduce(wide) {
    if (wide.length !== 64) throw new Error("scalarReduce: need 64 bytes");
    return bigIntToLE32(leToBigInt(wide) % L);
  },
  scalarInvert(scalar) {
    if (scalar.length !== 32) throw new Error("scalarInvert: need a 32-byte scalar");
    const s = leToBigInt(scalar) % L;
    return s === 0n ? null : bigIntToLE32(Fn.inv(s));
  },
  isValidPoint(point) {
    // As libsodium: any canonical encoding, the identity included.
    return nobleDecode(point) !== null;
  },
  sha512(message) {
    return nobleSha512(message);
  },
};

// ---------------------------------------------------------------------------
// libsodium

/** The subset of libsodium-wrappers-sumo used here (typed by hand, so that
    tsc needs nothing from the package unless the import runs). */
interface Sodium {
  ready: Promise<void>;
  crypto_core_ristretto255_from_hash(r: Uint8Array): Uint8Array;
  crypto_scalarmult_ristretto255(scalar: Uint8Array, element: Uint8Array): Uint8Array;
  crypto_core_ristretto255_scalar_reduce(sample: Uint8Array): Uint8Array;
  crypto_core_ristretto255_scalar_invert(s: Uint8Array): Uint8Array;
  crypto_core_ristretto255_is_valid_point(repr: Uint8Array): boolean;
  crypto_hash_sha512(message: Uint8Array): Uint8Array;
}

function makeSodiumBackend(na: Sodium): GroupBackend {
  return {
    name: "libsodium",
    fromHash(uniform) {
      if (uniform.length !== 64) throw new Error("fromHash: need 64 bytes");
      return na.crypto_core_ristretto255_from_hash(uniform);
    },
    scalarMult(scalar, point) {
      if (scalar.length !== 32) throw new Error("scalarMult: need a 32-byte scalar");
      if (point.length !== 32) return null;
      // The wrapper throws where the C function returns -1 (invalid point
      // or identity result).
      try { return na.crypto_scalarmult_ristretto255(scalar, point); } catch { return null; }
    },
    scalarReduce(wide) {
      if (wide.length !== 64) throw new Error("scalarReduce: need 64 bytes");
      return na.crypto_core_ristretto255_scalar_reduce(wide);
    },
    scalarInvert(scalar) {
      if (scalar.length !== 32) throw new Error("scalarInvert: need a 32-byte scalar");
      try { return na.crypto_core_ristretto255_scalar_invert(scalar); } catch { return null; }
    },
    isValidPoint(point) {
      return point.length === 32 && na.crypto_core_ristretto255_is_valid_point(point);
    },
    sha512(message) {
      return na.crypto_hash_sha512(message);
    },
  };
}

// ---------------------------------------------------------------------------
// Selection

let sodiumBackend: GroupBackend | null = null;
let sodiumLoading: Promise<GroupBackend> | null = null;
let active: GroupBackend = nobleBackend;

/** Loads libsodium (once; later calls share the same promise). */
export function loadLibsodium(): Promise<GroupBackend> {
  sodiumLoading ??= (async () => {
    // A variable specifier, so this module type-checks and loads without
    // the package; the browser resolves it through the page's import map.
    const specifier = "libsodium-wrappers-sumo";
    const mod = await import(specifier) as { default?: Sodium } & Sodium;
    await (mod.ready ?? mod.default!.ready);
    const na = (mod.default ?? mod) as Sodium;
    sodiumBackend = makeSodiumBackend(na);
    return sodiumBackend;
  })();
  return sodiumLoading;
}

/**
 * The module's one asynchronous step: load libsodium and make it the active
 * backend.  Await it once at startup; every PSI function is synchronous
 * after it.  If libsodium cannot load, this rejects and noble stays active.
 */
export async function initPsi(): Promise<void> {
  active = await loadLibsodium();
}

/** Selects a backend.  "libsodium" requires a completed initPsi() or
    loadLibsodium(). */
export function useBackend(name: BackendName): void {
  if (name === "noble") { active = nobleBackend; return; }
  if (!sodiumBackend) throw new Error("libsodium backend not loaded: await initPsi() first");
  active = sodiumBackend;
}

/** The loaded libsodium backend, or null before initPsi()/loadLibsodium(). */
export function libsodiumBackend(): GroupBackend | null {
  return sodiumBackend;
}

/** The backend every PSI function uses right now. */
export function backend(): GroupBackend {
  return active;
}
