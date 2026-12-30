import { test, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { setTimeout as wait } from 'node:timers/promises';
import { DelayTimer, TRAY_DELAY_SECONDS, type DelayState } from '../src/main/capture/delay-timer';

let active: DelayTimer | null = null;
afterEach(() => { active?.cancel(); active = null; });

test('tray offers 2, 5 and 10 second delays', () => {
  assert.deepEqual([...TRAY_DELAY_SECONDS], [2, 5, 10]);
});

test('runs the capture once after the countdown and reports ticks', async () => {
  const ticks: number[] = [];
  const states: DelayState[] = [];
  let runs = 0;
  const timer: DelayTimer = new DelayTimer({
    onTick: n => ticks.push(n),
    onChange: () => states.push(timer.state),
  });
  active = timer;
  const started = Date.now();
  const result = timer.start(1, async () => { runs += 1; });
  assert.equal(timer.state, 'waiting');
  assert.equal(runs, 0);
  assert.equal(await result, true);
  assert.equal(runs, 1);
  assert.ok(Date.now() - started >= 950);
  assert.deepEqual(ticks, [1]);
  assert.deepEqual(states, ['waiting', 'capturing', 'idle']);
});

test('cancelling prevents the capture and allows a new countdown', async () => {
  const timer = new DelayTimer();
  active = timer;
  let runs = 0;
  const first = timer.start(5, async () => { runs += 1; });
  assert.equal(timer.remaining, 5);
  assert.equal(timer.cancel(), true);
  assert.equal(await first, false);
  assert.equal(runs, 0);
  assert.equal(timer.state, 'idle');
  assert.equal(timer.cancel(), false);

  const second = timer.start(5, async () => { runs += 1; });
  timer.cancel();
  assert.equal(await second, false);
  await wait(10);
  assert.equal(runs, 0);
});

test('rejects a second countdown while one is active', async () => {
  const timer = new DelayTimer();
  active = timer;
  const first = timer.start(5, async () => {});
  await assert.rejects(timer.start(2, async () => {}), /already in progress/);
  assert.equal(timer.remaining, 5);
  timer.cancel();
  await first;
});

test('rejects invalid delays', async () => {
  const timer = new DelayTimer();
  for (const seconds of [0, -1, 1.5, 61, Number.NaN]) {
    await assert.rejects(timer.start(seconds, async () => {}), /Delay must be/);
  }
  assert.equal(timer.state, 'idle');
});

test('resets to idle when the capture fails and cannot cancel mid-capture', async () => {
  const timer = new DelayTimer();
  active = timer;
  await assert.rejects(timer.start(1, async () => {
    assert.equal(timer.cancel(), false);
    throw new Error('no screen');
  }), /no screen/);
  assert.equal(timer.state, 'idle');
});
