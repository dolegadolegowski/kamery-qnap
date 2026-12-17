import { test } from 'node:test';
import assert from 'node:assert/strict';
import { layout, frameSize, createCanvas, blitTile, fillRect, averageColor, BLACK, GREY } from '../src/mosaic/compositor.js';

test('layout returns 4 quadrants', () => {
  assert.deepEqual(layout(1920, 1080), [
    { x: 0, y: 0, w: 960, h: 540 },
    { x: 960, y: 0, w: 960, h: 540 },
    { x: 0, y: 540, w: 960, h: 540 },
    { x: 960, y: 540, w: 960, h: 540 },
  ]);
});

test('frameSize is w*h*3/2', () => {
  assert.equal(frameSize(1920, 1080), 3110400);
  assert.equal(frameSize(960, 540), 777600);
  assert.equal(frameSize(4, 2), 12);
});

test('colours', () => {
  assert.deepEqual(BLACK, { y: 16, u: 128, v: 128 });
  assert.deepEqual(GREY, { y: 60, u: 128, v: 128 });
  assert.ok(Object.isFrozen(BLACK) && Object.isFrozen(GREY));
});

test('createCanvas is black', () => {
  const W = 8;
  const H = 4;
  const c = createCanvas(W, H);
  assert.equal(c.length, frameSize(W, H));
  assert.ok(c.subarray(0, W * H).every((b) => b === 16));
  assert.ok(c.subarray(W * H).every((b) => b === 128));
});

/** tile with Y = base + index, U = 200 + index, V = 100 + index */
function patternTile(w, h, base) {
  const t = Buffer.alloc(frameSize(w, h));
  for (let i = 0; i < w * h; i++) t[w * h * 0 + i] = base + i;
  const cs = (w / 2) * (h / 2);
  for (let i = 0; i < cs; i++) {
    t[w * h + i] = 200 + i;
    t[w * h + cs + i] = 100 + i;
  }
  return t;
}

test('blitTile copies Y/U/V planes into the right place', () => {
  const W = 8;
  const H = 4;
  const slots = layout(W, H); // tiles 4x2
  const canvas = createCanvas(W, H);
  const tile = patternTile(4, 2, 1); // Y 1..8, U 200,201, V 100,101
  blitTile(canvas, W, H, tile, slots[3]); // bottom-right
  // Y plane rows 2..3, cols 4..7
  const Y = [...canvas.subarray(0, W * H)];
  assert.deepEqual(Y, [
    16, 16, 16, 16, 16, 16, 16, 16,
    16, 16, 16, 16, 16, 16, 16, 16,
    16, 16, 16, 16, 1, 2, 3, 4,
    16, 16, 16, 16, 5, 6, 7, 8,
  ]);
  // U plane is 4x2: row 1, cols 2..3
  const U = [...canvas.subarray(W * H, W * H + 8)];
  assert.deepEqual(U, [128, 128, 128, 128, 128, 128, 200, 201]);
  const V = [...canvas.subarray(W * H + 8, W * H + 16)];
  assert.deepEqual(V, [128, 128, 128, 128, 128, 128, 100, 101]);

  // top-right tile
  const c2 = createCanvas(W, H);
  blitTile(c2, W, H, patternTile(4, 2, 50), slots[1]);
  assert.deepEqual([...c2.subarray(0, 8)], [16, 16, 16, 16, 50, 51, 52, 53]);
  assert.deepEqual([...c2.subarray(8, 16)], [16, 16, 16, 16, 54, 55, 56, 57]);
  assert.deepEqual([...c2.subarray(W * H, W * H + 4)], [128, 128, 200, 201]);
});

test('blitTile rejects a wrong tile size', () => {
  const canvas = createCanvas(8, 4);
  assert.throws(() => blitTile(canvas, 8, 4, Buffer.alloc(5), layout(8, 4)[0]), RangeError);
});

test('fillRect fills only the slot', () => {
  const W = 16;
  const H = 8;
  const slots = layout(W, H);
  const canvas = createCanvas(W, H);
  fillRect(canvas, W, H, slots[2], GREY);
  const avg = (i) => averageColor(canvas, W, H, slots[i]);
  assert.deepEqual(avg(2), { y: 60, u: 128, v: 128 });
  for (const i of [0, 1, 3]) assert.deepEqual(avg(i), { y: 16, u: 128, v: 128 });
  fillRect(canvas, W, H, slots[1], { y: 81, u: 90, v: 240 });
  assert.deepEqual(avg(1), { y: 81, u: 90, v: 240 });
  assert.deepEqual(avg(0), { y: 16, u: 128, v: 128 });
  assert.deepEqual(avg(2), { y: 60, u: 128, v: 128 });
});

test('full-size blit round trip keeps every pixel', () => {
  const W = 1920;
  const H = 1080;
  const slots = layout(W, H);
  const canvas = createCanvas(W, H);
  const tile = Buffer.alloc(frameSize(960, 540));
  for (let i = 0; i < tile.length; i++) tile[i] = (i * 7) & 0xff;
  blitTile(canvas, W, H, tile, slots[1]);
  // read the tile back out of the canvas
  const back = Buffer.alloc(tile.length);
  for (let r = 0; r < 540; r++) canvas.copy(back, r * 960, r * W + 960, r * W + 1920);
  const cw = 480;
  for (let r = 0; r < 270; r++) {
    canvas.copy(back, 960 * 540 + r * cw, W * H + r * 960 + 480, W * H + r * 960 + 960);
    canvas.copy(back, 960 * 540 + cw * 270 + r * cw, W * H * 1.25 + r * 960 + 480, W * H * 1.25 + r * 960 + 960);
  }
  assert.ok(back.equals(tile));
});
