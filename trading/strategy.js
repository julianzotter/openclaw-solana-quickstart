'use strict';
/**
 * A1 — Trend-Following (ADR-001 / Q-ALG-1).
 * Reine Funktionen ohne I/O: identisch in Live-Monitor und Backtest.
 * Bar = { t, o, h, l, c } (t in ms, Preise in USD).
 */

const DEFAULTS = Object.freeze({
    donchian: 20,      // Breakout über Hoch der letzten N Bars (ohne aktuelle Bar)
    emaLen: 50,        // Trendfilter: Close > EMA
    atrLen: 14,        // ATR-Periode (Wilder)
    atrMult: 3,        // Trailing-Stop-Abstand in ATR
    hardStopPct: 10,   // fester Notstop unter Entry (%)
    riskPct: 1,        // Risiko je Trade in % des Kapitals (Vol-Sizing)
    maxPositionUsd: 50 // Hard-Cap je Position (AGENTS.md)
});

/** Exponentieller gleitender Mittelwert; erste Werte = SMA-Seed. */
function ema(values, len) {
    const out = new Array(values.length).fill(NaN);
    if (values.length < len) return out;
    const k = 2 / (len + 1);
    let prev = values.slice(0, len).reduce((a, b) => a + b, 0) / len;
    out[len - 1] = prev;
    for (let i = len; i < values.length; i++) {
        prev = values[i] * k + prev * (1 - k);
        out[i] = prev;
    }
    return out;
}

/** Average True Range nach Wilder. */
function atr(bars, len) {
    const out = new Array(bars.length).fill(NaN);
    if (bars.length <= len) return out;
    const tr = bars.map((b, i) => (i === 0 ? b.h - b.l : Math.max(
        b.h - b.l, Math.abs(b.h - bars[i - 1].c), Math.abs(b.l - bars[i - 1].c))));
    let prev = tr.slice(1, len + 1).reduce((a, b) => a + b, 0) / len;
    out[len] = prev;
    for (let i = len + 1; i < bars.length; i++) {
        prev = (prev * (len - 1) + tr[i]) / len;
        out[i] = prev;
    }
    return out;
}

/** Höchstes Hoch der N Bars vor Index i (i exklusiv). */
function donchianHigh(bars, i, n) {
    if (i < n) return NaN;
    let hi = -Infinity;
    for (let j = i - n; j < i; j++) hi = Math.max(hi, bars[j].h);
    return hi;
}

/** Indikatoren einmalig für eine Bar-Serie berechnen. */
function indicators(bars, p = DEFAULTS) {
    return { ema: ema(bars.map(b => b.c), p.emaLen), atr: atr(bars, p.atrLen) };
}

/**
 * Entry-Signal auf abgeschlossener Bar i.
 * @returns {{enter: boolean, reason: string}}
 */
function entrySignal(bars, ind, i, p = DEFAULTS) {
    const hi = donchianHigh(bars, i, p.donchian);
    const e = ind.ema[i];
    const a = ind.atr[i];
    if (![hi, e, a].every(Number.isFinite)) return { enter: false, reason: 'warmup' };
    if (bars[i].c <= e) return { enter: false, reason: 'below-ema' };
    if (bars[i].c <= hi) return { enter: false, reason: 'no-breakout' };
    return { enter: true, reason: `breakout>${hi.toPrecision(6)} ema=${e.toPrecision(6)}` };
}

/** Initialer Stop = max(ATR-Stop, Hard-Stop). */
function initialStop(entry, atrValue, p = DEFAULTS) {
    const hard = entry * (1 - p.hardStopPct / 100);
    return Math.max(entry - p.atrMult * atrValue, hard);
}

/** Trailing: Stop steigt nur, fällt nie. */
function trailStop(prevStop, highSinceEntry, atrValue, p = DEFAULTS) {
    return Math.max(prevStop, highSinceEntry - p.atrMult * atrValue);
}

/**
 * Volatilitätsskalierte Positionsgröße in USD:
 * Risiko (equity·riskPct) / Stop-Abstand (%), gedeckelt auf maxPositionUsd und equity.
 */
function positionSizeUsd(equityUsd, entry, stop, p = DEFAULTS) {
    const stopDist = (entry - stop) / entry;
    if (!(stopDist > 0)) return 0;
    const raw = (equityUsd * p.riskPct / 100) / stopDist;
    return Math.max(0, Math.min(raw, p.maxPositionUsd, equityUsd));
}

module.exports = { DEFAULTS, ema, atr, donchianHigh, indicators, entrySignal, initialStop, trailStop, positionSizeUsd };
