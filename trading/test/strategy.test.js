'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const s = require('../strategy');

const bar = (t, c, spread = 1) => ({ t, o: c, h: c + spread, l: c - spread, c });

test('ema: SMA-Seed und Rekursion', () => {
    const out = s.ema([1, 2, 3, 4, 5], 3);
    assert.ok(Number.isNaN(out[1]));
    assert.equal(out[2], 2);                 // SMA(1,2,3)
    assert.equal(out[3], 4 * 0.5 + 2 * 0.5); // k = 2/(3+1) = 0.5
});

test('atr: konstante Spanne ⇒ ATR = Spanne', () => {
    const bars = Array.from({ length: 30 }, (_, i) => bar(i, 100, 2));
    const a = s.atr(bars, 14);
    assert.ok(Math.abs(a.at(-1) - 4) < 1e-12);
});

test('donchianHigh schließt aktuelle Bar aus', () => {
    const bars = [bar(0, 10), bar(1, 12), bar(2, 50)];
    assert.equal(s.donchianHigh(bars, 2, 2), 13);
});

test('entrySignal: Breakout über Kanal und EMA', () => {
    const p = { ...s.DEFAULTS, donchian: 5, emaLen: 5, atrLen: 3 };
    const bars = Array.from({ length: 20 }, (_, i) => bar(i, 100 + 0.01 * i, 1)); // leichter Aufwärtsdrift
    bars.push(bar(20, 110, 1));
    const ind = s.indicators(bars, p);
    assert.equal(s.entrySignal(bars, ind, 20, p).enter, true);
    assert.equal(s.entrySignal(bars, ind, 19, p).reason, 'no-breakout');
    assert.equal(s.entrySignal(bars, ind, 2, p).reason, 'warmup');
});

test('initialStop: Hard-Stop begrenzt ATR-Stop', () => {
    assert.equal(s.initialStop(100, 10, { ...s.DEFAULTS, atrMult: 3, hardStopPct: 10 }), 90); // max(70, 90)
    assert.equal(s.initialStop(100, 1, { ...s.DEFAULTS, atrMult: 3, hardStopPct: 10 }), 97);  // max(97, 90)
});

test('trailStop steigt nur', () => {
    assert.equal(s.trailStop(95, 120, 5, { ...s.DEFAULTS, atrMult: 3 }), 105);
    assert.equal(s.trailStop(105, 110, 5, { ...s.DEFAULTS, atrMult: 3 }), 105);
});

test('positionSizeUsd: Risiko/Stopabstand, Cap 50 USD', () => {
    // 1 % von 1000 = 10 USD Risiko, Stop 10 % ⇒ 100 USD ⇒ Cap 50
    assert.equal(s.positionSizeUsd(1000, 100, 90), 50);
    // 1 % von 100 = 1 USD, Stop 10 % ⇒ 10 USD
    assert.ok(Math.abs(s.positionSizeUsd(100, 100, 90) - 10) < 1e-9);
    assert.equal(s.positionSizeUsd(100, 100, 100), 0);
});
