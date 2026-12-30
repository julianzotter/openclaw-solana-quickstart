#!/usr/bin/env node

const axios = require('axios');
const fs = require('fs');
const path = require('path');
require('dotenv').config();

const JupiterSwap = require('./swap');
const { USDC_MINT } = require('./swap');
const gecko = require('./gecko');
const strategy = require('./strategy');

// Liquide, etablierte Solana-Tokens (ADR-001: kein Trending-/Memecoin-Universum)
const DEFAULT_UNIVERSE = [
    'So11111111111111111111111111111111111111112',  // SOL (wrapped)
    'JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN',  // JUP
    'DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263', // BONK
    'EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm', // WIF
    'jtojtomepa8beP8AuQc6eXt5FriJwfFMwQx2v2f9mCL',  // JTO
    'HZ1JovNiVvGrGNiiYvEozEVgZ58xaU3RKwX8eACQBCt3', // PYTH
    '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R'  // RAY
];

const num = (v, d) => (v === undefined || v === '' || Number.isNaN(parseFloat(v)) ? d : parseFloat(v));

/**
 * Fail-safe: Live-Handel nur bei explizitem DRY_RUN=false.
 * Fehlend, leer oder Tippfehler → Paper-Trading (ADR-001: Gate nicht bestanden).
 */
/** Query-String/Credentials aus URLs entfernen (RPC-URLs enthalten oft ?api-key=…). */
const redactUrl = (u) => String(u).replace(/\/\/[^/@]*@/, '//***@').replace(/\?.*$/, '?***');

/** Atomar schreiben: tmp-Datei + fsync + rename (kein halb geschriebener Zustand nach Crash). */
const atomicWriteJson = (file, data) => {
    const tmp = `${file}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
        fs.writeSync(fd, JSON.stringify(data, null, 2));
        fs.fsyncSync(fd);
    } finally {
        fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
};

const resolveDryRun = (env = process.env) =>
    String(env.DRY_RUN ?? '').trim().toLowerCase() !== 'false';

class TradingMonitor {
    constructor() {
        this.config = {
            // RPC Configuration
            rpcUrl: process.env.RPC_URL || 'https://api.mainnet-beta.solana.com',

            // Strategie: 'trend' (A1, ADR-001) oder 'legacy' (A0, alter Momentum-Filter)
            strategy: (process.env.STRATEGY || 'trend').toLowerCase(),
            universe: (process.env.UNIVERSE || DEFAULT_UNIVERSE.join(',')).split(',').map(s => s.trim()).filter(Boolean),
            barHours: num(process.env.BAR_HOURS, 4),
            donchian: num(process.env.DONCHIAN_BARS, strategy.DEFAULTS.donchian),
            emaLen: num(process.env.EMA_BARS, strategy.DEFAULTS.emaLen),
            atrLen: num(process.env.ATR_BARS, strategy.DEFAULTS.atrLen),
            atrMult: num(process.env.ATR_MULT, strategy.DEFAULTS.atrMult),
            riskPct: num(process.env.RISK_PER_TRADE_PCT, strategy.DEFAULTS.riskPct),

            // Trading Parameters
            positionSize: num(process.env.POSITION_SIZE, 10), // USDC per trade (legacy)
            maxPositionUsd: num(process.env.MAX_POSITION_USD, 50), // Hard-Cap (AGENTS.md)
            maxSlippage: num(process.env.MAX_SLIPPAGE, 1), // Percentage
            minLiquidity: num(process.env.MIN_LIQUIDITY, 100000), // USD
            stopLoss: num(process.env.STOP_LOSS, 10), // Percentage (Hard-Stop)

            // Entry Criteria (legacy)
            minVolume24h: num(process.env.MIN_VOLUME_24H, 50000), // USD
            minPriceChange: num(process.env.MIN_PRICE_CHANGE, 5), // Percentage
            minMarketCap: num(process.env.MIN_MARKET_CAP, 100000), // USD

            // Timing
            scanInterval: num(process.env.SCAN_INTERVAL, 60000), // Milliseconds
            positionCheckInterval: num(process.env.POSITION_CHECK_INTERVAL, 10000), // Stops öfter prüfen
            maxPositions: num(process.env.MAX_POSITIONS, 3),
            runDuration: num(process.env.RUN_DURATION, 0), // ms; 0 = unbegrenzt

            // Safety
            dryRun: resolveDryRun(),
            paperEquity: num(process.env.PAPER_EQUITY, 100), // USDC-Startkapital im DRY_RUN
            maxDailyLoss: num(process.env.MAX_DAILY_LOSS, 100), // USD realisiert je UTC-Tag
            maxExitFailures: num(process.env.MAX_EXIT_FAILURES, 5), // danach Alarm + Entry-Stopp
            maxPriceMisses: num(process.env.MAX_PRICE_MISSES, 3),   // Takte ohne Kurs bis Alarm
            stateDir: process.env.STATE_DIR || __dirname,           // positions.json, trades.log
            blacklist: (process.env.BLACKLIST || 'MEME,SCAM,INU,DOGE').split(',').map(s => s.trim().toLowerCase())
        };

        this.swapper = new JupiterSwap(this.config.rpcUrl, this.config.maxSlippage,
            { allowEphemeralWallet: this.config.dryRun });
        this.positions = new Map(); // Track current positions
        this.markets = new Map();   // mint -> { pool, tokenSide, bars, barKey }
        this.busy = new Set();      // Adressen mit laufendem Swap
        this.realizedPnl = 0;       // Sitzung
        this.entryHalt = null; // Grund, falls neue Entries gesperrt sind (Alarm)
        this.dailyPnl = this.loadDailyPnl();
        this.isScanning = false;

        console.log('🚀 OpenClaw Solana Trading Monitor Started');
        console.log('📊 Configuration:', JSON.stringify({ ...this.config, rpcUrl: redactUrl(this.config.rpcUrl) }, null, 2));

        if (this.config.dryRun) {
            console.log('🧪 DRY RUN MODE: No real trades will be executed');
        }
    }

    /**
     * Main monitoring loop
     */
    async start() {
        console.log('👀 Starting market monitoring...');

        // Initial balance check
        await this.checkBalance();

        // Getrennte Schleifen: Signale (langsam) und Stops (schnell)
        this.isScanning = true;
        this.loop('scan', () => this.scanMarkets(), this.config.scanInterval);
        this.loop('positions', () => this.checkPositions(), this.config.positionCheckInterval);

        if (this.config.runDuration > 0) {
            setTimeout(() => this.stop(), this.config.runDuration);
        }

        // Handle graceful shutdown
        process.on('SIGINT', () => {
            console.log('\n🛑 Shutting down trading monitor...');
            this.stop();
        });
    }

    /**
     * Stop the monitoring loop
     */
    stop() {
        this.isScanning = false;
        console.log(`✅ Trading monitor stopped (realisiert Sitzung: ${this.realizedPnl.toFixed(2)} USD, ` +
            `offen: ${this.positions.size})`);
        process.exit(0);
    }

    /**
     * Generic loop with error isolation
     */
    async loop(name, fn, interval) {
        while (this.isScanning) {
            try {
                await fn();
            } catch (error) {
                console.error(`❌ Error in ${name} loop:`, error.message);
            }
            await this.sleep(interval);
        }
    }

    /**
     * Scan markets for trading opportunities
     */
    async scanMarkets() {
        console.log(`🔍 [${new Date().toISOString()}] Scanning markets (${this.config.strategy})...`);

        if (this.entryHalt) {
            console.log(`🛑 Entries gesperrt: ${this.entryHalt} — offene Positionen werden weiter verwaltet`);
            return;
        }

        if (this.isHalted()) {
            console.log(`🛑 Daily loss limit erreicht (${this.dailyPnl.pnl.toFixed(2)} / -${this.config.maxDailyLoss} USD) — keine neuen Entries`);
            return;
        }

        if (this.config.strategy === 'legacy') {
            return this.scanLegacy();
        }
        return this.scanTrend();
    }

    /**
     * A1: Donchian-Breakout + EMA-Filter auf abgeschlossenen Bars
     */
    async scanTrend() {
        const snapshots = await this.getTokensData(this.config.universe);

        for (const mint of this.config.universe) {
            if (this.positions.size >= this.config.maxPositions) {
                console.log(`🚫 Max positions (${this.config.maxPositions}) reached`);
                break;
            }
            if (this.positions.has(mint) || this.busy.has(mint)) continue;

            const snap = snapshots.get(mint);
            if (!snap || snap.liquidity < this.config.minLiquidity) {
                console.log(`   ${snap?.symbol || mint.slice(0, 6)}: skip (Liquidität ${snap ? Math.round(snap.liquidity) : '?'} USD)`);
                continue;
            }

            const { bars, ind } = await this.getSignalBars(mint);
            const i = bars.length - 1;
            const sig = strategy.entrySignal(bars, ind, i, this.params());
            console.log(`   ${snap.symbol}: close=${bars[i]?.c?.toPrecision(6)} → ${sig.enter ? '🎯 ENTRY' : sig.reason}`);
            if (!sig.enter) continue;

            await this.enterTrend(mint, snap, ind.atr[i], sig.reason);
        }
    }

    /**
     * Entry nach A1-Regeln mit Vol-Sizing
     */
    async enterTrend(mint, snap, atrValue, reason) {
        const p = this.params();
        const stop = strategy.initialStop(snap.price, atrValue, p);
        const sizeUsd = strategy.positionSizeUsd(await this.getEquity(), snap.price, stop, p);
        if (sizeUsd < 1) {
            console.log(`   ${snap.symbol}: Positionsgröße ${sizeUsd.toFixed(2)} USD < 1 — übersprungen`);
            return;
        }
        await this.enterPosition({ ...snap, address: mint }, sizeUsd, { strategy: 'trend', atr: atrValue, reason });
    }

    /**
     * A0 (legacy): Momentum-Filter auf DexScreener-Trending
     */
    async scanLegacy() {
        const tokens = await this.getTrendingTokens();
        console.log(`📈 Found ${tokens.length} trending tokens`);

        const opportunities = tokens.filter(token => this.isGoodOpportunity(token));
        if (opportunities.length === 0) {
            console.log('⏳ No opportunities found, waiting...');
            return;
        }

        for (const token of opportunities.slice(0, 3)) {
            if (this.positions.size >= this.config.maxPositions) break;
            await this.enterPosition(token, this.config.positionSize, { strategy: 'legacy' });
        }
    }

    /**
     * Get trending tokens from DexScreener
     * Hinweis: Endpoint liefert aktuell `pairs: null` (Stand 2026-12) ⇒ A0 handelt nie.
     */
    async getTrendingTokens() {
        try {
            const response = await axios.get('https://api.dexscreener.com/latest/dex/tokens/trending', {
                timeout: 10000
            });

            if (!response.data?.pairs) {
                return [];
            }

            return response.data.pairs
                .filter(pair => pair.chainId === 'solana')
                .map(pair => this.mapPair(pair))
                .filter(token => token.price > 0 && token.volume24h > 0 && token.symbol && token.address);

        } catch (error) {
            console.error('❌ Error fetching trending tokens:', error.message);
            return [];
        }
    }

    /**
     * Check if a token is a good trading opportunity (legacy)
     */
    isGoodOpportunity(token) {
        if (token.volume24h < this.config.minVolume24h) return false;
        if (Math.abs(token.priceChange24h) < this.config.minPriceChange) return false;
        if (token.liquidity < this.config.minLiquidity) return false;
        if (token.marketCap < this.config.minMarketCap) return false;

        const symbolLower = token.symbol.toLowerCase();
        if (this.config.blacklist.some(word => symbolLower.includes(word))) return false;
        if (this.positions.has(token.address)) return false;
        if (token.priceChange24h <= 0) return false;

        return true;
    }

    /**
     * Enter a trading position
     * Fill-Preis = USDC-Einsatz / erhaltene Tokens (nicht DexScreener-Preis)
     */
    async enterPosition(token, sizeUsd, plan) {
        this.busy.add(token.address);
        try {
            const usdcRaw = BigInt(Math.round(Math.min(sizeUsd, this.config.maxPositionUsd) * 1e6)); // USDC: 6 decimals
            console.log(`🚀 Entering position: ${token.symbol} (${token.address}) ${Number(usdcRaw) / 1e6} USDC`);

            const result = await this.swapper.swap(USDC_MINT, token.address, usdcRaw, this.config.dryRun);
            const fillPrice = result.inputAmount / result.outputAmount;
            const stopLoss = plan.strategy === 'trend'
                ? strategy.initialStop(fillPrice, plan.atr, this.params())
                : fillPrice * (1 - this.config.stopLoss / 100);

            const position = {
                token: token.symbol,
                address: token.address,
                strategy: plan.strategy,
                entryPrice: fillPrice,
                quotedPrice: token.price,
                entryTime: new Date().toISOString(),
                amount: result.outputAmount,
                amountRaw: result.outputAmountRaw,
                decimals: result.outputDecimals,
                usdcInvested: result.inputAmount,
                signature: result.signature,
                stopLoss,
                highSinceEntry: fillPrice,
                atr: plan.atr ?? null,
                exitFailures: 0
            };

            this.positions.set(token.address, position);
            console.log(`✅ Position entered: ${position.amount.toFixed(4)} ${token.symbol} @ ${fillPrice.toPrecision(6)} (Quote ${token.price})`);
            console.log(`🎯 Stop: ${stopLoss.toPrecision(6)} (${(((stopLoss / fillPrice) - 1) * 100).toFixed(1)}%)`);

            this.savePositions();
            this.logTrade({ type: 'ENTRY', token: token.symbol, address: token.address, strategy: plan.strategy,
                reason: plan.reason, fillPrice, quotedPrice: token.price, invested: result.inputAmount,
                stopLoss, signature: result.signature, dryRun: this.config.dryRun });

        } catch (error) {
            console.error(`❌ Failed to enter position for ${token.symbol}:`, error.message);
            if (error.signature) {
                // Gesendet, aber unbestätigt: Tokens evtl. in der Wallet, aber nicht verwaltet
                this.alert('ENTRY_UNCONFIRMED', { token: token.symbol, address: token.address,
                    signature: error.signature, error: error.message });
            }
        } finally {
            this.busy.delete(token.address);
        }
    }

    /**
     * Check existing positions for exit signals
     */
    async checkPositions() {
        if (this.positions.size === 0) return;

        const snapshots = await this.getTokensData([...this.positions.keys()]);
        for (const [address, position] of this.positions) {
            if (this.busy.has(address)) continue;
            try {
                await this.checkPosition(address, position, snapshots.get(address));
            } catch (error) {
                console.error(`❌ Error checking position ${position.token}:`, error.message);
            }
        }
    }

    /**
     * Check a single position for exit signals
     */
    async checkPosition(address, position, currentData) {
        const currentPrice = currentData?.price ?? await this.fallbackPrice(address, position);
        if (!Number.isFinite(currentPrice) || currentPrice <= 0) {
            position.priceMisses = (position.priceMisses || 0) + 1;
            console.error(`⚠️  ${position.token}: kein Kurs (Takt ${position.priceMisses}) — Stop nicht prüfbar`);
            if (position.priceMisses === this.config.maxPriceMisses) {
                this.alert('PRICE_UNAVAILABLE', { token: position.token, address, misses: position.priceMisses });
            }
            return;
        }
        position.priceMisses = 0;

        const pnl = ((currentPrice - position.entryPrice) / position.entryPrice) * 100;
        const currentValue = position.amount * currentPrice;

        const exitReason = position.strategy === 'trend'
            ? await this.trendExit(address, position, currentPrice)
            : this.legacyExit(position, currentPrice, pnl);

        console.log(`📊 ${position.token}: $${currentPrice.toPrecision(6)} (${pnl > 0 ? '+' : ''}${pnl.toFixed(1)}%) ` +
            `Val: $${currentValue.toFixed(2)} Stop: ${position.stopLoss.toPrecision(6)}`);

        if (exitReason) {
            await this.exitPosition(address, position, exitReason);
        }
    }

    /**
     * A1-Exit: ATR-Trailing-Stop (steigt nur) inkl. Hard-Stop
     */
    async trendExit(address, position, price) {
        position.highSinceEntry = Math.max(position.highSinceEntry, price);
        const { ind } = await this.getSignalBars(address);
        const atrNow = ind.atr.at(-1);
        if (Number.isFinite(atrNow)) position.atr = atrNow;
        const newStop = strategy.trailStop(position.stopLoss, position.highSinceEntry, position.atr, this.params());
        if (newStop > position.stopLoss) {
            position.stopLoss = newStop;
            this.savePositions();
        }
        return price <= position.stopLoss ? `Trailing stop (${position.stopLoss.toPrecision(6)})` : '';
    }

    /**
     * A0-Exit: fixer Stop, 4h-Timeout, +50 % Take-Profit
     */
    legacyExit(position, price, pnl) {
        if (price <= position.stopLoss) return `Stop loss triggered (${position.stopLoss.toFixed(6)})`;
        const positionAge = Date.now() - new Date(position.entryTime).getTime();
        if (positionAge > 4 * 60 * 60 * 1000 && pnl < 20) return `Time exit (4h, +${pnl.toFixed(1)}%)`;
        if (pnl > 50) return `Profit taking (+${pnl.toFixed(1)}%)`;
        return '';
    }

    /**
     * Ersatzkurs, wenn DexScreener keinen liefert: ausführbarer Verkaufspreis per Jupiter-Quote
     */
    async fallbackPrice(address, position) {
        try {
            const quote = await this.swapper.getQuote(address, USDC_MINT, BigInt(position.amountRaw));
            return (Number(quote.outAmount) / 1e6) / position.amount;
        } catch (error) {
            console.error(`⚠️  ${position.token}: Ersatzkurs fehlgeschlagen:`, error.message);
            return NaN;
        }
    }

    /**
     * Verkaufsmenge: nach einem Fehlversuch live den On-Chain-Saldo abgleichen
     * (ein unbestätigter Swap kann gelandet sein). 0n = bereits verkauft.
     */
    async resolveSellAmount(address, position) {
        const planned = BigInt(position.amountRaw);
        if (this.config.dryRun || !position.exitFailures) return planned;
        const balance = await this.swapper.getTokenBalanceRaw(address);
        if (balance < planned) {
            console.warn(`⚠️  ${position.token}: Saldo ${balance} < geplant ${planned} — verkaufe Saldo`);
            return balance;
        }
        return planned;
    }

    /**
     * Exit a trading position
     * Verkauft exakt die Rohmenge aus dem Entry (keine Decimals-Annahme).
     * Fehlschlag: Retry im nächsten Takt; ab MAX_EXIT_FAILURES Alarm + Entry-Stopp.
     */
    async exitPosition(address, position, reason) {
        this.busy.add(address);
        try {
            console.log(`🚪 Exiting position: ${position.token} - ${reason}`);
            const amountRaw = await this.resolveSellAmount(address, position);
            if (amountRaw === 0n) return this.closeReconciled(address, position, reason);

            const result = await this.swapper.swap(address, USDC_MINT, amountRaw, this.config.dryRun);
            this.closePosition(address, position, reason, result);
        } catch (error) {
            this.recordExitFailure(address, position, error);
        } finally {
            this.busy.delete(address);
        }
    }

    /**
     * Abschluss nach erfolgreichem Verkauf: PnL, Zustand, Log
     */
    closePosition(address, position, reason, result) {
        const finalValue = result.outputAmount;
        const pnl = finalValue - position.usdcInvested;
        const pnlPercent = (pnl / position.usdcInvested) * 100;

        console.log(`✅ Position closed: ${position.token} → $${finalValue.toFixed(2)} USDC`);
        console.log(`📈 P&L: ${pnl > 0 ? '+' : ''}$${pnl.toFixed(2)} (${pnl > 0 ? '+' : ''}${pnlPercent.toFixed(1)}%)`);

        this.positions.delete(address);
        this.savePositions();
        this.recordPnl(pnl);

        this.logTrade({
            type: 'EXIT', token: position.token, address, strategy: position.strategy, reason,
            entryPrice: position.entryPrice, exitPrice: finalValue / position.amount,
            entryTime: position.entryTime, exitTime: new Date().toISOString(),
            invested: position.usdcInvested, finalValue, pnl, pnlPercent,
            signature: result.signature, dryRun: this.config.dryRun
        });
    }

    /**
     * Saldo 0 nach Fehlversuch: ein früherer Swap ist gelandet. Position schließen;
     * PnL unbekannt ⇒ Alarm zur manuellen Prüfung (Wallet-Historie).
     */
    closeReconciled(address, position, reason) {
        this.positions.delete(address);
        this.savePositions();
        this.logTrade({ type: 'EXIT_RECONCILED', token: position.token, address, reason,
            invested: position.usdcInvested, exitFailures: position.exitFailures,
            lastExitSignature: position.lastExitSignature ?? null, dryRun: this.config.dryRun });
        this.alert('EXIT_RECONCILED', { token: position.token, address,
            note: 'On-Chain-Saldo 0 — PnL nicht verbucht, Wallet-Historie prüfen' });
    }

    /**
     * Fehlversuch zählen; einmalig Alarm beim Erreichen des Limits
     */
    recordExitFailure(address, position, error) {
        position.exitFailures = (position.exitFailures || 0) + 1;
        if (error.signature) position.lastExitSignature = error.signature;
        this.savePositions();
        console.error(`❌ Failed to exit position for ${position.token} (Versuch ${position.exitFailures}, Retry im nächsten Takt):`, error.message);
        if (position.exitFailures === this.config.maxExitFailures) {
            this.alert('EXIT_FAILED', { token: position.token, address,
                attempts: position.exitFailures, error: error.message });
        }
    }

    /**
     * Alarm: in trades.log protokollieren und neue Entries sperren (Exits laufen weiter)
     */
    alert(kind, details) {
        console.error(`🚨 ALERT ${kind}:`, JSON.stringify(details));
        this.entryHalt = this.entryHalt || `${kind} (${details.token ?? '?'})`;
        this.logTrade({ type: 'ALERT', alert: kind, ...details });
    }

    /**
     * Kerzen (abgeschlossen) + Indikatoren; Refresh nur bei neuer Bar
     */
    async getSignalBars(mint) {
        const barMs = this.config.barHours * 3600 * 1000;
        const barKey = Math.floor(Date.now() / barMs);
        let m = this.markets.get(mint);

        const need = Math.max(this.config.emaLen, this.config.donchian, this.config.atrLen) + 20;
        const opts = { timeframe: 'hour', aggregate: this.config.barHours, bars: need };
        if (!m) {
            const { pool } = await gecko.poolWithHistory(mint, opts, need - 1);
            m = { pool: pool.address, tokenSide: pool.baseIsToken ? 'base' : 'quote', bars: [], barKey: -1 };
            this.markets.set(mint, m);
        }
        if (m.barKey !== barKey) {
            const bars = await gecko.ohlcv(m.pool, { ...opts, tokenSide: m.tokenSide });
            m.bars = bars.filter(b => b.t + barMs <= Date.now()); // nur abgeschlossene Bars
            m.ind = strategy.indicators(m.bars, this.params());
            m.barKey = barKey;
        }
        return { bars: m.bars, ind: m.ind };
    }

    /**
     * Strategie-Parameter aus Config
     */
    params() {
        const c = this.config;
        return { ...strategy.DEFAULTS, donchian: c.donchian, emaLen: c.emaLen, atrLen: c.atrLen,
            atrMult: c.atrMult, riskPct: c.riskPct, hardStopPct: c.stopLoss, maxPositionUsd: c.maxPositionUsd };
    }

    /**
     * DexScreener-Snapshot für bis zu 30 Mints je Request (liquidester Pair je Token)
     */
    async getTokensData(mints) {
        const out = new Map();
        for (let k = 0; k < mints.length; k += 30) {
            const batch = mints.slice(k, k + 30);
            try {
                const response = await axios.get(`https://api.dexscreener.com/tokens/v1/solana/${batch.join(',')}`, { timeout: 10000 });
                for (const pair of response.data || []) {
                    const t = this.mapPair(pair);
                    if (!batch.includes(t.address)) continue;
                    if (!out.has(t.address) || t.liquidity > out.get(t.address).liquidity) out.set(t.address, t);
                }
            } catch (error) {
                console.error('❌ Error fetching token data:', error.message);
            }
        }
        return out;
    }

    /**
     * DexScreener-Pair -> Token-Snapshot
     */
    mapPair(pair) {
        return {
            address: pair.baseToken.address,
            symbol: pair.baseToken.symbol,
            name: pair.baseToken.name,
            price: parseFloat(pair.priceUsd) || 0,
            priceChange24h: parseFloat(pair.priceChange?.h24) || 0,
            volume24h: parseFloat(pair.volume?.h24) || 0,
            liquidity: parseFloat(pair.liquidity?.usd) || 0,
            marketCap: parseFloat(pair.fdv) || 0,
            pairAddress: pair.pairAddress
        };
    }

    /**
     * Kapital für Vol-Sizing: DRY_RUN = Paper-Equity + realisierte PnL, sonst USDC-Saldo
     */
    async getEquity() {
        if (this.config.dryRun) return this.config.paperEquity + this.realizedPnl;
        return this.getUsdcBalance();
    }

    /**
     * USDC-Saldo der Wallet (SPL-Token-Konten)
     */
    async getUsdcBalance() {
        const { PublicKey } = require('@solana/web3.js');
        const res = await this.swapper.connection.getParsedTokenAccountsByOwner(
            this.swapper.wallet.publicKey, { mint: new PublicKey(USDC_MINT) });
        return res.value.reduce((s, a) => s + (a.account.data.parsed.info.tokenAmount.uiAmount || 0), 0);
    }

    /**
     * Check wallet balances
     */
    async checkBalance() {
        try {
            const sol = (await this.swapper.connection.getBalance(this.swapper.wallet.publicKey)) / 1e9;
            const usdc = await this.getUsdcBalance();
            console.log(`💳 Balance: ${sol.toFixed(4)} SOL, ${usdc.toFixed(2)} USDC` +
                (this.config.dryRun ? ` (Paper-Equity: ${this.config.paperEquity} USDC)` : ''));
        } catch (error) {
            console.error('❌ Balance check failed:', error.message);
        }
    }

    /**
     * Realisierte PnL des aktuellen UTC-Tages aus trades.log
     */
    loadDailyPnl() {
        const day = new Date().toISOString().slice(0, 10);
        const state = { day, pnl: 0 };
        const logFile = this.statePath('trades.log');
        if (!fs.existsSync(logFile)) return state;
        for (const line of fs.readFileSync(logFile, 'utf8').split('\n')) {
            try {
                const e = JSON.parse(line);
                if (e.type === 'EXIT' && e.timestamp?.startsWith(day) && Number.isFinite(e.pnl)) state.pnl += e.pnl;
            } catch { /* nicht-JSON-Zeilen ignorieren */ }
        }
        return state;
    }

    /**
     * PnL verbuchen (Tageswechsel UTC setzt zurück)
     */
    recordPnl(pnl) {
        const day = new Date().toISOString().slice(0, 10);
        if (this.dailyPnl.day !== day) this.dailyPnl = { day, pnl: 0 };
        this.dailyPnl.pnl += pnl;
        this.realizedPnl += pnl;
    }

    /**
     * MAX_DAILY_LOSS: keine neuen Entries, Exits laufen weiter
     */
    isHalted() {
        const day = new Date().toISOString().slice(0, 10);
        if (this.dailyPnl.day !== day) this.dailyPnl = { day, pnl: 0 };
        return this.dailyPnl.pnl <= -this.config.maxDailyLoss;
    }

    /**
     * Save positions to file
     */
    savePositions() {
        const positionsFile = this.statePath('positions.json');
        const positionsArray = Array.from(this.positions.entries()).map(([address, position]) => ({
            address,
            ...position
        }));

        atomicWriteJson(positionsFile, positionsArray);
    }

    /**
     * Load positions from file
     */
    loadPositions() {
        const positionsFile = this.statePath('positions.json');

        if (fs.existsSync(positionsFile)) {
            try {
                const data = JSON.parse(fs.readFileSync(positionsFile, 'utf8'));
                data.forEach(pos => {
                    if (!pos.amountRaw) {
                        console.error(`⚠️  ${pos.token}: Altformat ohne amountRaw — bitte manuell prüfen, nicht geladen`);
                        return;
                    }
                    this.positions.set(pos.address, pos);
                });
                console.log(`📁 Loaded ${this.positions.size} existing positions`);
            } catch (error) {
                // Fail-closed: lieber nicht starten als gehaltene Tokens unverwaltet lassen
                throw new Error(`positions.json unlesbar (${error.message}) — Start verweigert; Datei prüfen/wiederherstellen`);
            }
        }
    }

    /**
     * Log trade to file
     */
    logTrade(trade) {
        const logEntry = {
            timestamp: new Date().toISOString(),
            ...trade
        };

        console.log('📝', JSON.stringify(logEntry));

        const logFile = this.statePath('trades.log');
        fs.appendFileSync(logFile, JSON.stringify(logEntry) + '\n');
    }

    /** Pfad einer Zustandsdatei (STATE_DIR, Default: trading/) */
    statePath(name) {
        return path.join(this.config.stateDir, name);
    }

    /**
     * Utility: Sleep for specified milliseconds
     */
    sleep(ms) {
        return new Promise(resolve => setTimeout(resolve, ms));
    }
}

module.exports = TradingMonitor;
module.exports.resolveDryRun = resolveDryRun;
module.exports.redactUrl = redactUrl;
module.exports.atomicWriteJson = atomicWriteJson;

// Run the monitor
if (require.main === module) {
    const monitor = new TradingMonitor();

    // Load existing positions
    monitor.loadPositions();

    // Start monitoring
    monitor.start().catch(error => {
        console.error('💥 Monitor crashed:', error);
        process.exit(1);
    });
}
