import { test } from 'node:test';
import assert from 'node:assert/strict';
import { selectCaptureSource, selectDisplayForScreen } from '../src/main/capture/source-select';

const screen = { id: 'screen:0:0', name: 'Entire screen', display_id: '10' };
const second = { id: 'screen:1:0', name: 'Second screen', display_id: '20' };
const win = { id: 'window:42:0', name: 'Notes', display_id: '' };
const displays = [{ id: 10 }, { id: 20 }];

test('returns the explicitly selected window', () => {
  assert.equal(selectCaptureSource([screen, win], win.id), win);
});

test('fails instead of capturing the screen when the selected window was closed', () => {
  assert.throws(() => selectCaptureSource([screen, second], win.id), /no longer available/);
  assert.throws(() => selectCaptureSource([], win.id), /no longer available/);
});

test('uses the default screen only when no source was requested', () => {
  assert.equal(selectCaptureSource([win, screen]), screen);
  assert.equal(selectCaptureSource([win, screen], ''), screen);
  assert.equal(selectCaptureSource([win]), win);
  assert.throws(() => selectCaptureSource([]), /No capture source available/);
});

test('maps an explicitly selected screen to its display', () => {
  assert.deepEqual(selectDisplayForScreen(displays, [screen, second], second.id), { display: displays[1], source: second });
});

test('fails instead of capturing the primary display when the selected display is gone', () => {
  assert.throws(() => selectDisplayForScreen(displays, [screen], second.id), /no longer available/);
  assert.throws(() => selectDisplayForScreen([displays[0]], [screen, second], second.id), /display is no longer available/);
});

test('accepts an empty display id only when a single display is connected', () => {
  const unknown = { id: 'screen:2:0', display_id: '' };
  assert.equal(selectDisplayForScreen([displays[0]], [unknown], unknown.id).display, displays[0]);
  assert.throws(() => selectDisplayForScreen(displays, [unknown], unknown.id), /display is no longer available/);
});
