/**
 * Move submission.
 *
 * `MoveClient` exposes the high-level game moves the UI calls. It delegates
 * the actual on-chain submission to a `MoveTransport`, so the same client
 * works whether moves go through the devnet HTTP proxy or (eventually) a
 * browser wallet.
 *
 * Two transports exist:
 *   - ProxyMoveTransport  — active: talks to the devnet move proxy, which
 *     translates HTTP requests into XayaAccounts contract calls.
 *   - WalletMoveTransport — dormant: direct window.ethereum signing for
 *     production. Wired in but not enabled (see walletTransport.ts).
 *
 * `createMoveClient` selects the transport from MOVE_TRANSPORT in config.
 */

import { SegmentRef } from "./rpc.js";

import { GAME_ID, MOVE_TRANSPORT } from "../config.js";
import { WalletMoveTransport } from "./walletTransport.js";

/**
 * A settled run attached to a move that walks through a gate (`gw`, and
 * the co-op `v`/`j`): the claimed outcome plus the replay proof.
 */
export interface Settlement {
  results: { survived: boolean; xp: number; gold: number; kills: number };
  actions: object[] | string;
}

/** The on-chain submission primitives a MoveClient is built on. */
export interface MoveTransport {
  /** Register a Xaya name for the player. */
  register(name: string): Promise<void>;
  /** Submit a game move under GAME_ID for the given name. */
  submitMove(name: string, gameMove: object): Promise<void>;
  /** Advance the chain. No-op on networks that mine their own blocks. */
  mine(blocks?: number): Promise<void>;
  /** Whether the transport is reachable/available. */
  ping(): Promise<boolean>;
}

export class MoveClient {
  constructor(private transport: MoveTransport) {}

  /** Check if the underlying transport is reachable. */
  ping(): Promise<boolean> {
    return this.transport.ping();
  }

  // --- Convenience methods for specific game moves ---

  async registerPlayer(name: string): Promise<void> {
    await this.transport.register(name);
    await this.transport.submitMove(name, { r: {} });
    await this.transport.mine();
  }

  async discover(name: string, depth: number, dir: string): Promise<void> {
    await this.transport.submitMove(name, { d: { depth, dir } });
    await this.transport.mine();
  }

  async travel(name: string, dir: string): Promise<void> {
    await this.transport.submitMove(name, { t: { dir } });
    await this.transport.mine();
  }

  async enterChannel(name: string, seg: SegmentRef): Promise<void> {
    await this.transport.submitMove(name, { ec: { x: seg.x, y: seg.y } });
    await this.transport.mine();
  }

  async exitChannel(
    name: string,
    visitId: number,
    results: { survived: boolean; xp: number; gold: number; kills: number },
    actions: object[] | string,
  ): Promise<void> {
    await this.transport.submitMove(name, { xc: { id: visitId, results, actions } });
    await this.transport.mine();
  }

  async useItem(name: string, itemId: string): Promise<void> {
    await this.transport.submitMove(name, { ui: { item: itemId } });
    await this.transport.mine();
  }

  async equip(name: string, rowid: number, slot: string): Promise<void> {
    await this.transport.submitMove(name, { eq: { rowid, slot } });
    await this.transport.mine();
  }

  async unequip(name: string, rowid: number): Promise<void> {
    await this.transport.submitMove(name, { uq: { rowid } });
    await this.transport.mine();
  }

  /** Permanently destroys a bag item. */
  async discard(name: string, rowid: number): Promise<void> {
    await this.transport.submitMove(name, { di: { rowid } });
    await this.transport.mine();
  }

  /**
   * Atomic gate-walk: optionally settles the current dungeon and
   * transits into the neighbour in `dir` (discovering it first if
   * unexplored), entering its channel in the same on-chain move.
   *
   * From a channel, pass either a `settlement` (a played run, settles
   * rewards) or `transit: true` (a free, no-reward pass — allowed by the
   * GSP only out of a confirmed segment). From the hub/overworld, pass
   * neither.
   */
  async gateWalk(
    name: string,
    dir: string,
    settlement?: Settlement,
    transit = false,
  ): Promise<void> {
    const op: { dir: string; settlement?: object; transit?: boolean } = { dir };
    if (settlement) op.settlement = settlement;
    else if (transit) op.transit = true;
    await this.transport.submitMove(name, { gw: op });
    await this.transport.mine();
  }

  async allocateStat(name: string, stat: string): Promise<void> {
    await this.transport.submitMove(name, { as: { stat } });
    await this.transport.mine();
  }

  // --- Multiplayer visits (backend docs/SPEC_multiplayer_coop.md) ---

  /**
   * Open a co-op visit on the confirmed segment through one of your own
   * gates: hosting is a gate-walk that waits.  From inside a run pass the
   * settlement for that run (a survived exit through gate `dir`), which
   * settles it and leaves you standing where you are with the door open;
   * from the hub or a segment you are standing in, pass nothing.
   */
  async visit(name: string, dir: string, settlement?: Settlement,
              duel?: { stake: number; minStake?: number;
                       stakeItems?: number[]; fog?: boolean }): Promise<void> {
    const op: {
      dir: string; settlement?: Settlement; mode?: string;
      stake?: number; min_stake?: number; stake_items?: number[];
      fog?: boolean;
    } = { dir };
    if (settlement) op.settlement = settlement;
    // Absent `mode` is a co-op run, exactly as before duels existed; the
    // GSP rejects a stake outside a duel, so both travel together or
    // neither does.  `min_stake` is the least a challenger may put up:
    // omitted means "match me", which is what every duel did before stakes
    // could differ.
    if (duel) {
      op.mode = "duel";
      op.stake = duel.stake;
      if (duel.minStake !== undefined) op.min_stake = duel.minStake;
      // Bag rows put up alongside (or instead of) the gold.  Worth is
      // ItemDef.value times quantity and counts toward the floor, so a
      // player with no gold can still stake something real.  Omitted
      // entirely when nothing is picked, which is every move that
      // existed before item stakes.
      if (duel.stakeItems && duel.stakeItems.length > 0) {
        op.stake_items = duel.stakeItems;
      }
      // A fog duel (backend SPEC_psi_fog_duels.md).  Sent only when asked
      // for, so every other duel's move is byte-identical to before.
      if (duel.fog) op.fog = true;
    }
    await this.transport.submitMove(name, { v: op });
    await this.transport.mine();
  }

  /**
   * Join an open visit through one of your own gates; `dir` must lead to
   * that visit's segment.  The visit activates when it reaches max_players.
   */
  async join(name: string, visitId: number, dir: string,
             settlement?: Settlement, stake?: number,
             stakeItems?: number[]): Promise<void> {
    const op: {
      id: number; dir: string; settlement?: Settlement; stake?: number;
      stake_items?: number[];
    } = { id: visitId, dir };
    if (settlement) op.settlement = settlement;
    // What THIS joiner puts up, which need not equal the host's stake; it
    // must clear the visit's min_stake.  Omitted means match the host.
    if (stake !== undefined) op.stake = stake;
    if (stakeItems && stakeItems.length > 0) op.stake_items = stakeItems;
    await this.transport.submitMove(name, { j: op });
    await this.transport.mine();
  }

  /** Leave an open (not yet active) visit.  The initiator cannot leave. */
  async leave(name: string, visitId: number): Promise<void> {
    await this.transport.submitMove(name, { lv: { id: visitId } });
    await this.transport.mine();
  }

  /**
   * Consent to the first `n` actions of the merged log (spec sections 7
   * and 11): a periodic checkpoint, or the whole log at the end.  `hash`
   * is settleLogHash of exactly those actions.
   */
  async settleConfirm(
    name: string, visitId: number, hash: string, n: number,
  ): Promise<void> {
    await this.transport.submitMove(name, { sc: { id: visitId, h: hash, n } });
    await this.transport.mine();
  }

  /**
   * Settle a multiplayer visit with every participant's claims and the
   * merged action log.  Executes only once every OTHER participant's
   * confirm for this log is on chain.  With `soloFrom`, an abandonment
   * settle (spec section 11): the first `soloFrom` actions are the
   * partner's last (stale) checkpoint and the rest the submitter's own
   * solo continuation.
   */
  async settle(
    name: string, visitId: number, results: object[], actions: object[] | string,
    soloFrom?: number,
  ): Promise<void> {
    const s: { id: number; results: object[]; actions: object[] | string; solo_from?: number } =
      { id: visitId, results, actions };
    if (soloFrom !== undefined) s.solo_from = soloFrom;
    await this.transport.submitMove(name, { s });
    await this.transport.mine();
  }
}

/* ========== TEMPORARY DEMO AUTH: claim tokens ==========================
 * NOT real authentication. The devnet proxy still signs every move with one
 * shared dev key, so this only stops casual name impersonation: on register
 * the proxy issues a random claim token for the name, we stash it in
 * localStorage, and send it with every move so only this browser can act as
 * that name for the sandbox session.
 *
 * The real ownership model is per-player wallet signing (MetaMask /
 * WalletMoveTransport). REMOVE this claim-token plumbing before any
 * production / real-stakes deployment; do NOT rely on it for security.
 * Future Claude agents: leave this comment and the claim-token code in
 * place. Do not delete it unless the human owner explicitly asks.
 * ===================================================================== */
function claimKey(name: string): string {
  return `rog:claim:${name}`;
}
export function loadClaim(name: string): string {
  try {
    return localStorage.getItem(claimKey(name)) ?? "";
  } catch {
    return "";
  }
}
function storeClaim(name: string, token: string): void {
  try {
    localStorage.setItem(claimKey(name), token);
  } catch {
    /* ignore (private mode / no storage) */
  }
}
/* ========== end TEMPORARY DEMO AUTH ================================== */

/**
 * Talks to the devnet move proxy (devnet/frontend_devnet.py), which
 * translates simple HTTP requests into XayaAccounts contract calls so the
 * browser needs no ABI encoding or wallet signing.
 */
export class ProxyMoveTransport implements MoveTransport {
  constructor(public proxyUrl: string) {}

  async register(name: string): Promise<void> {
    // TEMPORARY DEMO AUTH (see claim-token block above): capture the token
    // the proxy mints for this name and stash it for later moves.
    const resp = (await this.send({
      action: "register",
      name,
      token: loadClaim(name),
    })) as { token?: string };
    if (resp && typeof resp.token === "string" && resp.token) {
      storeClaim(name, resp.token);
    }
  }

  async submitMove(name: string, gameMove: object): Promise<void> {
    // TEMPORARY DEMO AUTH: prove ownership of `name` with its claim token.
    await this.send({
      action: "move",
      name,
      game: GAME_ID,
      data: gameMove,
      token: loadClaim(name),
    });
  }

  async mine(blocks: number = 1): Promise<void> {
    await this.send({ action: "mine", blocks });
  }

  async ping(): Promise<boolean> {
    try {
      const resp = await fetch(this.proxyUrl + "/ping", { method: "GET" });
      return resp.ok;
    } catch {
      return false;
    }
  }

  private async send(body: object): Promise<unknown> {
    const resp = await fetch(this.proxyUrl, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      const text = await resp.text();
      throw new Error(`Proxy error ${resp.status}: ${text}`);
    }

    return resp.json();
  }
}

/**
 * Builds a MoveClient with the transport selected by MOVE_TRANSPORT.
 * Defaults to the proxy; the wallet path is wired in but inactive.
 */
export function createMoveClient(opts: { proxyUrl: string }): MoveClient {
  switch (MOVE_TRANSPORT) {
    case "wallet":
      return new MoveClient(new WalletMoveTransport());
    case "proxy":
    default:
      return new MoveClient(new ProxyMoveTransport(opts.proxyUrl));
  }
}
