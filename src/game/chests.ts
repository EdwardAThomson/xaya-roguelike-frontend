/**
 * Public treasure chests, layer 1 — TS port of chests.cpp
 * (backend docs/SPEC_chests.md).
 *
 * Everything here is a pure function of a participant's chest anchor (from
 * the GSP: `active_visit.chest_anchor` or `getvisitinfo.chest_anchors`)
 * and the public map.  Nothing touches the session MT19937, so chests
 * never enter the replay: the GSP pays a chest out at settlement when the
 * replay shows its owner standing on it, and this client only draws them
 * and projects the payout.  Pinned against the backend by the
 * PARITY-CHEST lines in parity_test.ts.
 */

import { sha256Hex } from "./hash.js";
import { Dungeon, Tile, WIDTH, HEIGHT } from "./dungeon.js";
import { allItems } from "./items.js";
import { entryPoint } from "./session.js";

/** Least walking distance from a participant's entry point to a chest. */
export const CHEST_MIN_DIST = 15;

/** Most chests one participant gets in one run. */
export const CHEST_MAX = 3;

export interface Chest {
  /** k, the chest's index in its owner's set. */
  index: number;
  x: number;
  y: number;
  itemId: string;
}

/** The first four bytes of a hex digest as a big-endian integer. */
export function hexU32(hex: string): number {
  return parseInt(hex.slice(0, 8), 16) >>> 0;
}

/** Lemire's reduction of x into [0, n): (uint64(x) * n) >> 32. */
export function lemireReduce(x: number, n: number): number {
  return Number((BigInt(x >>> 0) * BigInt(n >>> 0)) >> 32n);
}

/**
 * The item a chest digest maps to at a depth (spec section 4): weapons,
 * armour and accessories worth at most 50 + 25 * depth, plus the greater
 * health potion, each weighted by its value.  Mirrors ChestLootMap.
 */
export function chestLootMap(digestHex: string, depth: number): string {
  const ceiling = 50 + 25 * depth;
  const pool = allItems().filter(it => {
    const gear = it.type === "weapon" || it.type === "armor"
      || it.type === "accessory";
    return (gear && it.value <= ceiling) || it.id === "greater_health_potion";
  });
  let total = 0;
  for (const it of pool) total += it.value;
  if (total === 0) return "";
  let r = lemireReduce(hexU32(digestHex), total);
  for (const it of pool) {
    if (r < it.value) return it.id;
    r -= it.value;
  }
  return pool[pool.length - 1].id;
}

/**
 * A participant's chests on a map (spec section 3), in index order.
 * `entryDir` is their entry gate direction ("" = the first room's
 * centre), exactly as the engine is given it.  Mirrors ChestLayout.
 */
export function chestLayout(dungeon: Dungeon, anchor: string,
                            entryDir: string, depth: number): Chest[] {
  const [ax, ay] = entryPoint(dungeon, entryDir);
  const dist = new Int32Array(WIDTH * HEIGHT).fill(-1);
  const queue: [number, number][] = [];
  if (ax >= 0 && ax < WIDTH && ay >= 0 && ay < HEIGHT) {
    queue.push([ax, ay]);
    dist[ay * WIDTH + ax] = 0;
  }
  for (let head = 0; head < queue.length; head++) {
    const [x, y] = queue[head];
    const d = dist[y * WIDTH + x];
    for (let dy = -1; dy <= 1; dy++)
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx, ny = y + dy;
        if (nx < 0 || nx >= WIDTH || ny < 0 || ny >= HEIGHT) continue;
        if (dungeon.getTile(nx, ny) !== Tile.Floor) continue;
        if (dist[ny * WIDTH + nx] !== -1) continue;
        dist[ny * WIDTH + nx] = d + 1;
        queue.push([nx, ny]);
      }
  }

  // Far enough Floor tiles inside a room, row-major (a chest belongs in a
  // room, not a corridor). Only a map with none falls back to every far
  // enough Floor tile.
  const inRoom = new Uint8Array(WIDTH * HEIGHT);
  for (const room of dungeon.rooms)
    for (let y = room.y; y < room.y + room.height; y++)
      for (let x = room.x; x < room.x + room.width; x++)
        if (x >= 0 && x < WIDTH && y >= 0 && y < HEIGHT) inRoom[y * WIDTH + x] = 1;
  const candidates: [number, number][] = [];
  for (const roomsOnly of [true, false]) {
    for (let y = 0; y < HEIGHT; y++)
      for (let x = 0; x < WIDTH; x++)
        if (dungeon.getTile(x, y) === Tile.Floor
            && dist[y * WIDTH + x] >= CHEST_MIN_DIST
            && (!roomsOnly || inRoom[y * WIDTH + x]))
          candidates.push([x, y]);
    if (candidates.length) break;
  }

  const countHex = sha256Hex("rog-chest-count-v1\n" + anchor);
  const byte31 = parseInt(countHex.slice(62, 64), 16);
  const n = Math.min(1 + byte31 % CHEST_MAX, candidates.length);

  const res: Chest[] = [];
  for (let k = 0; k < n; k++) {
    const posHex = sha256Hex("rog-chest-pos-v1\n" + anchor + "\n" + k);
    const r = lemireReduce(hexU32(posHex), candidates.length);
    const [x, y] = candidates[r];
    res.push({
      index: k, x, y,
      itemId: chestLootMap(
        sha256Hex("rog-chest-item-v1\n" + anchor + "\n" + k), depth),
    });
    candidates.splice(r, 1);
  }
  return res;
}

/** A chest as the client tracks it in a run: whose it is. */
export interface RunChest extends Chest {
  /** Canonical participant index of the owner. */
  owner: number;
}

/**
 * Every participant's chests for a run.  `anchors[i]` and `entryDirs[i]`
 * are participant i's (canonical order); an empty anchor means none.
 */
export function runChests(dungeon: Dungeon, depth: number,
                          anchors: string[], entryDirs: string[]): RunChest[] {
  const out: RunChest[] = [];
  for (let i = 0; i < anchors.length; i++) {
    if (!anchors[i]) continue;
    for (const c of chestLayout(dungeon, anchors[i], entryDirs[i] ?? "", depth))
      out.push({ ...c, owner: i });
  }
  return out;
}
