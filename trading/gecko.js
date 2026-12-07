'use strict';
/**
 * GeckoTerminal (on-chain OHLCV) — Kerzenquelle für Live-Signale und Backtest.
 * Free-Tier ist ratenbegrenzt (HTTP 429) ⇒ exponentielles Backoff.
 */
const axios = require('axios');

const BASE = 'https://api.geckoterminal.com/api/v2/networks/solana';
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function get(url, tries = 6) {
    for (let k = 0; k < tries; k++) {
        try {
            const res = await axios.get(url, { timeout: 20000, headers: { accept: 'application/json' } });
            return res.data;
        } catch (err) {
            const status = err.response?.status;
            if (status !== 429 && status < 500) throw err;
            await sleep(Math.min(60000, 5000 * 2 ** k)); // 5 s, 10 s, 20 s, 40 s, 60 s …
        }
    }
    throw new Error(`GeckoTerminal: Abbruch nach ${tries} Versuchen (${url})`);
}

// Gegenseiten, denen vertraut wird. reserve_in_usd ist manipulierbar: Fake-Pools
// (z. B. "MONERO / SOL" mit > 1 Mrd. USD Reserve) führen die SOL-Poolliste an.
const TRUSTED_QUOTES = new Set([
    'So11111111111111111111111111111111111111112',  // wSOL
    'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v', // USDC
    'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB'  // USDT
]);
const mintOf = rel => (rel?.data?.id || '').replace(/^solana_/, '');

/** Pools eines Tokens gegen vertrauenswürdige Gegenseite, absteigend nach 24h-Volumen. */
async function pools(mint) {
    const d = await get(`${BASE}/tokens/${mint}/pools?page=1`);
    const pools = (d.data || []).map(p => {
        const base = mintOf(p.relationships?.base_token), quote = mintOf(p.relationships?.quote_token);
        return {
            address: p.attributes.address,
            name: p.attributes.name,
            reserveUsd: parseFloat(p.attributes.reserve_in_usd) || 0,
            volume24hUsd: parseFloat(p.attributes.volume_usd?.h24) || 0,
            baseIsToken: base === mint,
            counter: base === mint ? quote : base
        };
    }).filter(p => p.counter !== mint && TRUSTED_QUOTES.has(p.counter))
        .sort((a, b) => b.volume24hUsd - a.volume24hUsd);
    if (!pools.length) throw new Error(`kein Pool gegen SOL/USDC/USDT für ${mint}`);
    return pools;
}

/** Umsatzstärkster vertrauenswürdiger Pool eines Tokens. */
async function topPool(mint) {
    return (await pools(mint))[0];
}

/**
 * Liquidester Pool mit ausreichender Historie (neue Pools haben zu wenige Bars).
 * @returns {{pool: object, bars: object[]}}
 */
async function poolWithHistory(mint, opts, minBars, maxTries = 3) {
    let best = null;
    for (const pool of (await pools(mint)).slice(0, maxTries)) {
        const bars = await ohlcv(pool.address, { ...opts, tokenSide: pool.baseIsToken ? 'base' : 'quote' });
        if (!best || bars.length > best.bars.length) best = { pool, bars };
        if (bars.length >= minBars) break;
    }
    return best;
}

/**
 * OHLCV-Bars (aufsteigend sortiert) in USD für den Token `mint` im Pool.
 * @param {string} timeframe 'minute' | 'hour' | 'day'
 * @param {number} aggregate z. B. 4 für 4h-Bars
 * @param {number} bars Anzahl gewünschter Bars (Pagination über before_timestamp)
 */
async function ohlcv(pool, { timeframe = 'hour', aggregate = 4, bars = 1000, tokenSide = 'base' } = {}) {
    const out = new Map();
    let before = Math.floor(Date.now() / 1000);
    while (out.size < bars) {
        const limit = Math.min(1000, bars - out.size);
        const url = `${BASE}/pools/${pool}/ohlcv/${timeframe}?aggregate=${aggregate}` +
            `&limit=${limit}&before_timestamp=${before}&currency=usd&token=${tokenSide}`;
        let list;
        try {
            list = (await get(url)).data?.attributes?.ohlcv_list || [];
        } catch (err) {
            // Free-Tier: ältere Historie ⇒ 401; vorhandene Bars behalten
            if (err.response?.status === 401 && out.size > 0) break;
            throw err;
        }
        if (!list.length) break;
        for (const [t, o, h, l, c, v] of list) out.set(t * 1000, { t: t * 1000, o, h, l, c, v });
        const oldest = Math.min(...list.map(r => r[0]));
        if (oldest >= before) break;
        before = oldest;
        if (list.length < limit) break;
    }
    return [...out.values()].sort((a, b) => a.t - b.t);
}

module.exports = { pools, topPool, poolWithHistory, ohlcv };
