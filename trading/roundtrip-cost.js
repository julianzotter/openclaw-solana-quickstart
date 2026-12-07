#!/usr/bin/env node
'use strict';
/**
 * Misst reale Round-Trip-Kosten (USDC → Token → USDC) aus Jupiter-Quotes, ohne zu handeln.
 * Prüft die Kostenannahme 0,5–2 % aus ADR-001. Priority-/Netzwerkgebühren sind nicht enthalten.
 *   node roundtrip-cost.js [usd1,usd2,...]
 */
const JupiterSwap = require('./swap');
const { USDC_MINT } = require('./swap');

const UNIVERSE = {
    SOL: 'So11111111111111111111111111111111111111112',
    JUP: 'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',
    BONK: 'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263',
    WIF: 'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm',
    JTO: 'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',
    PYTH: 'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3',
    RAY: '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R'
};

/** Round-Trip-Kosten in % für einen USD-Betrag */
async function roundTrip(swapper, mint, usd) {
    const inRaw = BigInt(Math.round(usd * 1e6));
    const buy = await swapper.getQuote(USDC_MINT, mint, inRaw);
    const sell = await swapper.getQuote(mint, USDC_MINT, BigInt(buy.outAmount));
    return (1 - Number(sell.outAmount) / Number(inRaw)) * 100;
}

async function main() {
    const sizes = (process.argv[2] || '10,50').split(',').map(Number);
    const swapper = new JupiterSwap(process.env.RPC_URL, 1, { allowEphemeralWallet: true });
    const rows = [];
    for (const [sym, mint] of Object.entries(UNIVERSE)) {
        const row = { token: sym };
        for (const usd of sizes) {
            try { row[`${usd}USD_%`] = +(await roundTrip(swapper, mint, usd)).toFixed(3); }
            catch (e) { row[`${usd}USD_%`] = `ERR ${e.message}`; }
        }
        rows.push(row);
    }
    console.table(rows);
}

main().catch(e => { console.error('💥', e.message); process.exit(1); });
