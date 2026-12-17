// Pure yuv420p frame helpers for the 2x2 mosaic (DESIGN.md 6.2).
//
// A yuv420p frame of w x h is laid out as: Y plane (w*h), U plane (w/2 * h/2),
// V plane (w/2 * h/2). All coordinates and sizes must be even.

export const BLACK = Object.freeze({ y: 16, u: 128, v: 128 });
export const GREY = Object.freeze({ y: 60, u: 128, v: 128 });

/** Four tiles: top-left, top-right, bottom-left, bottom-right. */
export function layout(W, H) {
  const w = W / 2;
  const h = H / 2;
  return [
    { x: 0, y: 0, w, h },
    { x: w, y: 0, w, h },
    { x: 0, y: h, w, h },
    { x: w, y: h, w, h },
  ];
}

export function frameSize(w, h) {
  return (w * h * 3) / 2;
}

/** A new W x H yuv420p buffer filled black (Y=16, U=V=128). */
export function createCanvas(W, H) {
  const buf = Buffer.allocUnsafe(frameSize(W, H));
  buf.fill(BLACK.y, 0, W * H);
  buf.fill(BLACK.u, W * H);
  return buf;
}

/**
 * Copies a slot.w x slot.h yuv420p tile into the canvas at (slot.x, slot.y),
 * plane by plane and row by row.
 */
export function blitTile(canvas, W, H, tile, slot) {
  const { x, y, w, h } = slot;
  if (tile.length !== frameSize(w, h)) {
    throw new RangeError(`tile size ${tile.length} != ${frameSize(w, h)} for ${w}x${h}`);
  }
  // Y
  for (let r = 0; r < h; r++) {
    const src = r * w;
    tile.copy(canvas, (y + r) * W + x, src, src + w);
  }
  // U, V
  const cw = w >> 1;
  const ch = h >> 1;
  const CW = W >> 1;
  const tileU = w * h;
  const tileV = tileU + cw * ch;
  const canU = W * H;
  const canV = canU + CW * (H >> 1);
  const cx = x >> 1;
  const cy = y >> 1;
  for (let r = 0; r < ch; r++) {
    const src = r * cw;
    const dst = (cy + r) * CW + cx;
    tile.copy(canvas, canU + dst, tileU + src, tileU + src + cw);
    tile.copy(canvas, canV + dst, tileV + src, tileV + src + cw);
  }
}

/** Fills slot with a flat colour {y,u,v}. */
export function fillRect(canvas, W, H, slot, color) {
  const { x, y, w, h } = slot;
  for (let r = 0; r < h; r++) {
    const o = (y + r) * W + x;
    canvas.fill(color.y, o, o + w);
  }
  const cw = w >> 1;
  const ch = h >> 1;
  const CW = W >> 1;
  const canU = W * H;
  const canV = canU + CW * (H >> 1);
  const cx = x >> 1;
  const cy = y >> 1;
  for (let r = 0; r < ch; r++) {
    const o = (cy + r) * CW + cx;
    canvas.fill(color.u, canU + o, canU + o + cw);
    canvas.fill(color.v, canV + o, canV + o + cw);
  }
}

/** Average {y,u,v} of a rectangle inside a W x H yuv420p frame (tests/diagnostics). */
export function averageColor(frame, W, H, rect) {
  const { x, y, w, h } = rect;
  let sy = 0;
  for (let r = 0; r < h; r++) {
    const o = (y + r) * W + x;
    for (let i = 0; i < w; i++) sy += frame[o + i];
  }
  const cw = Math.max(1, w >> 1);
  const ch = Math.max(1, h >> 1);
  const CW = W >> 1;
  const canU = W * H;
  const canV = canU + CW * (H >> 1);
  let su = 0;
  let sv = 0;
  for (let r = 0; r < ch; r++) {
    const o = ((y >> 1) + r) * CW + (x >> 1);
    for (let i = 0; i < cw; i++) {
      su += frame[canU + o + i];
      sv += frame[canV + o + i];
    }
  }
  return { y: sy / (w * h), u: su / (cw * ch), v: sv / (cw * ch) };
}
