'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { TredyeFlowService } = require('../src/service/flow-service');
const { createOutcomeSeed, advanceOutcome } = require('../src/engine/outcomes');

const DAY = '2026-12-30';
const at = hm => Date.parse(`${DAY}T${hm}:00+05:30`);
const bar = (hm, close) => [at(hm) / 1000, close, close, close, close, 100];

function makeService(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tredye-close-'));
  fs.writeFileSync(path.join(dir, '.env'), '');
  const svc = new TredyeFlowService({ dryRun: true, dbPath: path.join(dir, 'flow.db'), envPath: path.join(dir, '.env') });
  t.after(() => {
    svc.store.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return svc;
}

function addAlert(svc, symbol, patch = {}) {
  const alert = { symbol, type: 'NEW_STRONG_FLOW', side: 'BULL', title: 't', message: 'm', ltp: 100, createdAt: at('14:00') };
  const id = svc.store.insertAlert(alert);
  svc.store.insertOutcome({ ...createOutcomeSeed(id, alert, 'UPSTOX_LIVE'), ...patch });
  return () => ({ ...svc.store.db.prepare('SELECT * FROM alert_outcomes WHERE alert_id = ?').get(id) });
}

test('after the close the day is settled without waiting for the next session', t => {
  const svc = makeService(t);
  const row = addAlert(svc, 'AAA');
  svc.state.sourceMode = 'UPSTOX_LIVE';
  svc.state.detailBySymbol.set('AAA', { candle_min: 3, candles: [bar('14:03', 101), bar('15:27', 102)] });
  svc.isPolling = true;
  assert.strictEqual(svc.settleAfterClose(), 0, 'never during a poll');
  svc.isPolling = false;
  assert.strictEqual(svc.settleAfterClose(), 1);
  assert.strictEqual(row().status, 'DONE');
  assert.strictEqual(row().ret_close, 2);
  assert.strictEqual(svc.settleAfterClose(), 0, 'nothing left to do');
});

test('results lost while the Mac slept come back from the cached history; others stay incomplete', t => {
  const svc = makeService(t);
  const lost = addAlert(svc, 'M&M', { status: 'INCOMPLETE' });
  const noFile = addAlert(svc, 'EXTRA', { status: 'INCOMPLETE' });
  const noDay = addAlert(svc, 'BBB', { status: 'INCOMPLETE' });
  const demo = addAlert(svc, 'M&M', { status: 'INCOMPLETE', source_mode: 'DEMO' });
  fs.mkdirSync(svc.candleCacheDir, { recursive: true });
  const save = (sym, candles) => fs.writeFileSync(path.join(svc.candleCacheDir, `${sym}.json`), JSON.stringify({ symbol: sym, candles }));
  save('M&M', [bar('14:03', 99), bar('14:57', 98), bar('15:27', 97)]);
  save('BBB', [[at('15:27') / 1000 - 86400, 97, 97, 97, 97, 1]]);

  let runs = 0;
  const recover = svc.recoverOutcomes.bind(svc);
  svc.recoverOutcomes = () => { runs++; return recover(at('16:00')); };
  svc.recoverOnce(undefined);
  assert.strictEqual(runs, 0, 'no history yet');
  svc.recoverOnce(DAY);
  svc.recoverOnce(DAY);
  assert.strictEqual(runs, 1, 'once per session');
  assert.strictEqual(lost().status, 'DONE');
  assert.strictEqual(lost().ret_close, -3);
  assert.strictEqual(lost().ret_60m, -2);
  for (const r of [noFile, noDay, demo]) assert.strictEqual(r().status, 'INCOMPLETE');
});

test('trades after 15:30 never count towards an alert result', () => {
  const alert = { symbol: 'A', type: 'IN_ZONE', side: 'BULL', ltp: 100, createdAt: at('14:00') };
  const seed = createOutcomeSeed(1, alert, 'UPSTOX_LIVE');
  const done = advanceOutcome(seed, { candles: [bar('15:27', 101), bar('15:39', 150)], candleMin: 3, nowMs: at('16:00') });
  assert.strictEqual(done.ret_close, 1);
  assert.strictEqual(done.mfe_pct, 1);
});
