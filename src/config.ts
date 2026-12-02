/**
 * Configuration defaults for GSP and devnet connections.
 *
 * Local dev (served from localhost / file://) talks directly to the
 * devnet GSP and move proxy on their fixed ports. A hosted deployment
 * (served from a real domain) routes both through the SAME origin behind
 * a TLS reverse proxy: `/gsp` relays read-only GSP calls and `/proxy`
 * carries moves. Keeping everything same-origin avoids mixed-content and
 * CORS issues and means the GSP RPC port never has to be public.
 */

/**
 * Optional endpoint overrides. A test harness (or a hosted deploy) can point
 * the frontend at a different GSP / move proxy without touching the defaults,
 * via `?gsp=` / `?proxy=` query params or globals set before this module
 * loads (`window.__ROG_GSP` / `window.__ROG_PROXY`). Returns null when no
 * override is present, so default behaviour is unchanged. Purely additive.
 */
function endpointOverrides(): { gsp?: string; proxy?: string } {
  const out: { gsp?: string; proxy?: string } = {};
  if (typeof location !== "undefined") {
    const q = new URLSearchParams(location.search);
    const gsp = q.get("gsp");
    const proxy = q.get("proxy");
    if (gsp) out.gsp = gsp;
    if (proxy) out.proxy = proxy;
  }
  const g = globalThis as unknown as { __ROG_GSP?: string; __ROG_PROXY?: string };
  if (!out.gsp && typeof g.__ROG_GSP === "string" && g.__ROG_GSP) out.gsp = g.__ROG_GSP;
  if (!out.proxy && typeof g.__ROG_PROXY === "string" && g.__ROG_PROXY) out.proxy = g.__ROG_PROXY;
  return out;
}

/**
 * True when served from a real domain (a hosted deploy), false for
 * localhost / 127.0.0.1 / file:// and non-browser contexts (tests). Used to
 * decide endpoint defaults and to hide the manual GSP box on hosted builds,
 * where the endpoint is fixed and same-origin.
 */
export function isHostedOrigin(): boolean {
  if (typeof location === "undefined") return false;
  const host = location.hostname;
  const isLocal =
    host === "localhost" ||
    host === "127.0.0.1" ||
    host === "" ||
    location.protocol === "file:";
  return !isLocal;
}

function defaultEndpoints(): { gsp: string; proxy: string } {
  // Hosted: same-origin paths handled by the reverse proxy.
  if (isHostedOrigin()) {
    return { gsp: `${location.origin}/gsp`, proxy: `${location.origin}/proxy` };
  }
  // Local dev / tests: the fixed devnet ports.
  return { gsp: "http://localhost:18332", proxy: "http://localhost:18380" };
}

const overrides = endpointOverrides();
const base = defaultEndpoints();
const endpoints = {
  gsp: overrides.gsp ?? base.gsp,
  proxy: overrides.proxy ?? base.proxy,
};

export const DEFAULT_GSP_URL = endpoints.gsp;
export const DEFAULT_PROXY_URL = endpoints.proxy;
export const POLL_INTERVAL_MS = 2000;
export const GAME_ID = "rog";

/**
 * Which move transport to use. "proxy" routes moves through the devnet
 * HTTP proxy (active). "wallet" routes them through window.ethereum
 * signing (wired in but not yet enabled — see net/walletTransport.ts).
 */
export type MoveTransportKind = "proxy" | "wallet";
export const MOVE_TRANSPORT: MoveTransportKind = "proxy";

/**
 * Wallet (production) settings. Only consulted when MOVE_TRANSPORT is
 * "wallet". Left as placeholders until the wallet path is enabled.
 */
export const XAYA_ACCOUNTS_ADDRESS = ""; // XayaAccounts contract address
export const EVM_CHAIN_ID = 0; // target chain id (e.g. 137 for Polygon)

/**
 * Co-op abandonment (backend SPEC_multiplayer_coop.md section 11).  A
 * partner whose latest checkpoint is at least ABANDON_WINDOW_BLOCKS old
 * (mirrors MoveProcessor::ABANDON_WINDOW_BLOCKS) can be left behind: the
 * survivor continues alone from that checkpoint.  Checkpoints go out every
 * COOP_CHECKPOINT_ACTIONS applied actions, and at least every
 * COOP_HEARTBEAT_MS while the run is live, so a live partner is never stale.
 */
export const ABANDON_WINDOW_BLOCKS = 20;
export const COOP_CHECKPOINT_ACTIONS = 16;
export const COOP_HEARTBEAT_MS = 30000;

/**
 * Send settlement action proofs (xc, gw, s) in the compact string encoding
 * (settle.ts encodeCompactLog; parsed by the GSP's ParseCompactActions)
 * instead of the JSON array.  Roughly a quarter of the calldata.
 */
export const COMPACT_ACTIONS = true;

/**
 * Bag rows a player may hold; equipped gear does not count against it.
 * Mirrors MAX_INVENTORY in the GSP's items.hpp, and is only used to warn
 * before a duel that winning would overflow the bag. The GSP refuses such
 * a join outright, so this exists to explain it before the move is sent
 * rather than to enforce anything.
 */
export const MAX_BAG_ROWS = 50;

/**
 * Duel round deadlines (backend SPEC_multiplayer_pvp.md section 2c).  Client
 * policy only: the log records rounds, never ticks, so none of these is
 * consensus and changing one needs no version bump.
 *
 * DUEL_TICK_MS is the long fallback, from the moment a round opens on this
 * client, after which an idle player commits a wait so that two clients
 * each waiting for the other cannot wait forever.  DUEL_FOE_GRACE_MS is the
 * short one that applies once the opponent's commitment has arrived and
 * this player is the one holding the round up.
 */
export const DUEL_TICK_MS = 3000;
export const DUEL_FOE_GRACE_MS = 600;

/**
 * The same two deadlines for a fog duel's HIDDEN rounds (backend
 * SPEC_psi_fog_duels.md).  A hidden round is slower than an open one: the
 * commitment rides the first PSI flight, and each side learns where its own
 * move landed only when the three-flight exchange finishes.  Participant 1's
 * round therefore opens an exchange later than participant 0's, often with
 * participant 0's flight already in, so the ordinary 600 ms grace would be
 * all participant 1 ever got.  Each deadline here is the ordinary one plus a
 * hidden round's end-to-end time with generous headroom.  Measured from a
 * choice to its answer: 0.62 to 0.85 s on a local devnet relay with the
 * first worker build (npm run duel:fog); then, with sight sets padded to
 * the map's own bound and participant 1 preparing its flight as it
 * chooses, about 0.1 s in headless Chromium over an in-memory relay (npm
 * run psi:worker).  A remote relay adds its round trips, and a phone is
 * slower, so these are deliberately not tightened to the desktop numbers.
 */
export const FOG_TICK_MS = 4500;
export const FOG_FOE_GRACE_MS = 2000;

/**
 * Extra time in the first open round after a hidden stretch closes.  The
 * opening is where the opponent suddenly appears, and it ends on each
 * client only when its audit has replayed every hidden round.  The audit
 * runs on a pool of workers, so the page keeps running meanwhile: a
 * five-round opening took 0.2 to 0.35 s in headless Chromium (it was about
 * 1.2 s for four rounds on one worker padding to the open-field 197).  The
 * two clients still finish at different moments, and the faster one's
 * commitment can be waiting before the slower one has drawn the opponent at
 * all.  This allowance is added to both ordinary deadlines for that round,
 * counted from when the stretch closed on this client.
 */
export const FOG_OPENING_MS = 2500;
