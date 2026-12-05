/**
 * Dungeon game session — TS port of dungeongame.cpp.
 *
 * The engine holds N participants (docs/SPEC_multiplayer_coop.md in the
 * backend repo): rounds of one action per active participant in canonical
 * order, then one monster pass.  The long-standing single-player surface
 * (playerX, playerHp, processAction(action), ...) is preserved as a view of
 * participant 0, and with one participant every code path degenerates to
 * the original solo behaviour byte-for-byte (this is consensus: settled
 * solo runs re-verify against the C++ twin of this class).
 */

import { MT19937 } from "./rng.js";
import { hashSeedSync, sha256Hex } from "./hash.js";
import { Dungeon, Gate, Tile, WIDTH, HEIGHT } from "./dungeon.js";
import { Monster, spawnMonsters, baseMonsterCount, scaledMonsterCount }
  from "./monsters.js";
import { PlayerStats, playerAttackMonster, monsterAttackPlayer,
         playerAttackPlayer } from "./combat.js";
import { lookupItem, getSpawnableItems } from "./items.js";

export interface GroundItem {
  x: number;
  y: number;
  itemId: string;
  quantity: number;
}

export interface CollectedItem {
  itemId: string;
  quantity: number;
}

/**
 * An already-settled inventory item known at run start (bag + equipped),
 * mirroring the on-chain `inventory` rows.  Only these items can be
 * equipped/unequipped mid-run; this-run pickups (`loot`/`collected`) cannot.
 */
export interface EntryInvItem {
  rowid: number;
  itemId: string;
  slot: string;
}

/** A gear item currently occupying an equipment slot. */
export interface EquippedItem {
  rowid: number;
  itemId: string;
}

/** A settled item sitting in the bag, available to equip mid-run. */
export interface BagItem {
  rowid: number;
  itemId: string;
}

export type ActionType =
  "move" | "pickup" | "use" | "gate" | "wait" | "equip" | "unequip"
  /** Duel only: the round protocol entries (SPEC_multiplayer_pvp.md §2). */
  | "commit" | "reveal"
  /** Walk up to TRAVEL_MAX_STEPS tiles in (dx, dy) (pvp spec §2e). */
  | "travel";

/**
 * Walking steps between consecutive duel participants' spawns, measured
 * from their entry anchor (pvp spec §2d): 0, 8, 16, ...  Mirrors
 * DungeonGame::DUEL_SPAWN_SPACING.
 */
export const DUEL_SPAWN_SPACING = 8;

/**
 * The travel action (pvp spec §2e): at most this many steps in one action,
 * stopping early when a monster, or in a duel an opponent, is within
 * TRAVEL_VIEW_RADIUS (Euclidean, compared squared) with line of sight.
 * Mirrors DungeonGame::TRAVEL_MAX_STEPS / TRAVEL_VIEW_RADIUS.
 */
export const TRAVEL_MAX_STEPS = 8;
export const TRAVEL_VIEW_RADIUS = 8;

/**
 * How far a duellist sees in a fog duel (SPEC_psi_fog_duels.md section 2),
 * Euclidean and compared squared.  Consensus: the round mode, the
 * hidden-round contact cut and the fog spawn rule all read it, and the
 * client's PSI padding size follows from it.  Mirrors
 * DungeonGame::SIGHT_RADIUS.
 */
export const SIGHT_RADIUS = 8;

export interface GameAction {
  type: ActionType;
  dx?: number;
  dy?: number;
  itemId?: string;
  /** Inventory rowid for equip/unequip. */
  rowid?: number;
  /** Target equipment slot for equip. */
  slot?: string;
  /** Lowercase hex payload: the 64-char commitment for "commit", the
      32-char (16-byte) salt for "reveal". */
  hex?: string;
}

/**
 * Co-op (the default: every existing visit, and every solo run) or a
 * hostile 1v1 duel.  Duel mode is the ONLY thing that enables the
 * commit/reveal round protocol, the per-round reseed and player-vs-player
 * attacks, so a co-op replay takes none of those paths and stays
 * byte-identical.  Mirrors DungeonGame::Mode.
 */
export type DuelMode = "coop" | "duel";

/** Where a duel round stands (spec §2).  Co-op is always in "act". */
export type RoundPhase = "commit" | "reveal" | "act";

/**
 * The canonical encoding of one action WITHOUT the leading participant
 * index: "move 1 0", "use health_potion", "wait", "commit <h>", ...
 * The settlement consent hash prefixes the index (canonicalActionLine in
 * settle.ts) and a duel commitment binds exactly this string, so the two
 * encodings can never drift apart.  Mirrors CanonicalActionBody.
 */
export function canonicalActionBody(a: GameAction): string {
  switch (a.type) {
    case "move":    return `move ${a.dx ?? 0} ${a.dy ?? 0}`;
    case "pickup":  return "pickup";
    case "use":     return `use ${a.itemId ?? ""}`;
    case "gate":    return "gate";
    case "wait":    return "wait";
    case "equip":   return `equip ${a.rowid ?? 0} ${a.slot ?? ""}`;
    case "unequip": return `unequip ${a.rowid ?? 0}`;
    case "commit":  return `commit ${a.hex ?? ""}`;
    case "reveal":  return `reveal ${a.hex ?? ""}`;
    case "travel":  return `travel ${a.dx ?? 0} ${a.dy ?? 0}`;
  }
}

/**
 * The preimage a duel commitment covers (spec §2):
 *
 *   "rog-duel-commit-v1\n" || visitId || "\n" || round || "\n"
 *   || participant || "\n" || canonical(action) || "\n" || hex(salt)
 *
 * Binding the visit and the round means a commitment can never be replayed
 * into another duel or another round of the same one.  Mirrors
 * DuelCommitPreimage.
 */
export function duelCommitPreimage(visitId: number, round: number,
                                    participant: number, action: GameAction,
                                    saltHex: string): string {
  return "rog-duel-commit-v1\n"
       + `${visitId}\n${round}\n${participant}\n`
       + canonicalActionBody(action) + "\n" + saltHex;
}

/** SHA-256 hex of duelCommitPreimage: what a "commit" entry carries. */
export function duelCommitHash(visitId: number, round: number,
                                participant: number, action: GameAction,
                                saltHex: string): string {
  return sha256Hex(
    duelCommitPreimage(visitId, round, participant, action, saltHex));
}

/** True iff `h` is exactly `len` lowercase hex digits. */
function isLowerHex(h: string, len: number): boolean {
  if (h.length !== len) return false;
  for (const c of h) {
    const ok = (c >= "0" && c <= "9") || (c >= "a" && c <= "f");
    if (!ok) return false;
  }
  return true;
}

/**
 * One entry of a multiplayer merged action log: which participant
 * (canonical index) performed the action.  Mirrors C++ LoggedAction.
 */
export interface LoggedAction {
  actor: number;
  action: GameAction;
}

/**
 * Everything one participant carries into a run.  `stats` arrive ALREADY
 * effective (base + entry-equipped bonuses).  Mirrors C++ PlayerSetup.
 */
export interface PlayerSetup {
  stats: PlayerStats;
  hp: number;
  maxHp: number;
  potions?: CollectedItem[];
  inventory?: EntryInvItem[];
  /** Entry gate direction ("" = spawn at the room centre / ring). */
  entryDir?: string;
  /**
   * Merged-log position at which this participant walks in (co-op join in
   * progress, backend SPEC_multiplayer_coop.md section 12).  0 or absent =
   * present from the start.  A positive value leaves them pending, off the
   * board, until the log reaches exactly that length.  Duels never set it.
   * Mirrors C++ PlayerSetup::joinAt.
   */
  joinAt?: number;
  /** Display name for messages (not part of consensus). */
  name?: string;
}

/**
 * Per-participant state.  `loot` holds this-run pickups plus carried
 * potions (never equippable); `bag` is the banked un-equipped inventory
 * carried in.  Mirrors C++ PlayerState.
 */
export interface PlayerState {
  x: number;
  y: number;
  hp: number;
  maxHp: number;
  stats: PlayerStats;
  equipped: Map<string, EquippedItem>;
  bag: BagItem[];
  totalXp: number;
  totalGold: number;
  totalKills: number;
  /**
   * Total damage dealt to monsters, capped at each target's remaining HP
   * (spec section 5): the basis of the pro-rata pool split at settlement.
   */
  damageDealt: number;
  loot: CollectedItem[];
  /**
   * Items picked up during this run, tracked separately from `loot`
   * (which is seeded with carried potions and decremented as they are
   * drunk).  Display-only; not part of determinism.
   */
  collected: CollectedItem[];
  dead: boolean;
  exited: boolean;
  /**
   * Marked absent by an abandonment settle (spec section 11): inactive
   * from that point on, banked as a forfeit.
   */
  absent: boolean;
  /**
   * Joined a run in progress and not yet walked in (spec section 12):
   * inactive, off the board, until the log reaches `joinAt`.
   */
  pending: boolean;
  joinAt: number;
  /** Kept for the late placement of a pending participant. */
  entryDir: string;
  /** Where this participant walked in (gate mouth or first room centre),
      before any ring scan or duel spacing.  A co-op run clears its spawn
      around these (ENGINE_BATCH item 18). */
  anchorX: number;
  anchorY: number;
  /** Direction of the exit gate, or "". */
  exitGate: string;
  /** Display name for messages. */
  name: string;
  /**
   * Damage dealt to other participants (duels only).  Deliberately NOT
   * part of `damageDealt`: the co-op pools split by damage dealt to
   * MONSTERS (pvp spec §8).
   */
  pvpDamage: number;
  /**
   * 1-based order of death within the run, 0 while alive.  The duel
   * tie-break when a monster pass kills both duellists needs to know who
   * died later (pvp spec §5).
   */
  deathSeq: number;
  /**
   * Every tile this participant has stood on while active, row-major
   * (backend SPEC_chests.md section 5): a chest is opened by standing on
   * it.  Solo and co-op only.  Reads positions, draws nothing.  Mirrors
   * PlayerState.visited; null until first marked.
   */
  visited: Uint8Array | null;
}

/** maxHp = BASE_HP + effectiveConstitution*HP_PER_CON (must match items.cpp). */
const BASE_HP = 50;
const HP_PER_CON = 5;

export interface GameMessage {
  text: string;
  type: "combat" | "pickup" | "info" | "warning";
}

function newPlayerState(name: string): PlayerState {
  return {
    x: 0, y: 0, hp: 0, maxHp: 0,
    stats: {
      level: 1, strength: 0, dexterity: 0, constitution: 0, intelligence: 0,
      equipAttack: 0, equipDefense: 0,
    },
    equipped: new Map(), bag: [],
    totalXp: 0, totalGold: 0, totalKills: 0, damageDealt: 0,
    loot: [], collected: [],
    dead: false, exited: false, absent: false,
    pending: false, joinAt: 0, entryDir: "", anchorX: 0, anchorY: 0, exitGate: "",
    name,
    pvpDamage: 0, deathSeq: 0,
    visited: null,
  };
}

/**
 * The tile a participant who walks in through `entryDir` is anchored at
 * before any ring scan or duel spacing moves them: one tile inside that
 * gate, or the first room's centre for "" (or a direction the map has no
 * gate for).  A function of the map alone, so a late joiner's chests are
 * known before they walk in.  Mirrors EntryPoint in dungeongame.cpp.
 */
export function entryPoint(dungeon: Dungeon, entryDir: string): [number, number] {
  if (entryDir) {
    const gate = dungeon.gates.find(g => g.direction === entryDir);
    if (gate) {
      let cx = gate.x, cy = gate.y;
      if (entryDir === "north") cy += 1;
      else if (entryDir === "south") cy -= 1;
      else if (entryDir === "east") cx -= 1;
      else if (entryDir === "west") cx += 1;
      return [cx, cy];
    }
  }
  if (dungeon.rooms.length > 0) {
    const r = dungeon.rooms[0];
    return [r.x + Math.floor(r.width / 2), r.y + Math.floor(r.height / 2)];
  }
  return [Math.floor(WIDTH / 2), Math.floor(HEIGHT / 2)];
}

export class DungeonSession {
  dungeon!: Dungeon;
  rng!: MT19937;

  /** Participants in canonical order (index = canonical index). */
  players: PlayerState[] = [];

  /** Next participant expected to act (round structure, spec section 2). */
  curTurn: number = 0;

  monsters: Monster[] = [];
  groundItems: GroundItem[] = [];

  turnCount: number = 0;

  /**
   * Run-level kill-reward pools (spec sections 5/5a).  XP accrues here for
   * every kill in addition to the killer's own counter; monster gold drops
   * accrue here instead of the floor ONLY with more than one participant
   * (solo keeps floor drops: solo replay must stay byte-identical).
   */
  xpPool: number = 0;
  killGoldPool: number = 0;

  gameOver: boolean = false;
  depth: number = 0;

  messages: GameMessage[] = [];

  /** Action log for replay verification proof (solo view, no actor). */
  actionLog: GameAction[] = [];

  /** Same history with actor indices (multiplayer merged log). */
  mergedLog: LoggedAction[] = [];

  /* ---- Duel state (all inert in "coop" mode) ------------------------- */

  mode: DuelMode = "coop";

  /**
   * The visit this duel belongs to; bound into every commitment so a
   * commit can never be replayed into another duel.
   */
  duelVisitId: number = 0;

  /** Step of the current round's commit/reveal/apply protocol. */
  phase: RoundPhase = "act";

  /** 0-based round counter, the `t` of the commitment and the reseed. */
  roundIndex: number = 0;

  /** This round's commitments and revealed salts, per participant
      ("" = not supplied this round). */
  roundCommits: string[] = [];
  roundSalts: string[] = [];

  /** Deaths so far, for PlayerState.deathSeq. */
  private deathCounter: number = 0;

  /* ---- Fog duel state (all inert unless `fog`) ------------------------- */

  /**
   * A fog duel (SPEC_psi_fog_duels.md): a duel with a clean arena, in which
   * a round that starts with the duellists out of sight of each other is
   * played hidden.  Fixed for the run.
   */
  fog: boolean = false;

  /**
   * Whether the current round is hidden (fog spec section 2): decided from
   * the positions at the start of the round, never declared.
   */
  roundHidden: boolean = false;

  /** A hidden round's movement actions, held back until both are in so
      they can be walked in lockstep (fog spec section 3b). */
  private hiddenMoves: GameAction[] = [{ type: "wait" }];
  private hiddenPending: boolean[] = [false];
  /** Where each participant stood when the current duel round opened
      (ENGINE_BATCH item 17).  A bump is judged against these. */
  private roundOpenX: number[] = [];
  private roundOpenY: number[] = [];

  /**
   * The decided duel winner's canonical index, or -1 while undecided.
   * Latched the first time at most one participant is active, so a
   * concession settles the duel on the spot and nothing later can
   * overturn it.
   */
  duelWinner: number = -1;

  isDuel(): boolean { return this.mode === "duel"; }

  /* Fog duel accessors (SPEC_psi_fog_duels.md).  Mirror IsFog and
     IsRoundHidden. */
  isFog(): boolean { return this.fog; }
  isRoundHidden(): boolean { return this.roundHidden; }

  /**
   * Single-player constructor (original API, byte-identical behaviour):
   * builds one participant and delegates to the shared initialiser.
   */
  constructor(seed: string, depth: number, stats: PlayerStats,
              hp: number, maxHp: number, startingPotions: CollectedItem[] = [],
              constraints: Gate[] = [], entryDirection: string = "",
              entryInventory: EntryInvItem[] = [], runSalt: string = "") {
    this.init(seed, depth, [{
      stats, hp, maxHp, potions: startingPotions, inventory: entryInventory,
      entryDir: entryDirection,
    }], constraints, runSalt);
  }

  /**
   * Creates a session with N participants in canonical order.  Mirrors
   * DungeonGame::CreateMulti.
   */
  static createMulti(seed: string, depth: number, setups: PlayerSetup[],
                     constraints: Gate[] = [],
                     runSalt: string = ""): DungeonSession {
    return DungeonSession.build(seed, depth, setups, constraints, "coop",
                                false, runSalt);
  }

  /** createMulti and createDuel: the mode is needed before placement. */
  private static build(seed: string, depth: number, setups: PlayerSetup[],
                       constraints: Gate[], mode: DuelMode,
                       fog: boolean = false,
                       runSalt: string = ""): DungeonSession {
    const s: DungeonSession = Object.create(DungeonSession.prototype);
    s.players = [];
    s.curTurn = 0;
    s.monsters = [];
    s.groundItems = [];
    s.turnCount = 0;
    s.xpPool = 0;
    s.killGoldPool = 0;
    s.gameOver = false;
    s.messages = [];
    s.actionLog = [];
    s.mergedLog = [];
    // Object.create bypasses the class field initialisers, so every field
    // has to be set here by hand -- including the duel ones, which are
    // inert in co-op but must not be left undefined (an undefined
    // duelWinner reads as "already decided" and stops the duel ever
    // ending).
    // Set before placement: a duel places its participants differently,
    // and a fog duel differently again.
    s.mode = mode;
    s.fog = fog;
    s.roundHidden = false;
    s.duelVisitId = 0;
    s.phase = "act";
    s.roundIndex = 0;
    s.deathCounter = 0;
    s.duelWinner = -1;
    s.init(seed, depth, setups, constraints, runSalt);
    return s;
  }

  /**
   * Replays a merged multiplayer log on a fresh session.  Stops at the
   * first invalid action (including a wrong-turn actor), like the GSP.
   * Mirrors DungeonGame::ReplayMulti.
   */
  static replayMulti(seed: string, depth: number, setups: PlayerSetup[],
                     log: LoggedAction[], constraints: Gate[] = [],
                     runSalt: string = ""): DungeonSession {
    const s = DungeonSession.createMulti(seed, depth, setups, constraints,
                                         runSalt);
    for (const la of log)
      if (!s.processActionBy(la.actor, la.action)) break;
    return s;
  }

  /**
   * Creates a hostile duel between the participants
   * (SPEC_multiplayer_pvp.md).  `visitId` is bound into every commitment,
   * so a commit made in one duel can never be replayed into another.  The
   * dungeon, its monsters and its items are generated exactly as for a
   * co-op run on the same segment -- the arena stays lively (spec §8) --
   * and the run opens in the commit phase of round 0.  With `fog` set
   * (SPEC_psi_fog_duels.md) the arena is cleared and the duellists spawn
   * out of sight (build).  Mirrors DungeonGame::CreateDuel.
   */
  static createDuel(seed: string, depth: number, setups: PlayerSetup[],
                    visitId: number, constraints: Gate[] = [],
                    fog: boolean = false,
                    runSalt: string = ""): DungeonSession {
    const s = DungeonSession.build(seed, depth, setups, constraints, "duel",
                                   fog, runSalt);
    s.duelVisitId = visitId;
    s.phase = "commit";
    s.roundIndex = 0;
    s.beginRound();
    return s;
  }

  /**
   * Replays a duel's merged log (commit, reveal and action entries) on a
   * fresh session.  Stops at the first entry that breaks the round
   * protocol, opens a commitment incorrectly, or is out of turn.
   * Mirrors DungeonGame::ReplayDuel.
   */
  static replayDuel(seed: string, depth: number, setups: PlayerSetup[],
                    visitId: number, log: LoggedAction[],
                    constraints: Gate[] = [],
                    fog: boolean = false,
                    runSalt: string = ""): DungeonSession {
    const s = DungeonSession.createDuel(seed, depth, setups, visitId,
                                        constraints, fog, runSalt);
    for (const la of log)
      if (!s.processActionBy(la.actor, la.action)) break;
    return s;
  }

  private init(seed: string, depth: number, setups: PlayerSetup[],
               constraints: Gate[], runSalt: string = ""): void {
    this.depth = depth;
    this.players = [];
    this.roundCommits = new Array<string>(setups.length).fill("");
    this.roundSalts = new Array<string>(setups.length).fill("");
    this.hiddenMoves = [];
    for (let i = 0; i < setups.length; i++) this.hiddenMoves.push({ type: "wait" });
    this.hiddenPending = new Array<boolean>(setups.length).fill(false);

    for (let i = 0; i < setups.length; i++) {
      const su = setups[i];
      const p = newPlayerState(su.name ?? (setups.length > 1 ? `P${i}` : ""));
      p.stats = su.stats;
      p.hp = su.hp;
      p.maxHp = su.maxHp;

      // Seed the settled loadout from the on-chain inventory (ORDER BY rowid
      // asc on the caller side).  `stats` arrives ALREADY effective (base +
      // entry-equipped); equip/unequip mutate it by deltas, never re-derived.
      for (const e of su.inventory ?? []) {
        if (e.slot === "bag") p.bag.push({ rowid: e.rowid, itemId: e.itemId });
        else p.equipped.set(e.slot, { rowid: e.rowid, itemId: e.itemId });
      }
      this.players.push(p);
    }

    this.turnCount = 0;
    this.gameOver = false;
    this.curTurn = 0;

    // Seed the RNG — must match C++ dungeongame.cpp.
    // A visit's run salt (ENGINE_BATCH item 19, `run_salt` from the GSP)
    // reseeds the monsters and floor loot; the map keeps its own stream.
    // Mirrors DungeonGame::Build.
    let gameSeed = seed + ":game:" + depth;
    if (runSalt !== "") gameSeed += ":" + runSalt;
    this.rng = new MT19937(hashSeedSync(gameSeed));

    // Generate dungeon.  When the segment was discovered with a gate
    // aligned to its neighbour, regenerate with that same constraint so the
    // layout matches the GSP replay byte-for-byte.
    this.dungeon = Dungeon.generate(seed, depth, constraints);

    // Place the participants in canonical order (draws no RNG).  One who
    // joins the run in progress (co-op only, spec section 12) is pending:
    // off the board, and placed only when the log reaches their join
    // index.  Their coordinates are parked off the map so no placement or
    // clearance below can see them.
    for (let i = 0; i < setups.length; i++) {
      const p = this.players[i];
      p.entryDir = setups[i].entryDir ?? "";
      const joinAt = setups[i].joinAt ?? 0;
      if (this.mode === "coop" && joinAt > 0) {
        p.pending = true;
        p.joinAt = joinAt;
        p.x = -1;
        p.y = -1;
        continue;
      }
      this.placePlayer(i, p.entryDir);
    }

    // A fog duel is fought in a clean arena: no monsters and no ground
    // items (fog spec section 2).  Either would make one client's world
    // depend on where the hidden opponent is.  Skipping the spawns moves the
    // RNG stream, which is harmless because a duel reseeds before every
    // round's actions.
    this.monsters = [];
    this.groundItems = [];
    if (!this.fog) {
      // Spawn monsters (must match C++ order).  A co-op run spawns for
      // the participants who walk in at the start, +50% per extra one
      // (ENGINE_BATCH item 18); later arrivals bring their own share
      // (spawnReinforcements).  A duel keeps the solo population.
      let present = 0;
      for (const p of this.players) if (!p.pending) present++;
      const count = this.mode === "coop"
        ? scaledMonsterCount(depth, present) : baseMonsterCount(depth);
      this.monsters = spawnMonsters(this.dungeon, depth, this.rng, count);
      // Remove any monster that spawned on or near where a participant
      // walked in: in co-op the entry spot, so a party at one gate clears
      // one patch; in a duel the tile they actually stand on.
      const byAnchor = this.mode === "coop";
      this.monsters = this.monsters.filter(m => {
        for (const p of this.players) {
          if (p.pending) continue;
          const px = byAnchor ? p.anchorX : p.x;
          const py = byAnchor ? p.anchorY : p.y;
          if (Math.abs(m.x - px) + Math.abs(m.y - py) < 5) return false;
        }
        return true;
      });

      // Spawn ground items.
      this.spawnGroundItems();
    }

    // Each participant's starting potions go into their session loot.
    for (let i = 0; i < setups.length; i++)
      for (const pot of setups[i].potions ?? [])
        if (pot.quantity > 0) this.players[i].loot.push({ ...pot });

    // Where everyone walked in counts as stood on (chests; solo and co-op
    // only, markVisited ignores a duel).
    this.markAllVisited();

    this.addMessage("You enter the dungeon. Depth " + depth + ".", "info");
  }

  /**
   * Places participant i on entry (spec section 2a): gate spawn, or a
   * deterministic ring scan around the first room's centre.  Draws no RNG.
   * `late` is a join in progress: every active participant and every
   * living monster is then in the way, not only the participants placed
   * before i.  Mirrors DungeonGame::PlacePlayer.
   */
  private placePlayer(i: number, entryDir: string, late = false): void {
    const p = this.players[i];

    const taken = (x: number, y: number): boolean => {
      if (late) {
        for (let j = 0; j < this.players.length; j++)
          if (j !== i && this.isActive(j)
              && this.players[j].x === x && this.players[j].y === y)
            return true;
        for (const m of this.monsters)
          if (m.alive && m.x === x && m.y === y) return true;
        return false;
      }
      for (let j = 0; j < i; j++)
        if (this.players[j].x === x && this.players[j].y === y) return true;
      return false;
    };

    // Gate entry: the tile one step inward from that gate; otherwise the
    // first room's centre (entryPoint).
    const [cx, cy] = entryPoint(this.dungeon, entryDir);

    this.players[i].anchorX = cx;
    this.players[i].anchorY = cy;

    // A duel spaces its participants out along the way in (pvp spec §2d):
    // participant i stands DUEL_SPAWN_SPACING * i walking steps from its
    // anchor, so the duellists still arrive where they walked in but do
    // not start in contact.  Co-op never takes this path, and neither does
    // participant 0, whose spot is exactly the co-op one.
    if (this.mode === "duel" && i > 0
        && this.placeAlongWayIn(i, cx, cy, DUEL_SPAWN_SPACING * i))
      return;

    // The first participant to claim this spot takes it: for a gate entry
    // that is the gate mouth (solo behaviour, byte-identical, deliberately
    // without a wall check so an existing settled run cannot change its
    // spawn), for a centre entry the room centre.
    if (!taken(cx, cy)) {
      p.x = cx;
      p.y = cy;
      return;
    }

    // Contested: a later participant scans outward in a deterministic ring
    // order (spec section 2a): radius 1, 2, ... with dy-major, dx-minor
    // iteration, first in-bounds non-wall tile not already occupied.  Draws
    // no RNG.  Two participants who entered through the SAME gate land here,
    // as do later participants sharing the room centre.
    for (let r = 1; r < Math.max(WIDTH, HEIGHT); r++) {
      for (let dy = -r; dy <= r; dy++) {
        for (let dx = -r; dx <= r; dx++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
          if (this.dungeon.getTile(nx, ny) === Tile.Wall) continue;
          if (taken(nx, ny)) continue;
          p.x = nx;
          p.y = ny;
          return;
        }
      }
    }

    // Unreachable in practice; keep the anchor as a last resort.
    p.x = cx;
    p.y = cy;
  }

  /**
   * Duel spawn spacing (pvp spec §2d): puts participant i on the first
   * free floor tile, in a fixed breadth-first order, that is `target`
   * walking steps from the anchor (ax, ay), or the farthest one the
   * anchor's area holds if none is that far.  Returns false, placing
   * nothing, only if there is no free floor tile reachable at all.
   * Mirrors DungeonGame::PlaceAlongWayIn.
   */
  private placeAlongWayIn(i: number, ax: number, ay: number,
                          target: number): boolean {
    // A fog duel wants its duellists out of sight of each other from the
    // first round.  Only when the anchor's area has no such tile does it
    // fall back to the plain spacing below.
    if (this.fog && this.placeOutOfSight(i, ax, ay, target)) return true;

    // Breadth-first over walkable floor from the anchor, 8-connected
    // because moves are, with neighbours visited dy-major then dx-minor so
    // the order is fixed.  Gate tiles neither pass nor qualify: standing on
    // one is a keystroke away from conceding.  The anchor itself is always
    // the start, wall or not, like the anchor rule it extends.
    const dist = new Int32Array(WIDTH * HEIGHT).fill(-1);
    const queue: [number, number][] = [[ax, ay]];
    dist[ay * WIDTH + ax] = 0;

    let bestX = -1, bestY = -1, bestDist = -1;
    for (let head = 0; head < queue.length; head++) {
      const [x, y] = queue[head];
      const d = dist[y * WIDTH + x];

      // The first free floor tile at the greatest distance reached so far;
      // popping in BFS order makes it the first one at exactly `target`
      // whenever the anchor's area extends that far.
      let free = this.dungeon.getTile(x, y) === Tile.Floor;
      for (let j = 0; j < i && free; j++)
        if (this.players[j].x === x && this.players[j].y === y) free = false;
      if (free && d > bestDist) {
        bestX = x;
        bestY = y;
        bestDist = d;
        if (d === target) break;
      }
      if (d === target) continue;

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
          if (this.dungeon.getTile(nx, ny) !== Tile.Floor) continue;
          if (dist[ny * WIDTH + nx] !== -1) continue;
          dist[ny * WIDTH + nx] = d + 1;
          queue.push([nx, ny]);
        }
      }
    }

    if (bestDist < 0) return false;
    this.players[i].x = bestX;
    this.players[i].y = bestY;
    return true;
  }

  /**
   * The fog half of placeAlongWayIn: the first free floor tile, in the same
   * breadth-first order, at least `target` steps from the anchor that no
   * earlier participant sees.  False, placing nothing, if there is none.
   * Mirrors DungeonGame::PlaceOutOfSight.
   */
  private placeOutOfSight(i: number, ax: number, ay: number,
                          target: number): boolean {
    // The same breadth-first walk as placeAlongWayIn, in the same order, but
    // carried on past `target` until it dequeues a tile that qualifies:
    // floor, free, at least `target` steps in, and seen by no participant
    // placed before this one.
    const dist = new Int32Array(WIDTH * HEIGHT).fill(-1);
    const queue: [number, number][] = [[ax, ay]];
    dist[ay * WIDTH + ax] = 0;

    for (let head = 0; head < queue.length; head++) {
      const [x, y] = queue[head];
      const d = dist[y * WIDTH + x];

      if (d >= target && this.dungeon.getTile(x, y) === Tile.Floor) {
        let ok = true;
        for (let j = 0; j < i && ok; j++)
          if ((this.players[j].x === x && this.players[j].y === y)
              || this.sees(this.players[j].x, this.players[j].y, x, y))
            ok = false;
        if (ok) {
          this.players[i].x = x;
          this.players[i].y = y;
          return true;
        }
      }

      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = x + dx;
          const ny = y + dy;
          if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
          if (this.dungeon.getTile(nx, ny) !== Tile.Floor) continue;
          if (dist[ny * WIDTH + nx] !== -1) continue;
          dist[ny * WIDTH + nx] = d + 1;
          queue.push([nx, ny]);
        }
      }
    }

    return false;
  }

  /**
   * Creates a hub session (segment 0): empty 80x40 room with 4 gates,
   * no monsters, no items, no combat.  Used as the default view when
   * the player is at the hub (not in a real dungeon session).
   */
  static createHub(
    stats: PlayerStats, hp: number, maxHp: number,
    entryDirection: string = "",
  ): DungeonSession {
    const s: DungeonSession = Object.create(DungeonSession.prototype);
    s.depth = 0;
    s.rng = new MT19937(0);  // unused — no procedural content
    s.dungeon = Dungeon.buildHub();

    const p = newPlayerState("");
    p.stats = stats;
    p.hp = hp;
    p.maxHp = maxHp;
    s.players = [p];
    s.curTurn = 0;

    // Spawn one tile inside the gate we entered through (so arriving back
    // at the hub feels like stepping through the door), else room centre.
    // The hub is never replayed, so this is purely cosmetic.
    let spawned = false;
    if (entryDirection) {
      const gate = s.dungeon.gates.find(g => g.direction === entryDirection);
      if (gate) {
        p.x = gate.x;
        p.y = gate.y;
        if (entryDirection === "north") p.y += 1;
        else if (entryDirection === "south") p.y -= 1;
        else if (entryDirection === "east") p.x -= 1;
        else if (entryDirection === "west") p.x += 1;
        spawned = true;
      }
    }
    if (!spawned) {
      const r = s.dungeon.rooms[0];
      p.x = r.x + Math.floor(r.width / 2);
      p.y = r.y + Math.floor(r.height / 2);
    }

    s.monsters = [];
    s.groundItems = [];
    s.turnCount = 0;
    s.xpPool = 0;
    s.killGoldPool = 0;
    s.gameOver = false;
    s.fog = false;
    s.roundHidden = false;
    s.messages = [];
    s.actionLog = [];
    s.mergedLog = [];
    s.addMessage("Welcome to the hub. Walk to a gate to head out.", "info");
    return s;
  }

  // --- Solo view of participant 0 (original API) -------------------------

  get playerX(): number { return this.players[0].x; }
  get playerY(): number { return this.players[0].y; }
  get playerHp(): number { return this.players[0].hp; }
  get playerMaxHp(): number { return this.players[0].maxHp; }
  get stats(): PlayerStats { return this.players[0].stats; }
  get equipped(): Map<string, EquippedItem> { return this.players[0].equipped; }
  get bag(): BagItem[] { return this.players[0].bag; }
  get loot(): CollectedItem[] { return this.players[0].loot; }
  get collected(): CollectedItem[] { return this.players[0].collected; }
  get totalXp(): number { return this.players[0].totalXp; }
  get totalGold(): number { return this.players[0].totalGold; }
  get totalKills(): number { return this.players[0].totalKills; }
  get survived(): boolean { return this.players[0].exited; }
  get exitGate(): string { return this.players[0].exitGate; }

  // --- Multiplayer accessors ---------------------------------------------

  get playerCount(): number { return this.players.length; }
  /** Next participant expected to act. */
  get nextActor(): number { return this.curTurn; }
  isPlayerActive(i: number): boolean { return this.isActive(i); }

  addMessage(text: string, type: GameMessage["type"]): void {
    this.messages.push({ text, type });
    if (this.messages.length > 50) this.messages.shift();
  }

  /** "You" in solo, the participant's name otherwise. */
  private who(i: number): string {
    return this.players.length > 1 ? this.players[i].name : "You";
  }

  /** Records participant i's current tile in their visited set.  Mirrors
      DungeonGame::MarkVisited. */
  private markVisited(i: number): void {
    if (this.mode !== "coop") return;
    const p = this.players[i];
    if (p.x < 0 || p.x >= WIDTH || p.y < 0 || p.y >= HEIGHT) return;
    if (p.visited === null) p.visited = new Uint8Array(WIDTH * HEIGHT);
    p.visited[p.y * WIDTH + p.x] = 1;
  }

  private markAllVisited(): void {
    for (let i = 0; i < this.players.length; i++)
      if (this.isActive(i)) this.markVisited(i);
  }

  /**
   * Whether participant i has stood on (x, y) at any point while active
   * (chests).  Solo and co-op only; always false in a duel.  Mirrors
   * DungeonGame::HasVisited.
   */
  hasVisited(i: number, x: number, y: number): boolean {
    if (i < 0 || i >= this.players.length) return false;
    const v = this.players[i].visited;
    if (v === null || x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return false;
    return v[y * WIDTH + x] !== 0;
  }

  private isActive(i: number): boolean {
    const p = this.players[i];
    return !p.dead && !p.exited && !p.absent && !p.pending;
  }

  /** Joined a run in progress and not yet walked in (spec section 12). */
  isPlayerPending(i: number): boolean { return this.players[i].pending; }

  /**
   * Walks in every pending participant whose join index the log has just
   * reached (spec section 12).  Logs nothing and moves no turn.  Mirrors
   * DungeonGame::ActivateDue.
   */
  private activateDue(): void {
    // A run that is already over admits nobody: with no one left active
    // there is no turn for the joiner to take, and they were never on the
    // board, so settlement treats them as never having entered.
    if (this.gameOver) return;

    const pos = this.mergedLog.length;
    for (let i = 0; i < this.players.length; i++) {
      const p = this.players[i];
      if (!p.pending || p.absent || p.joinAt !== pos) continue;
      // The turn pointer is left alone: the joiner takes their first turn
      // the next time the cycle passes their index.
      p.pending = false;
      this.placePlayer(i, p.entryDir, true);
      this.markVisited(i);
      this.spawnReinforcements();
      this.addMessage(`${p.name || "A partner"} walks in.`, "info");
    }
  }

  /**
   * A seat filled mid-run brings its share of the population (ENGINE_BATCH
   * item 18): the scaled count for everyone who has walked in so far minus
   * that for one fewer, drawn from the game stream, never on a living
   * monster and never within Manhattan 5 of anyone active.  Mirrors
   * DungeonGame::SpawnReinforcements.
   */
  private spawnReinforcements(): void {
    if (this.fog || this.mode !== "coop") return;
    let entered = 0;
    for (const p of this.players) if (!p.pending) entered++;
    const extra = scaledMonsterCount(this.depth, entered)
                  - scaledMonsterCount(this.depth, entered - 1);
    const occupied: [number, number][] = [];
    for (const m of this.monsters) if (m.alive) occupied.push([m.x, m.y]);
    const nearSomeone = (x: number, y: number): boolean => {
      for (let j = 0; j < this.players.length; j++)
        if (this.isActive(j)
            && Math.abs(x - this.players[j].x) + Math.abs(y - this.players[j].y) < 5)
          return true;
      return false;
    };
    for (const m of spawnMonsters(this.dungeon, this.depth, this.rng, extra,
                                  occupied, nearSomeone))
      this.monsters.push(m);
  }

  /**
   * Marks participant i absent (spec section 11): they take no further
   * part, monsters ignore them, and they are banked as not having exited.
   * If it was their turn, the turn passes on exactly as if they had been
   * skipped; if they were the last active participant of the round, the
   * monsters act.  Mirrors DungeonGame::MarkAbsent byte for byte.
   */
  markAbsent(i: number): void {
    if (i < 0 || i >= this.players.length) return;

    // A participant still waiting to walk in (spec section 12) is simply
    // cancelled: they never reach the board, so there is no turn to pass
    // on and no one to take off it.
    if (this.players[i].pending) {
      this.players[i].absent = true;
      return;
    }

    if (!this.isActive(i)) return;
    this.players[i].absent = true;

    if (this.firstActive() === -1) {
      this.gameOver = true;
      return;
    }

    // A duellist who stalls rather than revealing is resolved exactly like
    // one who vanished: they are absent, so at most one participant is
    // left and the other wins (pvp spec §7).
    this.checkDuelEnd();
    if (this.gameOver) return;

    if (this.curTurn === i) {
      const next = this.nextActiveAfter(i);
      if (next === -1) {
        this.processMonsterTurns();
        const first = this.firstActive();
        this.curTurn = first === -1 ? 0 : first;
      } else {
        this.curTurn = next;
      }
    }
  }

  /** Number of participants that are currently active. */
  private activeCount(): number {
    let n = 0;
    for (let i = 0; i < this.players.length; i++) if (this.isActive(i)) n++;
    return n;
  }

  /**
   * Latches the duel result if it is now decided (at most one active
   * participant), and ends the run when it is.  Evaluated after each
   * applied action and once at the end of each monster pass -- never
   * between two monsters, so a pass that kills both duellists plays out in
   * full and is resolved by death order (spec §5).  Mirrors CheckDuelEnd.
   */
  private checkDuelEnd(): void {
    if (this.mode !== "duel" || this.duelWinner !== -1) return;
    if (this.activeCount() > 1) return;

    // Exactly one left: they win where they stand -- the arena is the
    // fight, not the exit (spec §5).
    const survivor = this.firstActive();
    if (survivor !== -1) {
      this.duelWinner = survivor;
    } else {
      // Nobody active.  A monster pass that killed both duellists is
      // resolved in favour of whoever died LATER; a participant who
      // conceded or went absent rather than dying never wins here, because
      // the other side was still active at that moment and the duel was
      // already latched above.
      let best = -1;
      for (let i = 0; i < this.players.length; i++) {
        if (this.players[i].deathSeq > 0
            && (best === -1 || this.players[i].deathSeq > this.players[best].deathSeq))
          best = i;
      }
      this.duelWinner = best;
    }

    this.gameOver = true;
  }

  /**
   * Reseeds the shared stream from the round's revealed salts (spec §3):
   * hashSeed(s_0 + ":" + s_1 + ... + ":" + t), with the salts of the
   * round's ACTIVE participants in canonical order.  Called once per duel
   * round, between the last reveal and the first action, and nowhere else.
   * A duel always has two active participants (it ends the moment one is
   * left), so in practice this is exactly the spec's two-salt formula.
   */
  private reseedForRound(): void {
    let material = "";
    for (let i = 0; i < this.players.length; i++) {
      if (this.roundSalts[i] === "") continue;
      material += this.roundSalts[i] + ":";
    }
    material += String(this.roundIndex);
    this.rng = new MT19937(hashSeedSync(material));
  }

  private firstActive(): number {
    for (let i = 0; i < this.players.length; i++)
      if (this.isActive(i)) return i;
    return -1;
  }

  private nextActiveAfter(i: number): number {
    for (let j = i + 1; j < this.players.length; j++)
      if (this.isActive(j)) return j;
    return -1;
  }

  /** Active participant occupying (x,y), or -1. */
  private playerAt(x: number, y: number): number {
    for (let i = 0; i < this.players.length; i++)
      if (this.isActive(i) && this.players[i].x === x && this.players[i].y === y)
        return i;
    return -1;
  }

  /** Solo shorthand: participant 0 acts (original API). */
  processAction(action: GameAction): boolean {
    return this.processActionBy(0, action);
  }

  /**
   * Processes one action by participant `actor`.  Returns false (turn not
   * consumed, nothing logged) if the action is invalid or it is not this
   * participant's turn under the round structure.  After the last active
   * participant of a round acts, monsters take their turn.  Mirrors
   * DungeonGame::ProcessAction.
   */
  processActionBy(actor: number, action: GameAction): boolean {
    if (this.gameOver) return false;

    // Round structure (spec section 2): only the expected participant may
    // act.  With one participant this is always index 0.
    if (actor < 0 || actor >= this.players.length) return false;
    if (actor !== this.curTurn || !this.isActive(actor)) return false;

    const isCommit = action.type === "commit";
    const isReveal = action.type === "reveal";

    if (this.mode !== "duel") {
      // Co-op and solo: the commit/reveal entries do not exist here, and
      // an inapplicable action fails the replay exactly as before.
      if (isCommit || isReveal) return false;
      if (!this.applyActionEffects(actor, action)) return false;
      // The mover's new tile, and an ally's after a swap.
      this.markAllVisited();

      this.actionLog.push(action);
      this.mergedLog.push({ actor, action });
      this.turnCount++;
      this.advanceTurn(actor);
      this.activateDue();
      return true;
    }

    // ---- Duel: commit, then reveal, then apply (pvp spec §2) ----

    if (this.phase === "commit") {
      if (!isCommit || !isLowerHex(action.hex ?? "", 64)) return false;
      this.roundCommits[actor] = action.hex!;
    } else if (this.phase === "reveal") {
      // A reveal is only ever sent once BOTH commits are in, which the
      // phase itself enforces: the log simply cannot hold a reveal before
      // the round's commits.
      if (!isReveal || !isLowerHex(action.hex ?? "", 32)) return false;
      this.roundSalts[actor] = action.hex!;
    } else {
      if (isCommit || isReveal) return false;

      // The commitment must open to exactly the action that follows it
      // (spec §6).  Because the opponent consented to this log, neither
      // side can later claim a different choice.
      const expect = duelCommitHash(this.duelVisitId, this.roundIndex, actor,
                                    action, this.roundSalts[actor]);
      if (expect !== this.roundCommits[actor]) return false;

      // An action that the round has overtaken -- the opponent took the
      // tile first, the monster is already dead, the potion is gone -- is
      // applied as a wait (spec §2).  Both clients reach that conclusion
      // from public data, and the log still records what was committed to,
      // so the commitment above keeps verifying.
      // A hidden round's movement is held back and walked in lockstep once
      // both actions are in (fog spec section 3b).  Everything else touches
      // only its own player and takes effect now, before sub-step 1; that
      // includes a gate exit, which concedes on the spot exactly as in an
      // open round.
      if (this.roundHidden
          && (action.type === "move" || action.type === "travel")) {
        this.hiddenMoves[actor] = action;
        this.hiddenPending[actor] = true;
      } else if (!this.applyActionEffects(actor, action)) {
        this.applyActionEffects(actor, { type: "wait" });
      }
    }

    this.actionLog.push(action);
    this.mergedLog.push({ actor, action });
    this.turnCount++;

    if (this.phase !== "act") {
      // Still collecting this round's commits or reveals: pass along, and
      // move to the next step once every active participant has supplied
      // one.
      const nextP = this.nextActiveAfter(actor);
      if (nextP !== -1) {
        this.curTurn = nextP;
        return true;
      }
      if (this.phase === "commit") {
        this.phase = "reveal";
      } else {
        this.reseedForRound();
        this.phase = "act";
      }
      const firstP = this.firstActive();
      this.curTurn = firstP === -1 ? 0 : firstP;
      return true;
    }

    // An applied action can end the duel on the spot (a kill, or a
    // concession through a gate).
    this.checkDuelEnd();
    if (this.gameOver) return true;

    const next = this.nextActiveAfter(actor);
    if (next !== -1) {
      this.curTurn = next;
      return true;
    }

    // Round over.  A hidden round's movement happens now, both walks at
    // once.
    if (this.roundHidden) this.resolveHiddenRound();

    // The monsters take their pass -- they treat both duellists as targets
    // (spec §8) -- and only then is the duel re-examined, so a pass that
    // kills both plays out in full and is resolved by death order.
    this.processMonsterTurns();
    this.checkDuelEnd();
    if (this.gameOver) return true;

    this.roundIndex++;
    this.phase = "commit";
    this.roundCommits.fill("");
    this.roundSalts.fill("");
    this.beginRound();
    const first = this.firstActive();
    this.curTurn = first === -1 ? 0 : first;
    return true;
  }

  /**
   * Applies one action's effects for `actor`, with no turn bookkeeping and
   * nothing logged.  Returns false, having changed nothing, if the action
   * is not applicable (blocked move, empty pickup, potion the participant
   * does not hold, ...).  Co-op fails the replay on a false; a duel
   * substitutes a wait (spec §2).  Mirrors ApplyActionEffects.
   */
  private applyActionEffects(actor: number, action: GameAction): boolean {
    const p = this.players[actor];
    let valid = false;

    switch (action.type) {
      case "move": {
        const dx = action.dx ?? 0;
        const dy = action.dy ?? 0;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || (dx === 0 && dy === 0))
          return false;

        const nx = p.x + dx;
        const ny = p.y + dy;

        // Attack monster?
        const target = this.monsterAt(nx, ny);
        if (target) {
          const result = playerAttackMonster(p.stats, target.defense, this.rng);
          if (result.hit) {
            // Contribution is capped at the target's remaining HP so
            // overkill does not inflate the pro-rata split (spec section 5).
            p.damageDealt += Math.min(result.damage, target.hp);
            target.hp -= result.damage;
            const critText = result.critical ? " CRIT!" : "";
            this.addMessage(
              `${this.who(actor)} hit ${target.name} for ${result.damage}${critText}`, "combat");
            if (target.hp <= 0) {
              target.alive = false;
              // XP per kill scales with depth so pushing deeper levels
              // faster: floor(xpValue * (1 + (depth-1) * 0.15)).  The award
              // goes to the killer's own counter (what solo claims verify
              // against) AND the run pool (the multiplayer pro-rata split).
              const xpGain = Math.floor(
                target.xpValue * (1.0 + (this.depth - 1) * 0.15));
              p.totalXp += xpGain;
              this.xpPool += xpGain;
              p.totalKills++;
              this.addMessage(`${target.name} defeated! +${xpGain} XP`, "combat");

              // Monster drops (35% chance).
              if (this.rng.nextRange(1, 100) <= 35) {
                const dropRoll = this.rng.nextRange(1, 100);
                if (dropRoll <= 50) {
                  // Gold.  Multiplayer: to the kill-gold pool for the
                  // pro-rata split.  Solo: to the floor, byte-identical to
                  // the original behaviour.
                  const amt = this.rng.nextRange(1, 5 + this.depth * 3);
                  if (this.players.length > 1) {
                    this.killGoldPool += amt;
                    this.addMessage(`${target.name} dropped ${amt} gold into the party pool`, "pickup");
                  } else {
                    this.groundItems.push({
                      x: target.x, y: target.y, itemId: "gold_coins", quantity: amt,
                    });
                    this.addMessage(`${target.name} dropped Gold Coins!`, "pickup");
                  }
                } else if (dropRoll <= 75) {
                  this.groundItems.push({
                    x: target.x, y: target.y, itemId: "health_potion", quantity: 1,
                  });
                  this.addMessage(`${target.name} dropped Health Potion!`, "pickup");
                } else {
                  // Random equipment.
                  const spawnable = getSpawnableItems(this.depth);
                  if (spawnable.length > 0) {
                    const dropId = spawnable[this.rng.nextInt(spawnable.length)].id;
                    this.groundItems.push({
                      x: target.x, y: target.y, itemId: dropId, quantity: 1,
                    });
                    const def = lookupItem(dropId);
                    this.addMessage(`${target.name} dropped ${def?.name ?? dropId}!`, "pickup");
                  }
                }
              }
            }
          } else {
            this.addMessage(`${this.who(actor)} miss${this.players.length > 1 ? "es" : ""} ${target.name}!`, "combat");
          }
          valid = true;
        } else if (this.mode === "duel"
                   && this.opponentAtRoundOpen(nx, ny, actor) !== -1) {
          // Moving into a hostile participant is an attack (pvp spec §4),
          // judged against where they stood when the round opened
          // (ENGINE_BATCH item 17), so a bump at a tile the opponent is
          // stepping off this same round still lands.
          const victim = this.opponentAtRoundOpen(nx, ny, actor);
          const d = this.players[victim];
          const result = playerAttackPlayer(p.stats, d.stats, this.rng);
          if (result.hit) {
            // Tracked apart from `damageDealt`: the co-op pools are split
            // by damage dealt to MONSTERS (spec §8).
            p.pvpDamage += Math.min(result.damage, d.hp);
            d.hp -= result.damage;
            const critText = result.critical ? " CRIT!" : "";
            this.addMessage(
              `${this.who(actor)} hit ${this.who(victim)} for ${result.damage}${critText}`,
              "combat");
            if (d.hp <= 0) {
              this.playerDied(victim);
              this.addMessage(`${this.who(victim)} has fallen!`, "combat");
            }
          } else {
            this.addMessage(`${this.who(actor)} misses ${this.who(victim)}!`, "combat");
          }
          valid = true;
        } else if (this.mode === "coop" && this.playerAt(nx, ny) !== -1
                   && this.playerAt(nx, ny) !== actor) {
          // Bumping an ally swaps places (ENGINE_BATCH item 16).  playerAt
          // sees only the active, so the dead, absent, exited and pending
          // can never be swapped with.
          const ally = this.players[this.playerAt(nx, ny)];
          ally.x = p.x;
          ally.y = p.y;
          p.x = nx;
          p.y = ny;
          valid = true;
        } else if (this.isWalkable(nx, ny, actor)) {
          // In a duel a tile the opponent only entered this round is not a
          // bump: it is occupied, and the move is played as a wait.
          p.x = nx;
          p.y = ny;
          valid = true;
        } else {
          return false;
        }
        break;
      }

      case "travel": {
        // Up to TRAVEL_MAX_STEPS plain steps in one direction (pvp spec
        // §2e).  It never attacks: a first step into a monster or a
        // participant is simply not applicable, like a blocked move.  After
        // each step it stops on a ground item or once something is in view;
        // the monsters do not act in between.  (Gates need no rule of their
        // own: they sit on the border, so the next step off one is never
        // walkable.)  Draws no RNG.  Mirrors the Travel case of
        // ApplyActionEffects.
        const dx = action.dx ?? 0;
        const dy = action.dy ?? 0;
        if (Math.abs(dx) > 1 || Math.abs(dy) > 1 || (dx === 0 && dy === 0))
          return false;

        for (let step = 0; step < TRAVEL_MAX_STEPS; step++) {
          const nx = p.x + dx;
          const ny = p.y + dy;
          // In a duel the opponent's round-open tile is theirs for the
          // whole round, exactly as for a bump.
          if (!this.isWalkable(nx, ny, actor)
              || (this.mode === "duel"
                  && this.opponentAtRoundOpen(nx, ny, actor) !== -1)) {
            if (step === 0) return false;
            break;
          }
          p.x = nx;
          p.y = ny;
          // Every tile crossed counts as stood on (chests).
          this.markVisited(actor);
          if (this.itemAt(nx, ny) !== null || this.travelInterrupted(actor))
            break;
        }
        valid = true;
        break;
      }

      case "pickup": {
        const item = this.itemAt(p.x, p.y);
        if (!item) return false;

        if (item.itemId === "gold_coins") {
          p.totalGold += item.quantity;
          this.addMessage(`${this.who(actor)} picked up ${item.quantity} gold`, "pickup");
        } else {
          const existing = p.loot.find(l => l.itemId === item.itemId);
          if (existing) {
            existing.quantity += item.quantity;
          } else {
            p.loot.push({ itemId: item.itemId, quantity: item.quantity });
          }
          const got = p.collected.find(l => l.itemId === item.itemId);
          if (got) got.quantity += item.quantity;
          else p.collected.push({ itemId: item.itemId, quantity: item.quantity });
          const def = lookupItem(item.itemId);
          this.addMessage(`${this.who(actor)} picked up ${def?.name ?? item.itemId}`, "pickup");
        }

        const px = p.x, py = p.y, pickedId = item.itemId;
        this.groundItems = this.groundItems.filter(gi =>
          !(gi.x === px && gi.y === py && gi.itemId === pickedId));
        valid = true;
        break;
      }

      case "use": {
        const itemId = action.itemId ?? "health_potion";
        const def = lookupItem(itemId);
        if (!def || !def.consumable || def.healAmount <= 0) return false;

        const lootEntry = p.loot.find(l => l.itemId === itemId && l.quantity > 0);
        if (!lootEntry) return false;

        lootEntry.quantity--;
        p.hp = Math.min(p.hp + def.healAmount, p.maxHp);
        this.addMessage(`${this.who(actor)} used ${def.name}. HP restored by ${def.healAmount}.`, "info");
        valid = true;
        break;
      }

      case "gate": {
        if (this.dungeon.getTile(p.x, p.y) !== Tile.Gate)
          return false;

        for (const gate of this.dungeon.gates) {
          if (gate.x === p.x && gate.y === p.y) {
            p.exitGate = gate.direction;
            break;
          }
        }
        p.exited = true;
        if (this.firstActive() === -1) this.gameOver = true;
        this.addMessage(`${this.who(actor)} exit${this.players.length > 1 ? "s" : ""} through the ${p.exitGate} gate!`, "info");
        valid = true;
        break;
      }

      case "equip": {
        const rowid = action.rowid ?? -1;
        const slot = action.slot ?? "";
        // 1. Must be a settled bag item (this-run pickups live in `loot`, not
        //    `bag`, so equipping them is auto-rejected).
        const idx = p.bag.findIndex(b => b.rowid === rowid);
        if (idx < 0) return false;
        const bagItem = p.bag[idx];
        // 2. Item def must exist and its slot must match the requested slot.
        const def = lookupItem(bagItem.itemId);
        if (!def || def.slot === "" || def.slot !== slot) return false;
        // 3. Displace whatever occupies the slot: subtract its bonuses, bag it.
        const old = p.equipped.get(slot);
        if (old) {
          this.applyItemStats(p, old.itemId, -1);
          p.bag.push({ rowid: old.rowid, itemId: old.itemId });
        }
        // 4. Remove the new item from the bag; add its bonuses; equip it.
        p.bag.splice(idx, 1);
        this.applyItemStats(p, bagItem.itemId, +1);
        p.equipped.set(slot, { rowid: bagItem.rowid, itemId: bagItem.itemId });
        // 5. Recompute maxHp cap (raise = no heal; lower = clamp current hp).
        this.recomputeMaxHp(p);
        this.addMessage(`${this.who(actor)} equipped ${def.name}.`, "info");
        valid = true;
        break;
      }

      case "unequip": {
        const rowid = action.rowid ?? -1;
        let foundSlot: string | null = null;
        for (const [s, it] of p.equipped) {
          if (it.rowid === rowid) { foundSlot = s; break; }
        }
        if (foundSlot === null) return false;
        const it = p.equipped.get(foundSlot)!;
        this.applyItemStats(p, it.itemId, -1);
        p.bag.push({ rowid: it.rowid, itemId: it.itemId });
        p.equipped.delete(foundSlot);
        this.recomputeMaxHp(p);
        const def = lookupItem(it.itemId);
        this.addMessage(`${this.who(actor)} unequipped ${def?.name ?? it.itemId}.`, "info");
        valid = true;
        break;
      }

      case "wait":
        valid = true;
        break;

      case "commit":
      case "reveal":
        // Protocol entries, handled by the duel phase machine in
        // processActionBy; they never carry effects.
        return false;
    }

    return valid;
  }

  /**
   * Passes the turn on after an action in the act phase: monsters act once
   * the round's last active participant has gone.  Mirrors AdvanceTurn.
   */
  private advanceTurn(actor: number): void {
    const next = this.nextActiveAfter(actor);
    if (next === -1) {
      if (!this.gameOver) this.processMonsterTurns();
      const first = this.firstActive();
      this.curTurn = first === -1 ? 0 : first;
    } else {
      this.curTurn = next;
    }
  }

  /**
   * Equip a settled bag item into a slot mid-run.  Immediate effect (this
   * run), recorded as a replayed action.  Costs a turn (monsters act), just
   * like drinking a potion.  Returns false (and does nothing) if invalid.
   */
  equip(rowid: number, slot: string): boolean {
    return this.processAction({ type: "equip", rowid, slot });
  }

  /** Unequip a worn item back to the bag mid-run.  Costs a turn. */
  unequip(rowid: number): boolean {
    return this.processAction({ type: "unequip", rowid });
  }

  /**
   * Adds (sign=+1) or subtracts (sign=-1) an item's six effective-stat
   * bonuses.  maxHealth is intentionally NOT applied here — maxHp derives
   * only from constitution (matches items.cpp ComputeEffectiveStats).
   */
  private applyItemStats(p: PlayerState, itemId: string, sign: number): void {
    const d = lookupItem(itemId);
    if (!d) return;
    p.stats.equipAttack += sign * d.attackPower;
    p.stats.equipDefense += sign * d.defense;
    p.stats.strength += sign * d.strength;
    p.stats.dexterity += sign * d.dexterity;
    p.stats.constitution += sign * d.constitution;
    p.stats.intelligence += sign * d.intelligence;
  }

  /** Recompute maxHp from constitution and clamp current hp down if needed. */
  private recomputeMaxHp(p: PlayerState): void {
    p.maxHp = BASE_HP + p.stats.constitution * HP_PER_CON;
    if (p.maxHp < p.hp) p.hp = p.maxHp;
  }

  private playerDied(i: number): void {
    const p = this.players[i];
    p.hp = 0;
    p.dead = true;
    p.deathSeq = ++this.deathCounter;
    if (this.firstActive() === -1) this.gameOver = true;
  }

  private processMonsterTurns(): void {
    for (const m of this.monsters) {
      if (!m.alive) continue;
      this.monsterAct(m);
      if (this.gameOver) return;
    }
  }

  private monsterAct(m: Monster): void {
    // Check awareness: any active participant in range with line of sight
    // (spec section 4).  Iterate in canonical order with an early out.
    if (!m.awareOfPlayer) {
      for (let i = 0; i < this.players.length; i++) {
        if (!this.isActive(i)) continue;
        const p = this.players[i];
        if (Math.abs(m.x - p.x) + Math.abs(m.y - p.y) <= m.detectionRange
            && this.hasLineOfSight(m.x, m.y, p.x, p.y)) {
          m.awareOfPlayer = true;
          break;
        }
      }
    }

    if (!m.awareOfPlayer) {
      // Random movement (25% chance).
      if (this.rng.nextRange(1, 4) === 1) {
        const dx = this.rng.nextRange(-1, 1);
        const dy = this.rng.nextRange(-1, 1);
        const nx = m.x + dx;
        const ny = m.y + dy;
        if (nx >= 0 && nx < WIDTH && ny >= 0 && ny < HEIGHT
            && this.dungeon.getTile(nx, ny) !== Tile.Wall
            && this.playerAt(nx, ny) === -1
            && !this.monsterAt(nx, ny)) {
          m.x = nx;
          m.y = ny;
        }
      }
      return;
    }

    // Monster is aware.  Target the nearest active participant by
    // Manhattan distance, ties to the lower index (spec section 4);
    // recomputed every act.
    let target = -1;
    let targetDist = 0;
    for (let i = 0; i < this.players.length; i++) {
      if (!this.isActive(i)) continue;
      const d = Math.abs(m.x - this.players[i].x) + Math.abs(m.y - this.players[i].y);
      if (target === -1 || d < targetDist) {
        target = i;
        targetDist = d;
      }
    }
    if (target === -1) return;

    const tp = this.players[target];

    // Adjacent (including diagonal)? Attack.
    if (Math.abs(m.x - tp.x) <= 1 && Math.abs(m.y - tp.y) <= 1) {
      const result = monsterAttackPlayer(m.attack, m.critChance, tp.stats, this.rng);
      const whom = this.players.length > 1 ? tp.name : "you";
      if (result.hit) {
        tp.hp -= result.damage;
        const critText = result.critical ? " CRIT!" : "";
        this.addMessage(
          `${m.name} hits ${whom} for ${result.damage}${critText}`, "combat");
        if (tp.hp <= 0) {
          this.playerDied(target);
          this.addMessage(
            this.players.length > 1 ? `${tp.name} has been slain!` : "You have been slain!",
            "warning");
        }
      } else {
        this.addMessage(`${m.name} misses ${whom}`, "combat");
      }
      return;
    }

    // Move toward the target (pick the adjacent tile that minimises
    // Manhattan distance).
    let bestDist = targetDist;
    let bestX = m.x, bestY = m.y;
    for (let ddx = -1; ddx <= 1; ddx++) {
      for (let ddy = -1; ddy <= 1; ddy++) {
        if (ddx === 0 && ddy === 0) continue;
        const nx = m.x + ddx;
        const ny = m.y + ddy;
        if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
        if (this.dungeon.getTile(nx, ny) === Tile.Wall) continue;
        if (this.playerAt(nx, ny) !== -1) continue;
        if (this.monsterAt(nx, ny)) continue;
        const d = Math.abs(nx - tp.x) + Math.abs(ny - tp.y);
        if (d < bestDist) {
          bestDist = d;
          bestX = nx;
          bestY = ny;
        }
      }
    }
    m.x = bestX;
    m.y = bestY;
  }

  /** Walkable for participant `self`: no wall, monster, or other participant. */
  private isWalkable(x: number, y: number, self: number): boolean {
    if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return false;
    if (this.dungeon.getTile(x, y) === Tile.Wall) return false;
    for (const m of this.monsters)
      if (m.alive && m.x === x && m.y === y) return false;
    const occ = this.playerAt(x, y);
    if (occ !== -1 && occ !== self) return false;
    return true;
  }

  private monsterAt(x: number, y: number): Monster | null {
    for (const m of this.monsters)
      if (m.alive && m.x === x && m.y === y) return m;
    return null;
  }

  private itemAt(x: number, y: number): GroundItem | null {
    for (const gi of this.groundItems)
      if (gi.x === x && gi.y === y) return gi;
    return null;
  }

  /**
   * True iff participant `actor` can see something that should stop a
   * travel action (pvp spec §2e): a living monster, or in a duel another
   * active participant, within TRAVEL_VIEW_RADIUS with line of sight from
   * the actor's tile.  Mirrors DungeonGame::TravelInterrupted.
   */
  private travelInterrupted(actor: number): boolean {
    const p = this.players[actor];
    const r2 = TRAVEL_VIEW_RADIUS * TRAVEL_VIEW_RADIUS;
    const inView = (x: number, y: number): boolean => {
      const dx = x - p.x;
      const dy = y - p.y;
      return dx * dx + dy * dy <= r2 && this.hasLineOfSight(p.x, p.y, x, y);
    };

    for (const m of this.monsters)
      if (m.alive && inView(m.x, m.y)) return true;

    // An ally in view is company, not an interruption.  In a fog duel "in
    // view" is the symmetric sees, so that it means the same thing here, to
    // the round mode and to the clients' PSI query (fog spec section 11).
    if (this.mode === "duel")
      for (let i = 0; i < this.players.length; i++)
        if (i !== actor && this.isActive(i)
            && (this.fog
                ? this.sees(p.x, p.y, this.players[i].x, this.players[i].y)
                : inView(this.players[i].x, this.players[i].y)))
          return true;

    return false;
  }

  /**
   * Symmetric sight between two tiles (fog spec section 2): within
   * SIGHT_RADIUS, and the Bresenham line in one direction OR the other has
   * no wall strictly between its ends.  Integer-only.  A tile sees itself,
   * and adjacent tiles always see each other.  Mirrors DungeonGame::Sees.
   */
  sees(x1: number, y1: number, x2: number, y2: number): boolean {
    const dx = x2 - x1;
    const dy = y2 - y1;
    if (dx * dx + dy * dy > SIGHT_RADIUS * SIGHT_RADIUS) return false;
    // One Bresenham direction can pass through different tiles from the
    // other, so either counts: that is what makes this symmetric.
    return this.hasLineOfSight(x1, y1, x2, y2)
        || this.hasLineOfSight(x2, y2, x1, y1);
  }

  /**
   * In bounds and not a wall: all a hidden-round step can depend on, since
   * the arena is clean and the opponent is out of reach.  Mirrors
   * DungeonGame::TerrainWalkable.
   */
  private terrainWalkable(x: number, y: number): boolean {
    if (x < 0 || x >= WIDTH || y < 0 || y >= HEIGHT) return false;
    return this.dungeon.getTile(x, y) !== Tile.Wall;
  }

  /**
   * Where participant `actor` would stand after each of the
   * TRAVEL_MAX_STEPS sub-steps of a hidden round if it took `action`, with
   * no cut applied (fog spec section 3b): entry k-1 is the position after
   * sub-step k.  A function of the terrain and the actor alone, so a client
   * can compute its own walk without knowing the opponent's; the replay
   * cuts both walks at the first sub-step with contact.  A non-move action,
   * or a move whose first step is blocked, holds still.  Mirrors
   * DungeonGame::HiddenWalk.
   */
  hiddenWalk(actor: number, action: GameAction): [number, number][] {
    return this.hiddenWalkFrom(this.players[actor].x, this.players[actor].y,
                               action);
  }

  /**
   * The same walk from an arbitrary tile.  Client only: during a hidden
   * stretch the shared session stands still at the last opening while the
   * runner tracks where its own player has walked since (net/fog.ts), so
   * it needs the walk from THAT tile, not from the session's.
   */
  hiddenWalkFrom(fromX: number, fromY: number,
                 action: GameAction): [number, number][] {
    let x = fromX;
    let y = fromY;

    // How many sub-steps the action still wants to take: a move takes one,
    // a travel up to all of them, anything else none.  A blocked step ends
    // the walk, and a blocked FIRST step means the action was never
    // applicable, which a duel plays as a wait: both are "hold still".
    const adx = action.dx ?? 0;
    const ady = action.dy ?? 0;
    let steps = 0;
    const validDir = adx >= -1 && adx <= 1 && ady >= -1 && ady <= 1
                     && (adx !== 0 || ady !== 0);
    if (validDir && action.type === "move") steps = 1;
    else if (validDir && action.type === "travel") steps = TRAVEL_MAX_STEPS;

    const walk: [number, number][] = [];
    for (let k = 0; k < TRAVEL_MAX_STEPS; k++) {
      if (k < steps) {
        const nx = x + adx;
        const ny = y + ady;
        if (this.terrainWalkable(nx, ny)) {
          x = nx;
          y = ny;
        } else {
          steps = 0;
        }
      }
      walk.push([x, y]);
    }
    return walk;
  }

  /** Decides the mode of the round that is about to start, and records
      where everyone stands as it opens.  Mirrors DungeonGame::BeginRound. */
  private beginRound(): void {
    this.roundHidden = this.fog && this.players.length === 2
                       && this.isActive(0) && this.isActive(1)
                       && !this.sees(this.players[0].x, this.players[0].y,
                                     this.players[1].x, this.players[1].y);
    this.hiddenPending.fill(false);
    this.roundOpenX = this.players.map(p => p.x);
    this.roundOpenY = this.players.map(p => p.y);
  }

  /** The active participant other than `self` who stood on (x,y) when the
      round opened, or -1.  Duels only.  Mirrors
      DungeonGame::OpponentAtRoundOpen. */
  private opponentAtRoundOpen(x: number, y: number, self: number): number {
    for (let j = 0; j < this.players.length; j++)
      if (j !== self && this.isActive(j) && j < this.roundOpenX.length
          && this.roundOpenX[j] === x && this.roundOpenY[j] === y)
        return j;
    return -1;
  }

  /**
   * Walks a hidden round's held-back movement in lockstep, cuts it at the
   * first sub-step with contact and applies the same-tile rule.  Mirrors
   * DungeonGame::ResolveHiddenRound.
   */
  private resolveHiddenRound(): void {
    // Both duellists walk in lockstep, not in canonical order (fog spec
    // section 3b): what matters is whether they came into sight during the
    // round, and that must not depend on who is listed first.
    const walk: [number, number][][] = [[], []];
    for (let i = 0; i < 2; i++) {
      if (this.hiddenPending[i]) {
        walk[i] = this.hiddenWalk(i, this.hiddenMoves[i]);
      } else {
        for (let k = 0; k < TRAVEL_MAX_STEPS; k++)
          walk[i].push([this.players[i].x, this.players[i].y]);
      }
    }

    const start: [number, number][] = [
      [this.players[0].x, this.players[0].y],
      [this.players[1].x, this.players[1].y],
    ];
    const at = (i: number, k: number): [number, number] =>
      k === 0 ? start[i] : walk[i][k - 1];
    const same = (a: [number, number], b: [number, number]): boolean =>
      a[0] === b[0] && a[1] === b[1];

    // k* is the first sub-step after which they are in contact.  Both stop
    // there, whatever their actions had left.
    let last = TRAVEL_MAX_STEPS;
    let contact = false;
    for (let k = 1; k <= TRAVEL_MAX_STEPS; k++) {
      const a = at(0, k);
      const b = at(1, k);
      if (this.sees(a[0], a[1], b[0], b[1])) {
        last = k;
        contact = true;
        break;
      }
    }

    let pos0 = at(0, last);
    let pos1 = at(1, last);

    // Two duellists who were not in contact a sub-step ago are at least two
    // tiles apart, so they can only meet on one tile by both stepping onto
    // it.  Whoever stepped onto it stays where it was instead, participant 1
    // if both did; that tile is free for the same reason.
    if (contact && same(pos0, pos1)) {
      if (!same(at(1, last), at(1, last - 1))) pos1 = at(1, last - 1);
      else pos0 = at(0, last - 1);
    }

    this.players[0].x = pos0[0];
    this.players[0].y = pos0[1];
    this.players[1].x = pos1[0];
    this.players[1].y = pos1[1];
    this.hiddenPending.fill(false);
  }

  private hasLineOfSight(x1: number, y1: number, x2: number, y2: number): boolean {
    let dx = Math.abs(x2 - x1);
    let dy = -Math.abs(y2 - y1);
    const sx = x1 < x2 ? 1 : -1;
    const sy = y1 < y2 ? 1 : -1;
    let err = dx + dy;
    let cx = x1, cy = y1;

    while (cx !== x2 || cy !== y2) {
      if (this.dungeon.getTile(cx, cy) === Tile.Wall && !(cx === x1 && cy === y1))
        return false;
      const e2 = 2 * err;
      if (e2 >= dy) { err += dy; cx += sx; }
      if (e2 <= dx) { err += dx; cy += sy; }
    }
    return true;
  }

  private spawnGroundItems(): void {
    const count = this.rng.nextRange(6, 12);
    const spawnable = getSpawnableItems(this.depth);

    for (let i = 0; i < count; i++) {
      const [x, y] = this.dungeon.getRandomFloorPosition(this.rng);
      if (x < 0) continue;
      // Never on a participant's spawn tile.
      let onPlayer = false;
      for (const p of this.players)
        if (x === p.x && y === p.y) { onPlayer = true; break; }
      if (onPlayer) continue;

      const roll = this.rng.nextRange(1, 100);
      let itemId: string;
      let qty: number;

      if (roll <= 30) {
        itemId = "gold_coins";
        qty = this.rng.nextRange(1 + this.depth, 5 + this.depth * 3);
      } else if (roll <= 55) {
        itemId = "health_potion";
        qty = 1;
      } else if (spawnable.length > 0) {
        itemId = spawnable[this.rng.nextInt(spawnable.length)].id;
        qty = 1;
      } else {
        continue;
      }

      this.groundItems.push({ x, y, itemId, quantity: qty });
    }
  }
}
