/**
 * Entity rendering — monsters, items, and player on canvas.
 */

import { TILE_SIZE } from "./tiles.js";
import { Camera } from "./camera.js";
import { Monster } from "../game/monsters.js";
import { GroundItem } from "../game/session.js";
import { lookupItem, ItemDef } from "../game/items.js";
import { skin } from "./skin.js";
import { drawSprite, animFrame, MONSTER_SPRITES, ITEM_SPRITES,
         PLAYER_SPRITES, SpriteRef } from "./dawnlike.js";

/** Classic roguelike glyphs for items, by slot/type, for the ASCII skin. */
function asciiItemGlyph(def: ItemDef): string {
  if (def.type === "weapon") return ")";
  if (def.type === "potion") return "!";
  if (def.slot === "ring") return "=";
  if (def.slot === "amulet") return "\"";
  if (def.type === "armor") return "[";
  if (def.id === "gold_coins") return "$";
  return "*";
}

function drawHpBar(ctx: CanvasRenderingContext2D, px: number, py: number,
                   hp: number, maxHp: number): void {
  if (hp >= maxHp) return;
  const barW = TILE_SIZE - 4;
  const barH = 3;
  const bx = px + 2;
  const by = py + TILE_SIZE - 5;
  ctx.fillStyle = "#333";
  ctx.fillRect(bx, by, barW, barH);
  ctx.fillStyle = "#c44";
  ctx.fillRect(bx, by, barW * (hp / maxHp), barH);
}

export function drawMonsters(ctx: CanvasRenderingContext2D, camera: Camera,
                              monsters: Monster[]): void {
  ctx.font = `bold ${TILE_SIZE - 6}px monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  const mode = skin();
  const frame = animFrame();
  for (const m of monsters) {
    if (!m.alive) continue;
    if (!camera.isVisible(m.x, m.y)) continue;

    const [px, py] = camera.toScreen(m.x, m.y);
    const sprite = MONSTER_SPRITES[m.name];

    if (!(mode === "tiles" && sprite
          && drawSprite(ctx, sprite, px, py, TILE_SIZE, frame))) {
      // Background circle (classic only; ASCII is glyph-on-black).
      if (mode === "classic") {
        ctx.fillStyle = "rgba(0,0,0,0.5)";
        ctx.beginPath();
        ctx.arc(px + TILE_SIZE / 2, py + TILE_SIZE / 2,
                TILE_SIZE / 2 - 1, 0, Math.PI * 2);
        ctx.fill();
      }
      ctx.fillStyle = m.color;
      ctx.fillText(m.symbol, px + TILE_SIZE / 2, py + TILE_SIZE / 2 + 1);
    }

    drawHpBar(ctx, px, py, m.hp, m.maxHp);
  }
}

export function drawGroundItems(ctx: CanvasRenderingContext2D, camera: Camera,
                                 items: GroundItem[]): void {
  ctx.font = `${TILE_SIZE - 8}px monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";

  for (const gi of items) {
    if (!camera.isVisible(gi.x, gi.y)) continue;

    const [px, py] = camera.toScreen(gi.x, gi.y);
    const def = lookupItem(gi.itemId);

    const mode = skin();
    const sprite = ITEM_SPRITES[gi.itemId];
    if (mode === "tiles" && sprite
        && drawSprite(ctx, sprite, px, py, TILE_SIZE)) continue;

    if (def) {
      ctx.fillStyle = def.color;
      const glyph = mode === "classic" ? def.icon : asciiItemGlyph(def);
      ctx.fillText(glyph, px + TILE_SIZE / 2, py + TILE_SIZE / 2);
    } else {
      ctx.fillStyle = "#ff0";
      ctx.fillText("!", px + TILE_SIZE / 2, py + TILE_SIZE / 2);
    }
  }
}

/** A caret just above the tile, pointing down at your own figure. */
function drawSelfCaret(ctx: CanvasRenderingContext2D, cx: number, py: number): void {
  const tip = py - 1;             // just above the tile
  const halfW = Math.max(3, TILE_SIZE / 6);
  const h = Math.max(4, TILE_SIZE / 5);
  ctx.fillStyle = "#fff";
  ctx.beginPath();
  ctx.moveTo(cx, tip);            // point, aimed at the figure
  ctx.lineTo(cx - halfW, tip - h);
  ctx.lineTo(cx + halfW, tip - h);
  ctx.closePath();
  ctx.fill();
}

export function drawPlayer(ctx: CanvasRenderingContext2D, camera: Camera,
                            x: number, y: number, color: string = "#daa520",
                            self: boolean = true,
                            sprite: SpriteRef = PLAYER_SPRITES.self): void {
  if (!camera.isVisible(x, y)) return;

  const [px, py] = camera.toScreen(x, y);
  const cx = px + TILE_SIZE / 2;
  const cy = py + TILE_SIZE / 2;
  const mode = skin();

  // Which one is YOU cannot rest on colour alone. Two figures on a floor of
  // coloured items is genuinely hard to read mid-fight, and it is
  // unreadable to anyone who does not separate gold from teal at all. So
  // in every skin your own figure gets a caret pointing down at you, and a
  // white ring where the skin has a disc to ring.

  if (mode === "tiles") {
    // A coloured disc under the feet says whose figure it is; the sprite
    // itself differs too (you, a partner, an opponent).
    const fy = py + TILE_SIZE - 5;
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(cx, fy, TILE_SIZE / 2 - 3, 4, 0, 0, Math.PI * 2);
    ctx.fill();
    if (self) {
      ctx.strokeStyle = "#fff";
      ctx.lineWidth = 2;
      ctx.stroke();
    }
    if (drawSprite(ctx, sprite, px, py, TILE_SIZE, animFrame())) {
      if (self) drawSelfCaret(ctx, cx, py);
      return;
    }
  }

  if (mode === "ascii") {
    ctx.fillStyle = color;
    ctx.font = `bold ${TILE_SIZE - 4}px monospace`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText("@", cx, cy + 1);
    if (self) drawSelfCaret(ctx, cx, py);
    return;
  }

  // Classic: a coloured disc with a black @.
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(cx, cy, TILE_SIZE / 2 - 2, 0, Math.PI * 2);
  ctx.fill();

  if (self) {
    ctx.strokeStyle = "#fff";
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(cx, cy, TILE_SIZE / 2 - 1, 0, Math.PI * 2);
    ctx.stroke();
    drawSelfCaret(ctx, cx, py);
  }

  ctx.fillStyle = "#000";
  ctx.font = `bold ${TILE_SIZE - 6}px monospace`;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.fillText("@", cx, cy + 1);
}

/**
 * Someone else in the run: deliberately WITHOUT the ring and caret, so the
 * marked figure is always you.  Teal for a co-op partner, red for a duel
 * opponent, because an enemy reading as a teammate is its own kind of
 * confusion.
 */
export function drawPartner(ctx: CanvasRenderingContext2D, camera: Camera,
                            x: number, y: number,
                            hostile: boolean = false): void {
  drawPlayer(ctx, camera, x, y, hostile ? "#d9534f" : "#3cb8b0", false,
             hostile ? PLAYER_SPRITES.opponent : PLAYER_SPRITES.partner);
}
