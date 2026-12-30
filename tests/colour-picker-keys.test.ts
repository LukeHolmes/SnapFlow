import { test } from 'node:test';
import assert from 'node:assert/strict';
import { formatRecentColour, movePickerCursor } from '../src/shared/colour-picker-keys';

const view = { width: 1000, height: 800 };

test('first arrow key starts the colour picker cursor at the centre', () => {
  assert.deepEqual(movePickerCursor(null, 'ArrowLeft', false, view), { x: 500, y: 400 });
});

test('arrow keys move one device pixel, or ten CSS pixels with Shift', () => {
  assert.deepEqual(movePickerCursor({ x: 10, y: 10 }, 'ArrowRight', false, view, 2), { x: 10.5, y: 10 });
  assert.deepEqual(movePickerCursor({ x: 10, y: 10 }, 'ArrowUp', false, view), { x: 10, y: 9 });
  assert.deepEqual(movePickerCursor({ x: 10, y: 10 }, 'ArrowDown', true, view), { x: 10, y: 20 });
  assert.deepEqual(movePickerCursor({ x: 10, y: 10 }, 'ArrowLeft', true, view), { x: 0, y: 10 });
});

test('keyboard cursor stays inside the display', () => {
  assert.deepEqual(movePickerCursor({ x: 0, y: 0 }, 'ArrowUp', true, view), { x: 0, y: 0 });
  assert.deepEqual(movePickerCursor({ x: 998, y: 799 }, 'ArrowRight', true, view), { x: 999, y: 799 });
  assert.deepEqual(movePickerCursor({ x: 998, y: 799 }, 'ArrowDown', true, view), { x: 998, y: 799 });
});

test('other keys do not move the cursor, and an invalid pixel ratio falls back to 1', () => {
  assert.equal(movePickerCursor({ x: 1, y: 1 }, 'Enter', false, view), null);
  assert.equal(movePickerCursor(null, 'h', false, view), null);
  assert.deepEqual(movePickerCursor({ x: 1, y: 1 }, 'ArrowRight', false, view, 0), { x: 2, y: 1 });
});

test('recent colours are copied in the selected format', () => {
  const c = { r: 255, g: 0, b: 0, hex: '#FF0000' };
  assert.equal(formatRecentColour(c, 'hex'), '#FF0000');
  assert.equal(formatRecentColour(c, 'rgb'), 'rgb(255, 0, 0)');
  assert.equal(formatRecentColour(c, 'hsl'), 'hsl(0, 100%, 50%)');
  assert.equal(formatRecentColour({ r: Number.NaN, g: 0, b: 0, hex: '#000000' }, 'rgb'), '#000000');
});
