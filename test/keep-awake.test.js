'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { EventEmitter } = require('node:events');
const { KeepAwake, inKeepAwakeWindow } = require('../src/service/keep-awake');

const at = s => Date.parse(`${s}+05:30`);

function make(options = {}) {
  const calls = [];
  const clock = { ms: at('2026-12-29T11:00:00') };
  const ka = new KeepAwake({
    platform: 'darwin',
    env: {},
    now: () => clock.ms,
    spawnFn: (cmd, args) => {
      const child = new EventEmitter();
      child.killed = false;
      child.kill = () => (child.killed = true);
      calls.push({ cmd, args, child });
      return child;
    },
    ...options,
  });
  return { ka, calls, clock };
}

test('the keep-awake window is 09:00 to 16:05 IST on trading days only', () => {
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-29T08:59:59')), false);
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-29T09:00:00')), true);
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-29T15:50:00')), true, 'rule-trend refresh');
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-29T16:04:59')), true);
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-29T16:05:00')), false);
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-27T11:00:00')), false, 'Sunday');
  assert.strictEqual(inKeepAwakeWindow(at('2026-12-25T11:00:00')), false, 'Christmas');
});

test('it holds one caffeinate tied to this process, replaces a dead one, and lets go after the close', () => {
  const { ka, calls, clock } = make();
  ka.check();
  ka.check();
  assert.strictEqual(calls.length, 1);
  assert.strictEqual(calls[0].cmd, '/usr/bin/caffeinate');
  assert.deepStrictEqual(calls[0].args, ['-i', '-w', String(process.pid)]);

  calls[0].child.emit('exit', 0);
  ka.check();
  assert.strictEqual(calls.length, 2);

  // a missing caffeinate must not crash the app
  calls[1].child.emit('error', new Error('ENOENT'));
  ka.check();
  assert.strictEqual(calls.length, 3);

  clock.ms = at('2026-12-29T16:05:00');
  ka.check();
  assert.strictEqual(calls[2].child.killed, true);
  assert.strictEqual(ka.child, null);
});

test('stop() releases it; KEEP_AWAKE=false and other systems never start it', () => {
  const { ka, calls } = make();
  ka.start();
  ka.stop();
  assert.strictEqual(calls[0].child.killed, true);
  assert.strictEqual(ka.timer, null);

  for (const options of [{ env: { KEEP_AWAKE: 'false' } }, { platform: 'linux' }]) {
    const off = make(options);
    off.ka.start();
    assert.strictEqual(off.calls.length, 0);
    assert.strictEqual(off.ka.timer, null);
  }
});
