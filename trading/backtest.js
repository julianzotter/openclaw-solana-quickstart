#!/usr/bin/env node
'use strict';
/**
 * Backtest Q-ALG-1 (ADR-001 Validierungs-Gate).
 * Vergleicht A1 (Trend), A0-Proxy (Momentum-Regeln) und Buy & Hold auf realen GeckoTerminal-Kerzen.
 * Parameter a priori fest (keine Optimierung) ⇒ gesamte Stichprobe ist Out-of-Sample.
 *
 * Ausführung: Entry/Exit zum Open der Folgebar (kein Look-ahead); Stops intrabar,
 * Gap unter Stop ⇒ Exit zum Open. Kosten: Round-Trip-% hälftig je Seite.
 *
 *   node backtest.js [--bars 2000] [--hours 4] [--costs 0.5,1,2] [--out report.json]
 */
const fs = require('fs');
const path = require('path');
const gecko = require('./gecko');
const strategy = require('./strategy');

const UNIVERSE = {
    SOL: 'So11111111111111111111111111111111111111112',
    JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
    JTO: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',
    PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
    RAY: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R'
};

/** CLI-Argumente */
function args() {
    const a = process.argv.slice(2);
    const get = (k, d) => (a.includes(k) ? a[a.indexOf(k) + 1] : d);
    return {
        bars: parseInt(get('--bars', '2000'), 10),
        hours: parseInt(get('--hours', '4'), 10),
        costs: get('--costs', '0.5,1,2').split(',').map(Number),
        out: get('--out', path.join(__dirname, 'backtest-results', 'latest.json'))
    };
}

/** Kerzen laden (lokaler Cache, sonst GeckoTerminal) */
async function loadBars(symbol, mint, hours, n) {
    const dir = path.join(__dirname, 'data');
    const file = path.join(dir, `${symbol}_${hours}h_${n}.json`);
    if (fs.existsSync(file)) return JSON.parse(fs.readFileSync(file, 'utf8'));
    const barMs = hours * 3600 * 1000;
    const found = await gecko.poolWithHistory(mint, { timeframe: 'hour', aggregate: hours, bars: n }, 300);
    const pool = found.pool;
    const bars = found.bars.filter(b => b.t + barMs <= Date.now()); // nur abgeschlossene Bars
    const data = { symbol, mint, pool: pool.address, poolName: pool.name, reserveUsd: pool.reserveUsd, bars };
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(file, JSON.stringify(data));
    return data;
}

/** Exit-Preis bei Stop intrabar (Gap ⇒ Open) */
const stopFill = (bar, stop) => (bar.o <= stop ? bar.o : stop);

/** A1: Donchian/EMA-Entry, ATR-Trailing + Hard-Stop */
function simulateTrend(bars, p = strategy.DEFAULTS) {
    const ind = strategy.indicators(bars, p);
    const trades = [];
    let pos = null;
    for (let i = 1; i < bars.length; i++) {
        const b = bars[i];
        if (pos) {
            if (b.l <= pos.stop) {
                trades.push({ ...pos, exitT: b.t, exit: stopFill(b, pos.stop), why: 'stop' });
                pos = null;
            } else {
                pos.high = Math.max(pos.high, b.h);
                if (Number.isFinite(ind.atr[i])) pos.stop = strategy.trailStop(pos.stop, pos.high, ind.atr[i], p);
            }
            continue;
        }
        if (strategy.entrySignal(bars, ind, i - 1, p).enter) {
            const entry = b.o;
            pos = { entryT: b.t, entry, high: Math.max(entry, b.h), stop: strategy.initialStop(entry, ind.atr[i - 1], p) };
            if (b.l <= pos.stop) { // Stop schon in der Entry-Bar
                trades.push({ ...pos, exitT: b.t, exit: stopFill(b, pos.stop), why: 'stop' });
                pos = null;
            }
        }
    }
    if (pos) trades.push({ ...pos, exitT: bars.at(-1).t, exit: bars.at(-1).c, why: 'open-at-end' });
    return trades;
}

/** A0-Proxy: +5 % in 24 h ⇒ Entry; SL −10 %, TP +50 %, Timeout 4 h bei < +20 % */
function simulateLegacy(bars, hours) {
    const lookback = Math.round(24 / hours);
    const maxBars = Math.max(1, Math.round(4 / hours));
    const trades = [];
    let pos = null;
    for (let i = lookback + 1; i < bars.length; i++) {
        const b = bars[i];
        if (pos) {
            const stop = pos.entry * 0.9, tp = pos.entry * 1.5;
            let exit = null, why = '';
            if (b.l <= stop) { exit = stopFill(b, stop); why = 'stop'; }
            else if (b.h >= tp) { exit = Math.max(b.o, tp); why = 'tp'; }
            else if (i - pos.i >= maxBars && b.c < pos.entry * 1.2) { exit = b.c; why = 'timeout'; }
            if (exit !== null) { trades.push({ ...pos, exitT: b.t, exit, why }); pos = null; }
            continue;
        }
        const chg = bars[i - 1].c / bars[i - 1 - lookback].c - 1;
        if (chg > 0.05) pos = { i, entryT: b.t, entry: b.o };
    }
    if (pos) trades.push({ ...pos, exitT: bars.at(-1).t, exit: bars.at(-1).c, why: 'open-at-end' });
    return trades;
}

/** Netto-Rendite je Trade nach Round-Trip-Kosten (in %) */
const netReturn = (t, costPct) => (t.exit / t.entry) * (1 - costPct / 200) * (1 - costPct / 200) - 1;

/** Kennzahlen einer Trade-Liste (Vollinvestition, Zinseszins) */
function stats(trades, costPct, bars) {
    const r = trades.map(t => netReturn(t, costPct));
    let eq = 1, peak = 1, mdd = 0;
    for (const x of r) { eq *= 1 + x; peak = Math.max(peak, eq); mdd = Math.min(mdd, eq / peak - 1); }
    const wins = r.filter(x => x > 0), losses = r.filter(x => x <= 0);
    const gross = s => s.reduce((a, b) => a + b, 0);
    const exposure = trades.reduce((a, t) => a + (t.exitT - t.entryT), 0) / (bars.at(-1).t - bars[0].t);
    return {
        trades: r.length,
        totalReturnPct: (eq - 1) * 100,
        winRatePct: r.length ? (wins.length / r.length) * 100 : 0,
        avgTradePct: r.length ? (gross(r) / r.length) * 100 : 0,
        profitFactor: losses.length ? gross(wins) / Math.abs(gross(losses)) : null,
        maxDrawdownPct: mdd * 100,
        exposurePct: exposure * 100
    };
}

/** Buy & Hold (ein Round-Trip) */
function buyHold(bars, costPct) {
    const t = { entryT: bars[0].t, entry: bars[0].o, exitT: bars.at(-1).t, exit: bars.at(-1).c };
    let peak = -Infinity, mdd = 0;
    for (const b of bars) { peak = Math.max(peak, b.h); mdd = Math.min(mdd, b.l / peak - 1); }
    return { trades: 1, totalReturnPct: netReturn(t, costPct) * 100, maxDrawdownPct: mdd * 100, exposurePct: 100 };
}

/** Ein Token über alle Kostenstufen und Strategien */
function evaluate(data, hours, costs) {
    const { bars } = data;
    const half = Math.floor(bars.length / 2);
    const segments = { full: bars, h1: bars.slice(0, half), h2: bars.slice(half) };
    const res = { symbol: data.symbol, pool: data.poolName, from: new Date(bars[0].t).toISOString(),
        to: new Date(bars.at(-1).t).toISOString(), nBars: bars.length, results: {} };
    for (const [seg, b] of Object.entries(segments)) {
        const tA1 = simulateTrend(b), tA0 = simulateLegacy(b, hours);
        res.results[seg] = Object.fromEntries(costs.map(c => [c, {
            A1: stats(tA1, c, b), A0: stats(tA0, c, b), BH: buyHold(b, c)
        }]));
    }
    return res;
}

/** Gleichgewichtetes Mittel über Tokens */
function aggregate(perToken, costs) {
    const avg = (seg, c, k, f) => {
        const v = perToken.map(t => t.results[seg][c][k][f]).filter(Number.isFinite);
        return v.length ? v.reduce((a, b) => a + b, 0) / v.length : null;
    };
    const out = {};
    for (const seg of ['full', 'h1', 'h2']) {
        out[seg] = Object.fromEntries(costs.map(c => [c, Object.fromEntries(['A1', 'A0', 'BH'].map(k => [k, {
            meanReturnPct: avg(seg, c, k, 'totalReturnPct'),
            meanMaxDrawdownPct: avg(seg, c, k, 'maxDrawdownPct'),
            meanTrades: avg(seg, c, k, 'trades'),
            tokensPositive: perToken.filter(t => t.results[seg][c][k].totalReturnPct > 0).length
        }]))]));
    }
    return out;
}

async function main() {
    const a = args();
    const perToken = [];
    for (const [symbol, mint] of Object.entries(UNIVERSE)) {
        try {
            const data = await loadBars(symbol, mint, a.hours, a.bars);
            if (data.bars.length < 100) { console.log(`⏭️  ${symbol}: nur ${data.bars.length} Bars`); continue; }
            perToken.push(evaluate(data, a.hours, a.costs));
            console.log(`✅ ${symbol}: ${data.bars.length} Bars (${data.poolName})`);
        } catch (e) {
            console.error(`❌ ${symbol}: ${e.message}`);
        }
    }
    const report = { generatedAt: new Date().toISOString(), params: { ...strategy.DEFAULTS, barHours: a.hours },
        costsPct: a.costs, perToken, aggregate: aggregate(perToken, a.costs) };
    fs.mkdirSync(path.dirname(a.out), { recursive: true });
    fs.writeFileSync(a.out, JSON.stringify(report, null, 1));
    console.log(`📄 ${a.out}`);
    return report;
}

module.exports = { simulateTrend, simulateLegacy, stats, buyHold, netReturn };

if (require.main === module) {
    main().catch(e => { console.error('💥', e); process.exit(1); });
}
