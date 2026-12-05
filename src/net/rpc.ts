/**
 * JSON-RPC 2.0 client for the roguelike GSP.
 *
 * All methods map directly to the RPC stubs defined in
 * ~/Projects/xayaroguelike/rpc-stubs/rog.json.
 */

// --- Response types (match statejson.cpp output) ---

/**
 * A segment's identity: its world coordinate.  There is no id -- a segment
 * IS the cell it occupies, on the wire, in the GSP database and here.  The
 * hub is (0, 0).
 */
export interface SegmentRef {
  x: number;
  y: number;
}

/** Canonical string form of a coordinate, for use as a Map key. */
export function segKey(seg: SegmentRef): string {
  return `${seg.x},${seg.y}`;
}

/** True when two coordinates name the same segment. */
export function sameSeg(a: SegmentRef, b: SegmentRef): boolean {
  return a.x === b.x && a.y === b.y;
}

/** The hub, at the world origin. */
export const HUB: SegmentRef = { x: 0, y: 0 };

export function isHub(seg: SegmentRef): boolean {
  return seg.x === 0 && seg.y === 0;
}

export interface PlayerInfo {
  name: string;
  level: number;
  xp: number;
  gold: number;
  stats: {
    strength: number;
    dexterity: number;
    constitution: number;
    intelligence: number;
  };
  skill_points: number;
  stat_points: number;
  combat_record: {
    kills: number;
    deaths: number;
    visits_completed: number;
  };
  registered_height: number;
  hp: number;
  max_hp: number;
  segment: SegmentRef;
  in_channel: boolean;
  last_discover_height: number;
  effective_stats: {
    attack_power: number;
    defense: number;
    equip_attack: number;
    equip_defense: number;
    strength: number;
    dexterity: number;
    constitution: number;
    intelligence: number;
  };
  inventory: Array<{
    rowid: number;
    item_id: string;
    quantity: number;
    slot: string;
    item_data?: string;
  }>;
  known_spells: string[];
  active_visit:
    { visit_id: number; segment: SegmentRef; entry_direction: string;
      /** The run salt the engine must seed this visit with (ENGINE_BATCH
          item 19).  Absent from an older GSP. */
      run_salt?: string;
      /** What this player's treasure chests derive from (backend
          SPEC_chests.md).  Absent when the run has none. */
      chest_anchor?: string } | null;
}

export interface SegmentSummary {
  x: number;
  y: number;
  discoverer: string;
  depth: number;
  max_players: number;
  created_height: number;
  visit_count: number;
  confirmed: boolean;
}

export interface SegmentInfo {
  x: number;
  y: number;
  discoverer: string;
  seed: string;
  depth: number;
  max_players: number;
  created_height: number;
  confirmed: boolean;
  // Direction of the gate aligned to the neighbour this segment was
  // discovered from ("" = unconstrained). Used to regenerate the same
  // constrained layout the GSP replay uses.
  constraint_dir: string;
  gates: Record<string, { x: number; y: number }>;
  links: Record<string, { to: SegmentRef; to_direction: string }>;
  visits: Array<{
    id: number;
    initiator: string;
    status: string;
    created_height: number;
  }>;
}

export interface VisitSummary {
  id: number;
  segment: SegmentRef;
  initiator: string;
  status: string;
  depth: number;
  max_players: number;
  created_height: number;
  players: number;
  /**
   * Duel lobby fields (backend SPEC_multiplayer_pvp.md section 9): the
   * joiner must see the mode and the stake BEFORE joining.  Optional
   * because an older GSP does not send them; absent reads as a co-op
   * visit with nothing staked.
   */
  mode?: string;
  /**
   * A fog duel (backend SPEC_psi_fog_duels.md section 2): replayed under
   * the hidden-round rules.  Absent on an older GSP, which reads as an
   * open duel.
   */
  fog?: boolean;
  stake?: number;
  /** The least a challenger may put up; the host's own stake when unset. */
  min_stake?: number;
  pot?: number;
  /**
   * Items escrowed on this visit.  A challenger has to see what is in the
   * pot to judge the duel, and the COUNT is what says whether winning
   * would overflow their bag (the GSP refuses such a join). Rowids are
   * deliberately not sent: they are the owner's handle on their own
   * inventory. Absent from an older GSP, which reads as nothing staked.
   */
  staked_items?: Array<{ item_id: string; quantity: number; worth: number }>;
}

/** Full detail of one visit (`getvisitinfo`). */
export interface VisitInfo {
  id: number;
  segment: SegmentRef;
  initiator: string;
  status: string;
  /**
   * "coop" (the default and every visit that predates duels) or "duel":
   * a hostile 1v1 with gold in escrow (backend SPEC_multiplayer_pvp.md).
   * `stake` is what EACH side antes, `pot` the escrow collected so far.
   * Optional because an older GSP does not send them.
   */
  mode?: string;
  /**
   * A fog duel (backend SPEC_psi_fog_duels.md section 2): replayed under
   * the hidden-round rules.  Absent on an older GSP, which reads as an
   * open duel.
   */
  fog?: boolean;
  stake?: number;
  /** The least a challenger may put up; the host's own stake when unset. */
  min_stake?: number;
  pot?: number;
  /**
   * Items escrowed on this visit, while it is live.  Settlement hands them
   * to the winner and clears the escrow, so this is EMPTY afterwards: a
   * client that wants to report what changed hands has to capture it before
   * it settles.  Absent from an older GSP.
   */
  staked_items?: Array<{ item_id: string; quantity: number; worth: number }>;
  created_height: number;
  started_height?: number;
  /** The run salt every client builds this visit with (ENGINE_BATCH item
      19); present once the visit is active.  Absent from an older GSP. */
  run_salt?: string;
  settled_height?: number;
  depth: number;
  seed: string;
  /**
   * In join order, NOT canonical order: that is `joined_at`, then name,
   * over everyone not pending (see canonicalNames in main.ts).
   */
  participants: string[];
  /**
   * Where in the merged log each participant walked in (backend coop spec
   * section 12): 0 from the start, -1 joined a run in progress and still
   * pending the host's next checkpoint.  Absent from an older GSP, which
   * reads as 0 for everyone.
   */
  joined_at?: Record<string, number>;
  /**
   * The gate each participant walks in through, by name.  Players meet by
   * converging on the segment from their own sides, so each has their own
   * entry gate and spawns at it ("" = the centre/ring spawn).
   */
  entry_directions: Record<string, string>;
  /**
   * Each participant's chest anchor (backend SPEC_chests.md section 2), by
   * name, for those who have one.  Absent from an older GSP.
   */
  chest_anchors?: Record<string, string>;
  /** Chests banked at settlement, by name.  Present once settled. */
  chests?: Record<string, Array<{ i: number; x: number; y: number; item: string }>>;
  /**
   * Settlement confirms on file: participant name -> the hash of the
   * first `n` merged-log actions and the block height it was recorded at
   * (a checkpoint, or the whole log at the end).
   */
  confirms: Record<string, { h: string; n: number; height: number }>;
  results?: Array<{
    name: string;
    survived: boolean;
    xp_gained: number;
    gold_gained: number;
    kills: number;
    loot: Array<{ item_id: string; quantity: number }>;
  }>;
}

export interface FullState {
  /**
   * The GSP's rules and banking versions (backend rules.hpp).  A client
   * whose build does not match `rules` EXACTLY would play runs this GSP
   * rejects at settlement, so it must refuse to start one; a `banking`
   * mismatch only means the HUD's projected rewards would be wrong.
   * Optional because a GSP older than the handshake does not send it.
   */
  version?: { rules: number; banking: number };
  /**
   * Per-network feature switches (backend SPEC_chests.md section 7).
   * Absent from an older GSP.
   */
  features?: { chests: boolean; chests_height: number | null;
               vrf_loot: boolean; sealed_trade: boolean };
  players: Array<{
    name: string;
    level: number;
    gold: number;
    kills: number;
    deaths: number;
    visits_completed: number;
    hp: number;
    max_hp: number;
    segment: SegmentRef;
    in_channel: boolean;
  }>;
  segments: SegmentSummary[];
  visits: VisitSummary[];
  dungeon_id?: string;
}

/**
 * The libxayagame `getcurrentstate` envelope — wraps `gamestate` with
 * the block metadata the game loop advanced to.  Exposed so the UI can
 * reason about heights (e.g. discovery cooldown countdowns).
 */
export interface CurrentState {
  state: FullState;
  height: number;
  blockhash: string;
}

// --- RPC client ---

export class RpcClient {
  private nextId = 1;

  constructor(public url: string) {}

  private async call(method: string, params: unknown[]): Promise<unknown> {
    const body = {
      jsonrpc: "2.0",
      method,
      params,
      id: this.nextId++,
    };

    const resp = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      throw new Error(`RPC HTTP ${resp.status}: ${resp.statusText}`);
    }

    const json = await resp.json();

    if (json.error) {
      throw new Error(`RPC error ${json.error.code}: ${json.error.message}`);
    }

    // The framework wraps results:
    //   getcurrentstate → { gamestate, height, blockhash, ... }
    //   custom methods  → { data }
    // Most callers want only the inner payload, but getcurrentstate
    // callers sometimes need the height — use getCurrentStateEnvelope
    // for that.
    const result = json.result;
    if (result && typeof result === "object") {
      if ("gamestate" in result) return result.gamestate;
      if ("data" in result) return result.data;
    }
    return result;
  }

  private async callRaw(method: string, params: unknown[]): Promise<unknown> {
    const body = {
      jsonrpc: "2.0",
      method,
      params,
      id: this.nextId++,
    };

    const resp = await fetch(this.url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });

    if (!resp.ok) {
      throw new Error(`RPC HTTP ${resp.status}: ${resp.statusText}`);
    }

    const json = await resp.json();

    if (json.error) {
      throw new Error(`RPC error ${json.error.code}: ${json.error.message}`);
    }

    return json.result;
  }

  async getcurrentstate(): Promise<FullState> {
    return (await this.call("getcurrentstate", [])) as FullState;
  }

  /** getcurrentstate with block metadata. */
  async getCurrentStateEnvelope(): Promise<CurrentState> {
    const raw = (await this.callRaw("getcurrentstate", [])) as {
      gamestate: FullState;
      height: number;
      blockhash: string;
    };
    return { state: raw.gamestate, height: raw.height, blockhash: raw.blockhash };
  }

  async getplayerinfo(name: string): Promise<PlayerInfo | null> {
    return (await this.call("getplayerinfo", [name])) as PlayerInfo | null;
  }

  async listsegments(): Promise<SegmentSummary[]> {
    return (await this.call("listsegments", [])) as SegmentSummary[];
  }

  async getsegmentinfo(seg: SegmentRef): Promise<SegmentInfo | null> {
    return (await this.call("getsegmentinfo",
                            [seg.x, seg.y])) as SegmentInfo | null;
  }

  async getvisitinfo(visitId: number): Promise<VisitInfo | null> {
    return (await this.call("getvisitinfo", [visitId])) as VisitInfo | null;
  }

  async listvisits(status: string): Promise<VisitSummary[]> {
    return (await this.call("listvisits", [status])) as VisitSummary[];
  }

  async waitforchange(knownBlock: string): Promise<string> {
    return (await this.call("waitforchange", [knownBlock])) as string;
  }
}
