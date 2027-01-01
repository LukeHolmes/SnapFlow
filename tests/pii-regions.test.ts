import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  clampBox,
  combineRedactionBoxes,
  displayRectToImageBox,
  isUsableManualBox,
  ManualBoxError,
  MAX_MANUAL_BOXES,
  normaliseBox,
  resolveSelectedIds,
  sanitiseManualBoxes,
} from '../src/shared/pii-regions';

const image = { width: 800, height: 600 };

test('normaliseBox orders corners for drags in any direction', () => {
  assert.deepEqual(normaliseBox({ x0: 50, y0: 40, x1: 10, y1: 5 }), { x0: 10, y0: 5, x1: 50, y1: 40 });
});

test('clampBox keeps regions inside the image', () => {
  assert.deepEqual(clampBox({ x0: -20, y0: 10, x1: 900, y1: 700 }, image), { x0: 0, y0: 10, x1: 800, y1: 600 });
});

test('displayRectToImageBox scales preview coordinates to device pixels', () => {
  // Preview shown at half size (400x300 CSS px for an 800x600 image).
  const box = displayRectToImageBox({ x: 100, y: 50 }, { x: 20, y: 10 }, { width: 400, height: 300 }, image);
  assert.deepEqual(box, { x0: 40, y0: 20, x1: 200, y1: 100 });
});

test('displayRectToImageBox clamps drags that leave the preview', () => {
  const box = displayRectToImageBox({ x: -10, y: 0 }, { x: 500, y: 400 }, { width: 400, height: 300 }, image);
  assert.deepEqual(box, { x0: 0, y0: 0, x1: 800, y1: 600 });
});

test('isUsableManualBox rejects click-sized regions', () => {
  assert.equal(isUsableManualBox({ x0: 10, y0: 10, x1: 11, y1: 40 }), false);
  assert.equal(isUsableManualBox({ x0: 10, y0: 10, x1: 30, y1: 20 }), true);
});

test('sanitiseManualBoxes validates, clamps and drops tiny regions', () => {
  assert.deepEqual(sanitiseManualBoxes(undefined, image), []);
  const boxes = sanitiseManualBoxes([
    { x0: 100, y0: 100, x1: 50, y1: 60 },
    { x0: 790, y0: 590, x1: 820, y1: 640 },
    { x0: 5, y0: 5, x1: 6, y1: 6 },
  ], image);
  assert.deepEqual(boxes, [
    { x0: 50, y0: 60, x1: 100, y1: 100 },
    { x0: 790, y0: 590, x1: 800, y1: 600 },
  ]);
});

test('sanitiseManualBoxes rejects malformed input', () => {
  assert.throws(() => sanitiseManualBoxes('nope', image), ManualBoxError);
  assert.throws(() => sanitiseManualBoxes([{ x0: 1, y0: 2, x1: 'x', y1: 4 }], image), ManualBoxError);
  assert.throws(() => sanitiseManualBoxes([{ x0: NaN, y0: 2, x1: 3, y1: 4 }], image), ManualBoxError);
  assert.throws(() => sanitiseManualBoxes([null], image), ManualBoxError);
  const tooMany = Array.from({ length: MAX_MANUAL_BOXES + 1 }, () => ({ x0: 0, y0: 0, x1: 10, y1: 10 }));
  assert.throws(() => sanitiseManualBoxes(tooMany, image), /Too many/);
});

test('resolveSelectedIds keeps legacy "all detections" when no selection is sent', () => {
  const detections = [{ id: 'a' }, { id: 'b' }];
  assert.deepEqual(resolveSelectedIds(detections, undefined), ['a', 'b']);
  assert.deepEqual(resolveSelectedIds(detections, {}), ['a', 'b']);
  assert.deepEqual(resolveSelectedIds(detections, { manualBoxes: [{ x0: 0, y0: 0, x1: 9, y1: 9 }] }), ['a', 'b']);
});

test('resolveSelectedIds honours an explicit selection, including an empty one', () => {
  const detections = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
  assert.deepEqual(resolveSelectedIds(detections, { selectedIds: ['b'] }), ['b']);
  // Every pre-filled region removed: nothing detected is burned.
  assert.deepEqual(resolveSelectedIds(detections, { selectedIds: [] }), []);
  // Unknown ids are ignored.
  assert.deepEqual(resolveSelectedIds(detections, { selectedIds: ['c', 'zzz'] }), ['c']);
});

test('combineRedactionBoxes merges detected and manual regions without duplicates', () => {
  const detected = [{ x0: 0, y0: 0, x1: 10, y1: 10 }];
  const manual = [{ x0: 0.2, y0: 0, x1: 10, y1: 10.1 }, { x0: 20, y0: 20, x1: 40, y1: 30 }];
  assert.deepEqual(combineRedactionBoxes(detected, manual), [
    { x0: 0, y0: 0, x1: 10, y1: 10 },
    { x0: 20, y0: 20, x1: 40, y1: 30 },
  ]);
  assert.deepEqual(combineRedactionBoxes([], manual).length, 2);
});
