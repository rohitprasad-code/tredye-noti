'use strict';

/**
 * Keeps a Mac awake while the market is open. An idle Mac sleeps after a minute or so on battery,
 * and a sleeping Mac polls nothing: on 23 and 24 Dec 2026 a whole session left under 30 of its 375
 * flow snapshots. From 09:00 to 16:05 IST on trading days this holds macOS's own `caffeinate -i`
 * (no idle sleep; the display may still turn off). It does not stop sleep from a closed lid or an
 * empty battery, and it cannot wake a Mac that is already asleep. KEEP_AWAKE=false turns it off.
 */

const { spawn } = require('node:child_process');
const { getISTParts, isTradingISTDay } = require('../market/hours');

const FROM_MIN = 9 * 60;
const TO_MIN = 16 * 60 + 5; // past the close: the rule-trend refresh starts at 15:50 and needs the network
const CHECK_MS = 20000; // well inside macOS's shortest idle-sleep setting (1 minute)

function inKeepAwakeWindow(nowMs = Date.now()) {
  const p = getISTParts(new Date(nowMs));
  return isTradingISTDay(p.weekday, p.dateStr) && p.minutesOfDay >= FROM_MIN && p.minutesOfDay < TO_MIN;
}

class KeepAwake {
  constructor({ platform = process.platform, env = process.env, now = Date.now, spawnFn = spawn } = {}) {
    this.enabled = platform === 'darwin' && String(env.KEEP_AWAKE || '').trim().toLowerCase() !== 'false';
    this.now = now;
    this.spawnFn = spawnFn;
    this.child = null;
    this.timer = null;
  }

  start() {
    if (!this.enabled || this.timer) return;
    this.check();
    this.timer = setInterval(() => this.check(), CHECK_MS);
    this.timer.unref?.();
  }

  /** Hold or release to match the clock; also restarts a caffeinate that died. */
  check() {
    if (!inKeepAwakeWindow(this.now())) return this.release();
    if (this.child) return;
    // -w: caffeinate ends with this process, so a crash or kill never leaves the Mac held awake
    const child = this.spawnFn('/usr/bin/caffeinate', ['-i', '-w', String(process.pid)], { stdio: 'ignore' });
    this.child = child;
    const gone = () => {
      if (this.child === child) this.child = null;
    };
    child.once('exit', gone);
    child.once('error', gone);
    child.unref?.();
  }

  release() {
    const child = this.child;
    this.child = null;
    child?.kill();
  }

  stop() {
    clearInterval(this.timer);
    this.timer = null;
    this.release();
  }
}

module.exports = { KeepAwake, inKeepAwakeWindow };
