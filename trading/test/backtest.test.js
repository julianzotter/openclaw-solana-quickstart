'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const bt = require('../backtest');

const bar = (t, o, h, l, c) => ({ t, o, h, l, c });

test('netReturn: 1 % Round-Trip-Kosten hälftig je Seite', () => {
    const r = bt.netReturn({ entry: 100, exit: 110 }, 1);
    assert.ok(Math.abs(r - (1.1 * 0.995 * 0.995 - 1)) < 1e-12);
});

test('simulateLegacy: Entry zum Open der Folgebar, Timeout nach 4 h bei < +20 %', () => {
    // 4h-Bars, Lookback 6 Bars: Bar 6 schließt +10 % ⇒ Entry Bar 7 Open = 110
    const bars = Array.from({ length: 7 }, (_, i) => bar(i, 100, 101, 99, i === 6 ? 110 : 100));
    bars.push(bar(7, 110, 111, 109, 110));
    bars.push(bar(8, 110, 112, 108, 111)); // kein Stop/TP ⇒ Timeout zum Close
    const t = bt.simulateLegacy(bars, 4);
    assert.equal(t[0].entry, 110);
    assert.equal(t[0].why, 'timeout');
    assert.equal(t[0].exit, 111);
});

test('simulateLegacy: Stop mit Gap füllt zum Open, nicht zum Stop', () => {
    const bars = Array.from({ length: 7 }, (_, i) => bar(i, 100, 101, 99, i === 6 ? 110 : 100));
    bars.push(bar(7, 80, 85, 79, 82)); // Entry-Bar selbst: Open 80 (Entry), kein Exit in Entry-Bar
    bars.push(bar(8, 60, 65, 59, 60)); // Gap unter 72 ⇒ Exit 60
    const t = bt.simulateLegacy(bars, 4);
    assert.equal(t[0].entry, 80);
    assert.equal(t[0].exit, 60);
    assert.equal(t[0].why, 'stop');
});

test('simulateTrend: kein Look-ahead (Signal auf Bar i-1, Entry Open Bar i)', () => {
    const bars = [];
    for (let i = 0; i < 60; i++) bars.push(bar(i, 100 + i * 0.1, 101 + i * 0.1, 99 + i * 0.1, 100 + i * 0.1));
    bars.push(bar(60, 106, 120, 105, 119)); // Breakout-Bar
    bars.push(bar(61, 125, 126, 124, 125)); // Entry hier zum Open 125
    for (let i = 62; i < 70; i++) bars.push(bar(i, 125, 126, 124, 125));
    const t = bt.simulateTrend(bars);
    assert.ok(t.length >= 1);
    assert.equal(t[0].entryT, 61);
    assert.equal(t[0].entry, 125);
});

test('stats: Drawdown und Profit-Faktor', () => {
    const trades = [{ entryT: 0, exitT: 1, entry: 100, exit: 110 }, { entryT: 1, exitT: 2, entry: 100, exit: 90 }];
    const s = bt.stats(trades, 0, [{ t: 0 }, { t: 2 }]);
    assert.equal(s.trades, 2);
    assert.ok(Math.abs(s.maxDrawdownPct - (-10)) < 1e-9);
    assert.ok(Math.abs(s.profitFactor - 1) < 1e-9);
});
