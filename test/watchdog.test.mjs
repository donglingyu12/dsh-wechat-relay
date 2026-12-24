import test from 'node:test';
import assert from 'node:assert/strict';
import { startActiveTimeWatchdog } from '../src/watchdog.mjs';

test('active-time watchdog ignores suspend gaps, then fires on accumulated active time', () => {
  let clock = 0;
  let tick = null;
  let cleared = false;
  let timeouts = 0;
  const wd = startActiveTimeWatchdog({
    limitMs: 5000,
    tickMs: 1,
    maxGapMs: 60000,
    now: () => clock,
    setIntervalFn: (fn) => { tick = fn; return { unref() {} }; },
    clearIntervalFn: () => { cleared = true; },
    onTimeout: () => { timeouts++; },
  });

  clock += 4000; tick();
  assert.equal(timeouts, 0);
  // Simulate the machine sleeping for one hour between ticks.
  clock += 3_600_000; tick();
  assert.equal(timeouts, 0);
  assert.equal(wd.activeMs, 4000);

  clock += 500; tick();
  clock += 500; tick();
  assert.equal(timeouts, 1);
  assert.equal(cleared, true);

  // A stopped watchdog must not fire again.
  wd.stop();
  clock += 5000; tick();
  assert.equal(timeouts, 1);
});

test('active-time watchdog stop prevents a pending timeout', () => {
  let tick = null;
  let timeouts = 0;
  const wd = startActiveTimeWatchdog({
    limitMs: 1000,
    now: () => 0,
    setIntervalFn: (fn) => { tick = fn; return { unref() {} }; },
    clearIntervalFn: () => {},
    onTimeout: () => { timeouts++; },
  });
  wd.stop();
  tick();
  assert.equal(timeouts, 0);
});
