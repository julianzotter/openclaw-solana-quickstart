const { Connection, Keypair, PublicKey, VersionedTransaction } = require('@solana/web3.js');
const axios = require('axios');
const fs = require('fs');
const path = require('path');

const USDC_MINT = 'EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v';

/**
 * Jupiter liefert priceImpactPct als Bruchteil (0.19 = 19 %), nicht in Prozent.
 * Empirisch geprüft 2026-12-29: USDC→JTO, 10 vs. 200 000 USDC → Kurs −18,9 %, API 0.1936.
 */
const priceImpactPercent = (quote) => 100 * Math.abs(parseFloat(quote?.priceImpactPct || 0));

/** Grenze in Prozent; Überschreitung blockiert den Swap (auch im DRY_RUN, damit Paper = Live). */
const assertPriceImpact = (impactPct, maxPct) => {
    if (!(impactPct <= maxPct)) {
        throw new Error(`Price Impact ${impactPct.toFixed(2)} % > Limit ${maxPct} % — Swap abgebrochen`);
    }
};

class JupiterSwap {
    /**
     * @param {string} rpcUrl
     * @param {number} maxSlippage in %
     * @param {{allowEphemeralWallet?: boolean}} opts  Dry-Run ohne Wallet-Datei
     */
    constructor(rpcUrl = 'https://api.mainnet-beta.solana.com', maxSlippage = 1, opts = {}) {
        this.connection = new Connection(rpcUrl, 'confirmed');
        this.maxSlippage = maxSlippage;
        this.maxPriceImpactPct = parseFloat(opts.maxPriceImpactPct ?? process.env.MAX_PRICE_IMPACT ?? 1);
        // quote-api.jup.ag/v6 ist abgekündigt; Nachfolger: api.jup.ag/swap/v1
        this.baseUrl = process.env.JUPITER_API_URL || 'https://api.jup.ag/swap/v1';
        this.decimalsCache = new Map([[USDC_MINT, 6]]);

        const walletPath = path.join(process.env.HOME, '.openclaw/workspace/solana-wallet.json');
        if (fs.existsSync(walletPath)) {
            if ((fs.statSync(walletPath).mode & 0o077) !== 0) {
                throw new Error(`Wallet-Datei ist für andere lesbar: chmod 600 ${walletPath}`);
            }
            const secretKey = new Uint8Array(JSON.parse(fs.readFileSync(walletPath, 'utf8')));
            this.wallet = Keypair.fromSecretKey(secretKey);
            this.ephemeral = false;
        } else if (opts.allowEphemeralWallet) {
            this.wallet = Keypair.generate(); // nur Paper-Trading: signiert nie
            this.ephemeral = true;
            console.log('⚠️  Keine Wallet-Datei — ephemere Wallet nur für DRY_RUN');
        } else {
            throw new Error(`Wallet file not found: ${walletPath}`);
        }

        console.log(`🔑 Wallet loaded: ${this.wallet.publicKey.toString()}`);
    }

    /**
     * Token-Decimals on-chain lesen (Jupiter-Quotes enthalten keine Decimals).
     * @param {string} mint
     * @returns {Promise<number>}
     */
    async getDecimals(mint) {
        if (this.decimalsCache.has(mint)) return this.decimalsCache.get(mint);
        const supply = await this.connection.getTokenSupply(new PublicKey(mint));
        const decimals = supply.value.decimals;
        this.decimalsCache.set(mint, decimals);
        return decimals;
    }

    /**
     * Get a swap quote from Jupiter
     * @param {string} inputMint - Input token mint address
     * @param {string} outputMint - Output token mint address
     * @param {number} amount - Amount to swap (in token's native units)
     * @returns {Promise<Object>} Quote object
     */
    async getQuote(inputMint, outputMint, amount) {
        try {
            const params = new URLSearchParams({
                inputMint,
                outputMint,
                amount: amount.toString(),
                slippageBps: Math.floor(this.maxSlippage * 100), // Convert % to basis points
                onlyDirectRoutes: 'false',
                asLegacyTransaction: 'false'
            });

            const response = await axios.get(`${this.baseUrl}/quote?${params}`);
            
            if (!response.data) {
                throw new Error('No quote received from Jupiter');
            }

            return response.data;
        } catch (error) {
            console.error('❌ Error getting quote:', error.message);
            throw error;
        }
    }

    /**
     * Execute a swap using Jupiter
     * @param {Object} quote - Quote object from getQuote()
     * @param {boolean} dryRun - If true, don't actually execute the trade
     * @returns {Promise<string>} Transaction signature
     */
    async executeSwap(quote, dryRun = false) {
        try {
            if (dryRun) {
                console.log('🧪 DRY RUN: Would execute swap:', {
                    input: quote.inputMint,
                    output: quote.outputMint,
                    inAmount: quote.inAmount,
                    outAmount: quote.outAmount,
                    slippage: this.maxSlippage + '%'
                });
                return 'DRY_RUN_TX_' + Date.now();
            }

            if (this.ephemeral) {
                throw new Error('Ephemere Wallet: Live-Swap verweigert (nur DRY_RUN)');
            }

            // Get swap transaction
            const swapResponse = await axios.post(`${this.baseUrl}/swap`, {
                quoteResponse: quote,
                userPublicKey: this.wallet.publicKey.toString(),
                wrapAndUnwrapSol: true,
                dynamicComputeUnitLimit: true,
                prioritizationFeeLamports: 'auto'
            });

            if (!swapResponse.data?.swapTransaction) {
                throw new Error('No swap transaction received from Jupiter');
            }

            // Deserialize and sign transaction
            const swapTransactionBuf = Buffer.from(swapResponse.data.swapTransaction, 'base64');
            const transaction = VersionedTransaction.deserialize(swapTransactionBuf);
            transaction.sign([this.wallet]);

            // Send transaction
            const signature = await this.connection.sendTransaction(transaction, {
                skipPreflight: false,
                maxRetries: 3
            });

            console.log('📤 Transaction sent:', signature);

            // Wait for confirmation — Fehler nach dem Senden: Signatur anhängen,
            // denn die Transaktion kann trotzdem gelandet sein (Aufrufer gleicht Saldo ab)
            let confirmation;
            try {
                confirmation = await this.connection.confirmTransaction(signature, 'confirmed');
            } catch (error) {
                error.signature = signature;
                error.unconfirmed = true;
                throw error;
            }

            if (confirmation.value.err) {
                throw new Error(`Transaction failed: ${JSON.stringify(confirmation.value.err)}`);
            }

            console.log('✅ Transaction confirmed:', signature);
            return signature;

        } catch (error) {
            console.error('❌ Error executing swap:', error.message);
            throw error;
        }
    }

    /**
     * Perform a complete swap operation (quote + execute)
     * @param {string} inputToken - Input token symbol or mint
     * @param {string} outputToken - Output token symbol or mint  
     * @param {number|string|bigint} amount - Amount in base units (Rohmenge)
     * @param {boolean} dryRun - Paper trading mode
     * @returns {Promise<Object>} Swap result
     */
    async swap(inputToken, outputToken, amount, dryRun = false) {
        const startTime = Date.now();
        
        try {
            console.log(`🔄 Initiating swap: ${amount} ${inputToken} → ${outputToken}`);

            // Convert token symbols to mint addresses if needed
            const inputMint = await this.getMintAddress(inputToken);
            const outputMint = await this.getMintAddress(outputToken);

            // Get quote
            const quote = await this.getQuote(inputMint, outputMint, amount);
            
            // Decimals on-chain (Quote liefert keine) — vorher fix 6 angenommen
            const inputDecimals = await this.getDecimals(inputMint);
            const outputDecimals = await this.getDecimals(outputMint);
            const inputAmount = Number(quote.inAmount) / 10 ** inputDecimals;
            const outputAmount = Number(quote.outAmount) / 10 ** outputDecimals;
            const priceImpact = priceImpactPercent(quote); // in Prozent
            // Nur Einstiege blockieren: ein blockierter Ausstieg ließe eine Position ungeschützt
            if (inputMint === USDC_MINT) assertPriceImpact(priceImpact, this.maxPriceImpactPct);
            else if (priceImpact > this.maxPriceImpactPct) console.warn(`⚠️  Exit mit hohem Price Impact: ${priceImpact.toFixed(2)} %`);

            console.log(`📊 Quote: ${inputAmount} ${inputToken} → ${outputAmount.toFixed(6)} ${outputToken}`);
            console.log(`📈 Price Impact: ${priceImpact.toFixed(2)}%`);

            // Execute swap
            const signature = await this.executeSwap(quote, dryRun);

            const executionTime = Date.now() - startTime;

            const result = {
                signature,
                inputToken,
                outputToken,
                inputMint,
                outputMint,
                inputAmount,
                outputAmount,
                inputAmountRaw: quote.inAmount,   // Basiseinheiten (String, verlustfrei)
                outputAmountRaw: quote.outAmount,
                inputDecimals,
                outputDecimals,
                priceImpact,
                executionTime,
                timestamp: new Date().toISOString(),
                dryRun
            };

            // Log trade
            this.logTrade(result);

            return result;

        } catch (error) {
            console.error(`❌ Swap failed: ${error.message}`);
            throw error;
        }
    }

    /**
     * On-chain-Saldo eines Tokens in Basiseinheiten (Summe aller Token-Accounts der Wallet)
     * @param {string} mint
     * @returns {Promise<bigint>}
     */
    async getTokenBalanceRaw(mint) {
        const res = await this.connection.getParsedTokenAccountsByOwner(
            this.wallet.publicKey, { mint: new PublicKey(mint) });
        return res.value.reduce((s, a) => s + BigInt(a.account.data.parsed.info.tokenAmount.amount), 0n);
    }

    /**
     * Get mint address for a token symbol
     * @param {string} token - Token symbol or mint address
     * @returns {Promise<string>} Mint address
     */
    async getMintAddress(token) {
        // If it's already a mint address, return as-is
        if (/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(token)) {
            return token;
        }

        // Common token mint addresses
        const tokenMints = {
            'SOL': 'So11111111111111111111111111111111111111112', // Wrapped SOL
            'USDC': USDC_MINT,
            'USDT': 'Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB',
            'RAY': '4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R',
            'SRM': 'SRMuApVNdxXokk5GT7XD5cUUgXMBCoAz2LHeuAoKWRt'
        };

        const mint = tokenMints[token.toUpperCase()];
        if (!mint) {
            throw new Error(`Unknown token symbol: ${token}`);
        }

        return mint;
    }

    /**
     * Log trade to file and console
     * @param {Object} trade - Trade result object
     */
    logTrade(trade) {
        const logEntry = {
            timestamp: trade.timestamp,
            type: 'SWAP',
            input: `${trade.inputAmount} ${trade.inputToken}`,
            output: `${trade.outputAmount.toFixed(6)} ${trade.outputToken}`,
            priceImpact: `${trade.priceImpact.toFixed(2)}%`,
            executionTime: `${trade.executionTime}ms`,
            signature: trade.signature,
            dryRun: trade.dryRun
        };

        console.log('💰', JSON.stringify(logEntry, null, 2));

        // Append to trades log file
        const logFile = path.join(__dirname, 'trades.log');
        const logLine = JSON.stringify(logEntry) + '\n';
        
        fs.appendFileSync(logFile, logLine);
    }
}

module.exports = JupiterSwap;
module.exports.USDC_MINT = USDC_MINT;
module.exports.priceImpactPercent = priceImpactPercent;
module.exports.assertPriceImpact = assertPriceImpact;

// CLI usage example
if (require.main === module) {
    async function main() {
        const args = process.argv.slice(2);
        
        if (args.length < 3) {
            console.log('Usage: node swap.js <inputToken> <outputToken> <amount> [dryRun]');
            console.log('Example: node swap.js USDC SOL 10 true');
            process.exit(1);
        }

        const [inputToken, outputToken, amount, dryRun] = args;
        const isDryRun = dryRun === 'true';

        try {
            const swapper = new JupiterSwap(process.env.RPC_URL, 1, { allowEphemeralWallet: isDryRun });
            const inputMint = await swapper.getMintAddress(inputToken);
            const decimals = await swapper.getDecimals(inputMint);
            const raw = BigInt(Math.round(parseFloat(amount) * 10 ** decimals)); // UI -> Basiseinheiten
            const result = await swapper.swap(inputToken, outputToken, raw, isDryRun);
            
            console.log('✅ Swap completed:', result.signature);
        } catch (error) {
            console.error('❌ Swap failed:', error.message);
            process.exit(1);
        }
    }

    main();
}