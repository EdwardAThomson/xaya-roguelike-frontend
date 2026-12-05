/**
 * Tile renderer — draws dungeon tiles to canvas under the current skin
 * (skin.ts): the classic procedural sprites, ASCII glyphs, or DawnLike.
 */

import { Dungeon, Tile } from "../game/dungeon.js";
import { skin, TILE_SIZE } from "./skin.js";
import { drawSprite, animFrame, wallSprite as wallPiece, FLOOR_SPRITE, GATE_SPRITE,
         preloadSprites } from "./dawnlike.js";

export { TILE_SIZE };

/** The classic sprites are drawn for this size only. */
const CLASSIC_SIZE = 24;

/** Pre-rendered tile sprites (canvas elements). */
let wallSprite: HTMLCanvasElement;
let floorSprite: HTMLCanvasElement;
let gateSprite: HTMLCanvasElement;

/** Create the procedural tile sprites. */
export function initSprites(): void {
  preloadSprites();
  wallSprite = createWallSprite();
  floorSprite = createFloorSprite();
  gateSprite = createGateSprite();
}

function createWallSprite(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = CLASSIC_SIZE;
  c.height = CLASSIC_SIZE;
  const ctx = c.getContext("2d")!;

  // Base.
  ctx.fillStyle = "#555";
  ctx.fillRect(0, 0, CLASSIC_SIZE, CLASSIC_SIZE);

  // Brick pattern.
  ctx.fillStyle = "#444";
  ctx.fillRect(1, 1, 10, 5);
  ctx.fillRect(13, 1, 10, 5);
  ctx.fillRect(6, 8, 10, 5);
  ctx.fillRect(18, 8, 5, 5);
  ctx.fillRect(0, 8, 4, 5);
  ctx.fillRect(1, 15, 10, 5);
  ctx.fillRect(13, 15, 10, 5);

  // Mortar.
  ctx.fillStyle = "#333";
  ctx.fillRect(0, 0, CLASSIC_SIZE, 1);
  ctx.fillRect(0, 7, CLASSIC_SIZE, 1);
  ctx.fillRect(0, 14, CLASSIC_SIZE, 1);
  ctx.fillRect(0, 21, CLASSIC_SIZE, 1);
  ctx.fillRect(12, 0, 1, 7);
  ctx.fillRect(5, 7, 1, 7);
  ctx.fillRect(17, 7, 1, 7);
  ctx.fillRect(12, 14, 1, 7);

  return c;
}

function createFloorSprite(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = CLASSIC_SIZE;
  c.height = CLASSIC_SIZE;
  const ctx = c.getContext("2d")!;

  ctx.fillStyle = "#222";
  ctx.fillRect(0, 0, CLASSIC_SIZE, CLASSIC_SIZE);

  // Stone texture details.
  ctx.fillStyle = "#272727";
  ctx.fillRect(3, 3, 8, 6);
  ctx.fillRect(14, 12, 7, 5);
  ctx.fillRect(5, 16, 6, 4);

  ctx.fillStyle = "#1d1d1d";
  ctx.fillRect(2, 2, 1, 1);
  ctx.fillRect(18, 5, 1, 1);
  ctx.fillRect(8, 19, 1, 1);
  ctx.fillRect(15, 2, 1, 1);

  return c;
}

function createGateSprite(): HTMLCanvasElement {
  const c = document.createElement("canvas");
  c.width = CLASSIC_SIZE;
  c.height = CLASSIC_SIZE;
  const ctx = c.getContext("2d")!;

  // Dark background.
  ctx.fillStyle = "#111";
  ctx.fillRect(0, 0, CLASSIC_SIZE, CLASSIC_SIZE);

  // Gold glow.
  ctx.fillStyle = "#332800";
  ctx.fillRect(2, 2, CLASSIC_SIZE - 4, CLASSIC_SIZE - 4);

  // Iron bars.
  ctx.fillStyle = "#777";
  for (let x = 4; x < CLASSIC_SIZE; x += 6) {
    ctx.fillRect(x, 0, 2, CLASSIC_SIZE);
  }
  ctx.fillRect(0, 6, CLASSIC_SIZE, 2);
  ctx.fillRect(0, 16, CLASSIC_SIZE, 2);

  // Gold accent.
  ctx.fillStyle = "#daa520";
  ctx.fillRect(10, 10, 4, 4);

  return c;
}

/**
 * True when a wall tile borders something walkable (in any of the eight
 * directions).  Only those are drawn as walls by the ASCII and tile skins;
 * solid rock behind them stays dark, as in a classic roguelike.
 */
function isEdgeWall(d: Dungeon, x: number, y: number): boolean {
  if (d.getTile(x, y) !== Tile.Wall) return false;
  for (let dy = -1; dy <= 1; dy++)
    for (let dx = -1; dx <= 1; dx++)
      if ((dx || dy) && d.getTile(x + dx, y + dy) !== Tile.Wall) return true;
  return false;
}

/** Draw the tile at (x, y) of `dungeon` at pixel position (px, py). */
export function drawTile(ctx: CanvasRenderingContext2D, dungeon: Dungeon,
                         x: number, y: number, px: number, py: number,
                         alpha: number = 1.0): void {
  const tile = dungeon.getTile(x, y);
  ctx.globalAlpha = alpha;
  switch (skin()) {
    case "classic": drawClassic(ctx, tile, px, py); break;
    case "ascii":   drawAscii(ctx, dungeon, tile, x, y, px, py); break;
    case "tiles":
      if (!drawDawnLike(ctx, dungeon, tile, x, y, px, py))
        drawAscii(ctx, dungeon, tile, x, y, px, py);
      break;
  }
  ctx.globalAlpha = 1.0;
}

function drawClassic(ctx: CanvasRenderingContext2D, tile: Tile,
                     px: number, py: number): void {
  switch (tile) {
    case Tile.Wall:  ctx.drawImage(wallSprite, px, py); break;
    case Tile.Floor: ctx.drawImage(floorSprite, px, py); break;
    case Tile.Gate:  ctx.drawImage(gateSprite, px, py); break;
  }
}

function drawAscii(ctx: CanvasRenderingContext2D, dungeon: Dungeon,
                   tile: Tile, x: number, y: number,
                   px: number, py: number): void {
  const cx = px + TILE_SIZE / 2, cy = py + TILE_SIZE / 2;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  switch (tile) {
    case Tile.Wall:
      if (!isEdgeWall(dungeon, x, y)) return;
      ctx.fillStyle = "#8a8a8a";
      ctx.font = `bold ${TILE_SIZE - 4}px monospace`;
      ctx.fillText("#", cx, cy + 1);
      break;
    case Tile.Floor:
      ctx.fillStyle = "#4a4a4a";
      ctx.font = `${TILE_SIZE - 4}px monospace`;
      ctx.fillText("\u00b7", cx, cy);
      break;
    case Tile.Gate:
      // The gate's direction arrow is drawn on top by the caller; give it
      // a dim gold cell to sit on.
      ctx.fillStyle = "#2a2200";
      ctx.fillRect(px + 1, py + 1, TILE_SIZE - 2, TILE_SIZE - 2);
      break;
  }
}

/** Returns false while the sheets are still loading. */
function drawDawnLike(ctx: CanvasRenderingContext2D, dungeon: Dungeon,
                      tile: Tile, x: number, y: number,
                      px: number, py: number): boolean {
  switch (tile) {
    case Tile.Floor:
      return drawSprite(ctx, FLOOR_SPRITE, px, py, TILE_SIZE);
    case Tile.Gate:
      return drawSprite(ctx, FLOOR_SPRITE, px, py, TILE_SIZE)
          && drawSprite(ctx, GATE_SPRITE, px, py, TILE_SIZE, animFrame());
    case Tile.Wall: {
      if (!isEdgeWall(dungeon, x, y)) return true;
      const mask = (isEdgeWall(dungeon, x, y - 1) ? 1 : 0)
                 | (isEdgeWall(dungeon, x + 1, y) ? 2 : 0)
                 | (isEdgeWall(dungeon, x, y + 1) ? 4 : 0)
                 | (isEdgeWall(dungeon, x - 1, y) ? 8 : 0);
      return drawSprite(ctx, wallPiece(mask), px, py, TILE_SIZE);
    }
  }
  return true;
}
