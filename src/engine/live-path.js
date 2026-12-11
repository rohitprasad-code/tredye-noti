'use strict';

const { toCandleTuple } = require('./orderblocks');

const IST_MS = 5.5 * 3600 * 1000;
const OPEN_MIN = 9 * 60 + 15;
const CLOSE_MIN = 15 * 60 + 30;

const istDay = ms => new Date(ms + IST_MS).toISOString().slice(0, 10);
const istMinute = ms => {
  const d = new Date(ms + IST_MS);
  return d.getUTCHours() * 60 + d.getUTCMinutes();
};

/**
 * Today's intraday candles for every symbol, built from live ticks and backfilled once from
 * Upstox's intraday candles. Keyed by session slot (09:15 + slot × iv minutes), so a backfilled
 * bar and live ticks for the same slot merge instead of duplicating. A new IST day starts empty.
 */
class LivePathTracker {
  constructor({ intervalMin = 1 } = {}) {
    this.iv = intervalMin;
    this.bySymbol = new Map(); // sym -> { day, seeded, bars: Map(slot -> [o, h, l, c, v]) }
  }

  _slot(ms) {
    const m = istMinute(ms);
    if (m < OPEN_MIN || m >= CLOSE_MIN) return -1;
    return Math.floor((m - OPEN_MIN) / this.iv);
  }

  _state(sym, day) {
    let st = this.bySymbol.get(sym);
    if (!st || st.day !== day) {
      st = { day, seeded: false, bars: new Map() };
      this.bySymbol.set(sym, st);
    }
    return st;
  }

  /** Backfill from intraday candles (Upstox objects or tuples) of the given IST day. */
  seed(sym, candles, nowMs = Date.now()) {
    const day = istDay(nowMs);
    const st = this._state(sym, day);
    for (const raw of candles || []) {
      const c = toCandleTuple(raw);
      if (!c || !Number.isFinite(c[4])) continue;
      const ms = c[0] * 1000;
      if (istDay(ms) !== day) continue;
      const slot = this._slot(ms);
      if (slot < 0) continue;
      const live = st.bars.get(slot);
      // a slot already built from live ticks keeps its live close and widens its range
      if (live) st.bars.set(slot, [c[1], Math.max(c[2], live[1]), Math.min(c[3], live[2]), live[3], Math.max(c[5] || 0, live[4])]);
      else st.bars.set(slot, [c[1], c[2], c[3], c[4], c[5] || 0]);
    }
    st.seeded = true;
    this.dirty = true;
  }

  isSeeded(sym, nowMs = Date.now()) {
    const st = this.bySymbol.get(sym);
    return Boolean(st && st.day === istDay(nowMs) && st.seeded);
  }

  /**
   * One live trade price. `vtt` (the feed's cumulative day volume), when given, adds the volume
   * traded since the previous tick to the bar, so tick-built bars are not volume-less.
   */
  tick(sym, ltp, nowMs = Date.now(), vtt = null) {
    const p = Number(ltp);
    if (!sym || !(p > 0)) return;
    const slot = this._slot(nowMs);
    if (slot < 0) return;
    const st = this._state(sym, istDay(nowMs));
    const cum = Number(vtt);
    let dv = 0;
    if (Number.isFinite(cum) && cum > 0) {
      if (Number.isFinite(st.lastVtt) && cum >= st.lastVtt) dv = cum - st.lastVtt;
      st.lastVtt = cum;
    }
    const b = st.bars.get(slot);
    if (!b) st.bars.set(slot, [p, p, p, p, dv]);
    else {
      b[1] = Math.max(b[1], p);
      b[2] = Math.min(b[2], p);
      b[3] = p;
      b[4] += dv;
    }
    this.dirty = true;
  }

  /** Today's state, for saving to disk (restarts then need no re-fetch). */
  toJSON(nowMs = Date.now()) {
    const day = istDay(nowMs);
    const symbols = {};
    for (const [sym, st] of this.bySymbol) {
      if (st.day !== day) continue;
      symbols[sym] = { seeded: st.seeded, lastVtt: st.lastVtt ?? null, bars: [...st.bars.entries()].map(([slot, b]) => [slot, ...b]) };
    }
    return { day, iv: this.iv, symbols };
  }

  /** Restores a saved state; ignored unless it is today's and uses the same interval. */
  restore(saved, nowMs = Date.now()) {
    if (!saved || saved.day !== istDay(nowMs) || saved.iv !== this.iv || !saved.symbols) return 0;
    let n = 0;
    for (const [sym, s] of Object.entries(saved.symbols)) {
      const st = this._state(sym, saved.day);
      for (const [slot, ...b] of s.bars || []) if (!st.bars.has(slot)) st.bars.set(slot, b);
      st.seeded = st.seeded || Boolean(s.seeded);
      if (Number.isFinite(s.lastVtt)) st.lastVtt = s.lastVtt;
      n++;
    }
    return n;
  }

  /**
   * Today's candles as tuples [tSec, o, h, l, c, v], oldest first ([] if none today), at `iv`
   * minutes — a multiple of the tracker's own interval, aggregated from it (open of the first,
   * high/low over all, close of the last, volume summed). One 1-minute tape therefore feeds the
   * 3-minute lanes and the 5-minute charts, so the two always agree.
   */
  candles(sym, nowMs = Date.now(), iv = this.iv) {
    const day = istDay(nowMs);
    const st = this.bySymbol.get(sym);
    if (!st || st.day !== day) return [];
    const step = Math.max(1, Math.round(iv / this.iv));
    const base = Date.parse(`${day}T09:15:00+05:30`);
    const out = new Map();
    for (const [slot, b] of [...st.bars.entries()].sort((a, c) => a[0] - c[0])) {
      const k = Math.floor(slot / step);
      const a = out.get(k);
      if (!a) out.set(k, [b[0], b[1], b[2], b[3], b[4]]);
      else {
        a[1] = Math.max(a[1], b[1]);
        a[2] = Math.min(a[2], b[2]);
        a[3] = b[3];
        a[4] += b[4];
      }
    }
    return [...out.entries()].map(([k, b]) => [Math.floor((base + k * step * this.iv * 60000) / 1000), ...b]);
  }
}

module.exports = { LivePathTracker, istDay };
