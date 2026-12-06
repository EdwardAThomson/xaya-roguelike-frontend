/**
 * Visual skins.  Purely presentation: nothing here touches the engine, the
 * action log or anything settlement replays, so a skin can never change
 * what a run means.
 *
 *   classic -- the original procedural tiles with glyphs on discs (24px)
 *   ascii   -- a plain terminal look: # . glyphs, no discs, no sprites (24px)
 *   tiles   -- the DawnLike pixel-art tileset, 16px art drawn at 2x (32px)
 *
 * The choice is per browser and kept in localStorage.
 */


export type SkinId = "classic" | "ascii" | "tiles";

export const SKINS: { id: SkinId; label: string; tileSize: number }[] = [
  { id: "tiles",   label: "Tiles",   tileSize: 32 },
  { id: "ascii",   label: "ASCII",   tileSize: 24 },
  { id: "classic", label: "Classic", tileSize: 24 },
];

const STORAGE_KEY = "rog_skin";

function load(): SkinId {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    if (SKINS.some(s => s.id === v)) return v as SkinId;
  } catch { /* storage disabled: use the default */ }
  return "tiles";
}

let current: SkinId = load();

/** Pixel size of one map tile under the current skin (a live binding). */
export let TILE_SIZE: number = skinInfo(current).tileSize;

function skinInfo(id: SkinId) {
  return SKINS.find(s => s.id === id)!;
}

export function skin(): SkinId { return current; }

export function skinLabel(id: SkinId = current): string {
  return skinInfo(id).label;
}

export function setSkin(id: SkinId): void {
  current = id;
  TILE_SIZE = skinInfo(id).tileSize;
  try { localStorage.setItem(STORAGE_KEY, id); } catch { /* not persisted */ }
}

/** Switch to the next skin in the list and return it. */
export function cycleSkin(): SkinId {
  const i = SKINS.findIndex(s => s.id === current);
  setSkin(SKINS[(i + 1) % SKINS.length].id);
  return current;
}
