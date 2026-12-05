/**
 * DawnLike sprite atlas for the "tiles" skin.
 *
 * The art is DawnLike v1.81 by DragonDePlatino (palette by DawnBringer),
 * CC-BY-SA 3.0; see assets/dawnlike/CREDITS.md.  Sheets are 16x16 cells
 * and are drawn at an integer scale with smoothing off, so pixels stay
 * crisp.  Character and door sheets come in two frames (`<name>0.png`,
 * `<name>1.png`) that we alternate for the idle animation.
 *
 * Nothing here is parity-critical: it only maps names to pictures.
 */

const BASE = "assets/dawnlike/";
export const CELL = 16;

/** A cell on a sheet.  `anim` sheets have a second frame file. */
export interface SpriteRef { sheet: string; x: number; y: number; anim?: boolean }

const images = new Map<string, HTMLImageElement>();
let onLoad: (() => void) | null = null;

/** Called whenever a sheet finishes loading, so the view can redraw. */
export function setSpriteLoadCallback(cb: () => void): void { onLoad = cb; }

function image(file: string): HTMLImageElement {
  let img = images.get(file);
  if (!img) {
    img = new Image();
    img.onload = () => onLoad?.();
    img.src = BASE + file;
    images.set(file, img);
  }
  return img;
}

function fileFor(ref: SpriteRef, frame: number): string {
  return ref.anim ? `${ref.sheet}${frame}.png` : `${ref.sheet}.png`;
}

/** Start loading every sheet a table below references. */
export function preloadSprites(): void {
  const refs: SpriteRef[] = [
    ...Object.values(MONSTER_SPRITES), ...Object.values(ITEM_SPRITES),
    ...Object.values(PLAYER_SPRITES), GATE_SPRITE, FLOOR_SPRITE,
    { sheet: "Objects/Wall", x: 0, y: 0 },
  ];
  for (const r of refs) {
    image(fileFor(r, 0));
    if (r.anim) image(fileFor(r, 1));
  }
}

/** Idle animation frame: flips twice a second. */
export function animFrame(): number {
  return Math.floor(performance.now() / 500) % 2;
}

/**
 * Draw `ref` into a `size`-pixel square at (px, py).  Returns false if the
 * sheet has not loaded yet, so the caller can fall back to a glyph.
 */
export function drawSprite(ctx: CanvasRenderingContext2D, ref: SpriteRef,
                           px: number, py: number, size: number,
                           frame: number = 0): boolean {
  const img = image(fileFor(ref, ref.anim ? frame : 0));
  if (!img.complete || img.naturalWidth === 0) return false;
  const smooth = ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(img, ref.x * CELL, ref.y * CELL, CELL, CELL, px, py, size, size);
  ctx.imageSmoothingEnabled = smooth;
  return true;
}

// --- Lookup tables -------------------------------------------------------
// Keyed by the monster's name and the item's id from monsters.ts/items.ts.
// A missing entry falls back to the glyph, so adding a monster or an item
// never breaks rendering.

const ch = (sheet: string, x: number, y: number): SpriteRef =>
  ({ sheet: `Characters/${sheet}`, x, y, anim: true });
const it = (sheet: string, x: number, y: number): SpriteRef =>
  ({ sheet: `Items/${sheet}`, x, y });

export const MONSTER_SPRITES: Record<string, SpriteRef> = {
  "Giant Rat":    ch("Rodent", 0, 1),
  "Giant Spider": ch("Pest", 2, 2),
  "Cave Bat":     ch("Avian", 0, 11),
  "Goblin":       ch("Player", 0, 14),
  "Skeleton":     ch("Undead", 0, 2),
  "Kobold":       ch("Reptile", 0, 0),
  "Wolf":         ch("Dog", 0, 1),
  "Orc Warrior":  ch("Player", 2, 12),
  "Specter":      ch("Undead", 0, 4),
  "Centaur":      ch("Humanoid", 1, 13),
  "Minotaur":     ch("Humanoid", 0, 1),
  "Dark Mage":    ch("Humanoid", 0, 2),
};

/** You, a co-op partner, and a duel opponent each get their own figure. */
export const PLAYER_SPRITES = {
  self:     ch("Player", 3, 3),
  partner:  ch("Player", 1, 3),
  opponent: ch("Player", 0, 11),
};

export const ITEM_SPRITES: Record<string, SpriteRef> = {
  dagger:                it("ShortWep", 0, 0),
  short_sword:           it("MedWep", 0, 0),
  iron_sword:            it("MedWep", 3, 0),
  long_sword:            it("LongWep", 0, 1),
  scimitar:              it("ShortWep", 1, 1),
  battle_axe:            it("MedWep", 1, 1),
  mace:                  it("ShortWep", 0, 4),
  staff:                 it("Wand", 0, 1),
  leather_cap:           it("Hat", 0, 1),
  iron_helmet:           it("Hat", 1, 1),
  leather_armor:         it("Armor", 0, 6),
  studded_leather:       it("Armor", 0, 7),
  scale_mail:            it("Armor", 0, 8),
  chainmail:             it("Armor", 2, 8),
  plate_armor:           it("Armor", 2, 6),
  leather_boots:         it("Boot", 2, 0),
  iron_boots:            it("Boot", 6, 0),
  reinforced_boots:      it("Boot", 5, 0),
  wooden_shield:         it("Shield", 0, 0),
  reinforced_shield:     it("Shield", 5, 0),
  iron_shield:           it("Shield", 4, 0),
  tower_shield:          it("Shield", 6, 0),
  silver_ring:           it("Ring", 1, 0),
  ring_of_protection:    it("Ring", 2, 1),
  ring_of_strength:      it("Ring", 0, 0),
  bone_necklace:         it("Amulet", 3, 1),
  amulet_of_health:      it("Amulet", 2, 0),
  health_potion:         it("Potion", 0, 0),
  greater_health_potion: it("Potion", 4, 0),
  mana_potion:           it("Potion", 7, 0),
  gold_coins:            it("Money", 0, 0),
};

/** Grey stone floor (the centre of one of Floor.png's 3x3 blocks). */
export const FLOOR_SPRITE: SpriteRef = { sheet: "Objects/Floor", x: 1, y: 10 };

/** A swirling portal for a gate; Door0/Door1 animate it. */
export const GATE_SPRITE: SpriteRef = { sheet: "Objects/Door", x: 1, y: 5, anim: true };

/**
 * Walls autotile.  Each wall set on Wall.png is a 7x3 block of line
 * pieces; WALL_BLOCK picks the set (grey brick).  The piece is chosen from
 * which of the four orthogonal neighbours are also drawn walls, as a mask
 * N=1, E=2, S=4, W=8.
 */
const WALL_BLOCK = { x: 0, y: 9 };
const WALL_PIECES: [number, number][] = [
  /* 0  .    */ [3, 0],   // lone pillar
  /* 1  N    */ [0, 1],
  /* 2  E    */ [1, 0],
  /* 3  NE   */ [0, 2],   // bottom-left corner
  /* 4  S    */ [0, 1],
  /* 5  NS   */ [0, 1],   // vertical
  /* 6  ES   */ [0, 0],   // top-left corner
  /* 7  NES  */ [3, 1],   // tee pointing right
  /* 8  W    */ [1, 0],
  /* 9  NW   */ [2, 2],   // bottom-right corner
  /* 10 EW   */ [1, 0],   // horizontal
  /* 11 NEW  */ [4, 2],   // tee pointing up
  /* 12 SW   */ [2, 0],   // top-right corner
  /* 13 NSW  */ [5, 1],   // tee pointing left
  /* 14 ESW  */ [4, 0],   // tee pointing down
  /* 15 NESW */ [4, 1],   // cross
];

export function wallSprite(mask: number): SpriteRef {
  const [x, y] = WALL_PIECES[mask & 15];
  return { sheet: "Objects/Wall", x: WALL_BLOCK.x + x, y: WALL_BLOCK.y + y };
}
