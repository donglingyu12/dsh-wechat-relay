/**
 * A wall-clock timeout is wrong for a desktop bot: when Windows/macOS suspends
 * the machine (or the process is suspended), Node timers fire as soon as the
 * process resumes, even though no work happened in between.
 *
 * This watchdog accumulates only "active" time. A gap between ticks longer than
 * maxGapMs is treated as a suspend/clock jump and is not charged to the budget.
 */
export function startActiveTimeWatchdog({
  limitMs,
  tickMs = 1000,
  maxGapMs = 60000,
  onTimeout,
  now = Date.now,
  setIntervalFn = setInterval,
  clearIntervalFn = clearInterval,
}) {
  let last = now();
  let active = 0;
  let fired = false;
  const timer = setIntervalFn(() => {
    const current = now();
    const delta = current - last;
    last = current;
    if (delta > 0 && delta <= maxGapMs) active += delta;
    if (!fired && active >= limitMs) {
      fired = true;
      clearIntervalFn(timer);
      onTimeout();
    }
  }, tickMs);
  if (typeof timer?.unref === 'function') timer.unref();
  return {
    stop() {
      if (fired) return;
      fired = true;
      clearIntervalFn(timer);
    },
    get activeMs() { return active; },
  };
}
