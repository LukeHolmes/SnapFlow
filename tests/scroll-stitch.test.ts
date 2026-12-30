import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PNG } from 'pngjs';
import { stitchScrollFrames } from '../src/main/capture/stitch';

const W = 120;

function solidBand(height: number, r: number, g: number, b: number, topStripe?: { y0: number; y1: number; r: number; g: number; b: number }): PNG {
  const png = new PNG({ width: W, height, colorType: 6 });
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      png.data[i] = r;
      png.data[i + 1] = g;
      png.data[i + 2] = b;
      png.data[i + 3] = 255;
    }
  }
  if (topStripe) {
    for (let y = topStripe.y0; y < topStripe.y1; y += 1) {
      for (let x = 0; x < W; x += 1) {
        const i = (y * W + x) * 4;
        png.data[i] = topStripe.r;
        png.data[i + 1] = topStripe.g;
        png.data[i + 2] = topStripe.b;
      }
    }
  }
  return png;
}

test('stitchScrollFrames dedupes a shared overlap band between frames', () => {
  // The original fixture used two identical uniform frames; v2 deliberately
  // collapses identical consecutive frames, so give the second frame new content.
  const overlap = 40;
  const unique = 80;
  const frame1 = solidBand(unique + overlap, 30, 120, 200);
  const frame2 = solidBand(unique + overlap, 30, 120, 200, { y0: overlap, y1: unique + overlap, r: 200, g: 120, b: 30 });

  const result = stitchScrollFrames([frame1, frame2]);
  assert.equal(result.frameCount, 2);
  assert.ok(result.confidence > 0.6, `expected high confidence, got ${result.confidence}`);
  assert.equal(result.width, W);
  assert.ok(result.height < frame1.height + frame2.height, 'stitched height should be shorter than naive concat');
  assert.ok(result.height >= unique + unique, 'stitched height should keep unique content from both frames');
  assert.equal(result.warnings.length, 0);
});

test('stitchScrollFrames warns when overlaps are unreliable', () => {
  const frame1 = solidBand(100, 11, 22, 33);
  const frame2 = solidBand(100, 200, 80, 10);

  const result = stitchScrollFrames([frame1, frame2]);
  assert.ok(result.warnings.length > 0);
  assert.ok(result.confidence < 0.6);
});

test('stitchScrollFrames rejects empty input', () => {
  assert.throws(() => stitchScrollFrames([]), /No frames captured/);
});

// ---- scrolling capture v2 ----
// A tall virtual page where every row has its own colour, so alignment is unambiguous.
function pageRow(y: number): [number, number, number] {
  const v = (y * 2654435761) % 4294967296;
  return [40 + (v % 200), 40 + ((v >>> 8) % 200), 40 + ((v >>> 16) % 200)];
}

interface FrameSpec { start: number; height: number; header?: number; footer?: number }
function pageFrame({ start, height, header = 0, footer = 0 }: FrameSpec): PNG {
  const png = new PNG({ width: W, height, colorType: 6 });
  for (let y = 0; y < height; y += 1) {
    let rgb: [number, number, number];
    if (y < header) rgb = (Math.floor(y / 3) % 2 === 0) ? [250, 200, 20] : [20, 20, 90];
    else if (y >= height - footer) rgb = (Math.floor(y / 4) % 2 === 0) ? [10, 180, 160] : [200, 30, 120];
    else rgb = pageRow(start + (y - header));
    for (let x = 0; x < W; x += 1) {
      const i = (y * W + x) * 4;
      // add a horizontal pattern so rows carry detail
      const stripe = (x % 16) < 8 ? 0 : 12;
      png.data[i] = Math.max(0, rgb[0] - stripe);
      png.data[i + 1] = Math.max(0, rgb[1] - stripe);
      png.data[i + 2] = Math.max(0, rgb[2] - stripe);
      png.data[i + 3] = 255;
    }
  }
  return png;
}

test('v2: aligns overlap to the pixel instead of 8px steps', () => {
  const f1 = pageFrame({ start: 0, height: 300 });
  const f2 = pageFrame({ start: 213, height: 300 }); // overlap 87, not a multiple of 8
  const result = stitchScrollFrames([f1, f2]);
  assert.equal(result.warnings.filter(w => /Low-confidence/.test(w)).length, 0);
  assert.equal(result.height, 513, `expected exact stitched height, got ${result.height}`);
});

test('v2: skips duplicate frames captured while scrolling paused', () => {
  const f1 = pageFrame({ start: 0, height: 300 });
  const f2 = pageFrame({ start: 200, height: 300 });
  const f3 = pageFrame({ start: 400, height: 300 });
  const result = stitchScrollFrames([f1, f2, pageFrame({ start: 200, height: 300 }), f3]);
  assert.equal(result.frameCount, 3);
  assert.ok(result.warnings.some(w => /Skipped 1 duplicate frame/.test(w)), result.warnings.join(' | '));
  assert.equal(result.height, 700);
});

test('v2: sticky header is kept once and not repeated between frames', () => {
  const header = 30;
  const f1 = pageFrame({ start: 0, height: 300, header });
  const f2 = pageFrame({ start: 180, height: 300, header });
  const f3 = pageFrame({ start: 360, height: 300, header });
  const result = stitchScrollFrames([f1, f2, f3]);
  // header + content rows 0..630 + nothing else
  assert.equal(result.height, header + 360 + (300 - header), `height ${result.height}; warnings: ${result.warnings.join(' | ')}`);
  assert.ok(result.warnings.some(w => /fixed 30px header/.test(w)), result.warnings.join(' | '));
  // The header rows appear only at the top.
  const px = (png: PNG, x: number, y: number) => Array.from(png.data.slice((y * png.width + x) * 4, (y * png.width + x) * 4 + 3));
  assert.deepEqual(px(result.png, 3, 5), px(f1, 3, 5));
  // Row just after where frame 2 starts should be page content, not the header colour.
  assert.deepEqual(px(result.png, 3, header + 180), px(f2, 3, header));
});

test('v2: sticky footer is kept once at the bottom', () => {
  const footer = 24;
  const f1 = pageFrame({ start: 0, height: 300, footer });
  const f2 = pageFrame({ start: 200, height: 300, footer });
  const result = stitchScrollFrames([f1, f2]);
  assert.ok(result.warnings.some(w => /fixed 24px footer/.test(w)), result.warnings.join(' | '));
  assert.equal(result.height, (300 - footer) + 200 + footer);
  const px = (png: PNG, x: number, y: number) => Array.from(png.data.slice((y * png.width + x) * 4, (y * png.width + x) * 4 + 3));
  assert.deepEqual(px(result.png, 3, result.height - 3), px(f2, 3, f2.height - 3));
});

test('v2: plain frames without fixed bars are stitched as before', () => {
  const f1 = pageFrame({ start: 0, height: 300 });
  const f2 = pageFrame({ start: 150, height: 300 });
  const result = stitchScrollFrames([f1, f2]);
  assert.equal(result.height, 450);
  assert.equal(result.warnings.length, 0, result.warnings.join(' | '));
});

test('v2: identical consecutive uniform frames collapse into one', () => {
  const frame1 = solidBand(120, 30, 120, 200);
  const frame2 = solidBand(120, 30, 120, 200);
  const result = stitchScrollFrames([frame1, frame2]);
  assert.equal(result.frameCount, 1);
  assert.equal(result.height, 120);
  assert.ok(result.warnings.some(w => /Skipped 1 duplicate frame/.test(w)));
});

test('v2: aligns small scroll steps with large overlaps', () => {
  const result = stitchScrollFrames([pageFrame({ start: 0, height: 300 }), pageFrame({ start: 45, height: 300 })]);
  assert.equal(result.height, 345);
});
