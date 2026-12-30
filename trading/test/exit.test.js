'use strict';
// Exit-Robustheit: Retry-Cap, Saldo-Abgleich, Ersatzkurs, atomarer Zustand, Fail-closed-Start.
// Offline: Swapper wird gemockt, Zustand liegt in einem temporären STATE_DIR.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const TradingMonitor = require('../monitor');
const { atomicWriteJson } = require('../monitor');

const quiet = () => {
    const saved = [console.log, console.error, console.warn];
    console.log = console.error = console.warn = () => {};
    return () => { [console.log, console.error, console.warn] = saved; };
};

/** Monitor mit frischem STATE_DIR und Mock-Swapper */
function makeMonitor(swapper = {}, env = {}) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocl-exit-'));
    Object.assign(process.env, { STATE_DIR: dir, DRY_RUN: '' }, env);
    const restore = quiet();
    try {
        const m = new TradingMonitor();
        m.swapper = swapper;
        return { m, dir };
    } finally {
        restore();
    }
}

const position = (extra = {}) => ({
    token: 'TST', address: 'MintTST', strategy: 'legacy', entryPrice: 1, amount: 10,
    amountRaw: '10000000', decimals: 6, usdcInvested: 10, stopLoss: 0.9,
    entryTime: new Date().toISOString(), exitFailures: 0, ...extra
});

const logLines = (dir) => fs.readFileSync(path.join(dir, 'trades.log'), 'utf8')
    .trim().split('\n').map((l) => JSON.parse(l));

async function run(fn) {
    const restore = quiet();
    try { return await fn(); } finally { restore(); }
}

test('atomicWriteJson schreibt vollständig, ohne tmp-Rest', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ocl-aw-'));
    const file = path.join(dir, 'p.json');
    atomicWriteJson(file, [{ a: 1 }]);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(file, 'utf8')), [{ a: 1 }]);
    assert.deepStrictEqual(fs.readdirSync(dir), ['p.json']);
});

test('loadPositions: unlesbare Datei ⇒ Start verweigert (fail-closed)', () => {
    const { m, dir } = makeMonitor();
    fs.writeFileSync(path.join(dir, 'positions.json'), '[{"address": "x", ');
    assert.throws(() => m.loadPositions(), /Start verweigert/);
});

test('Exit-Fehler: Alarm + Entry-Stopp genau beim Limit, Position bleibt verwaltet', async () => {
    const swapper = { swap: async () => { throw new Error('RPC down'); } };
    const { m, dir } = makeMonitor(swapper, { MAX_EXIT_FAILURES: '3' });
    m.positions.set('MintTST', position());
    for (let i = 0; i < 4; i++) {
        await run(() => m.exitPosition('MintTST', m.positions.get('MintTST'), 'stop'));
    }
    assert.strictEqual(m.positions.get('MintTST').exitFailures, 4);
    assert.match(m.entryHalt, /EXIT_FAILED/);
    const alerts = logLines(dir).filter((e) => e.type === 'ALERT');
    assert.strictEqual(alerts.length, 1, 'Alarm nur einmal');
    assert.strictEqual(alerts[0].attempts, 3);
    delete process.env.MAX_EXIT_FAILURES;
});

test('Live-Retry: Saldo 0 ⇒ Swap war gelandet, Position wird abgeglichen geschlossen', async () => {
    let swaps = 0;
    const swapper = { swap: async () => { swaps++; }, getTokenBalanceRaw: async () => 0n };
    const { m, dir } = makeMonitor(swapper);
    m.config.dryRun = false;
    m.positions.set('MintTST', position({ exitFailures: 1, lastExitSignature: 'SIG1' }));
    await run(() => m.exitPosition('MintTST', m.positions.get('MintTST'), 'stop'));
    assert.strictEqual(swaps, 0);
    assert.strictEqual(m.positions.size, 0);
    const types = logLines(dir).map((e) => e.type);
    assert.deepStrictEqual(types, ['EXIT_RECONCILED', 'ALERT']);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(path.join(dir, 'positions.json'), 'utf8')), []);
});

test('Live-Retry: Restsaldo < geplant ⇒ nur Saldo verkaufen', async () => {
    let sold = null;
    const swapper = {
        getTokenBalanceRaw: async () => 4000000n,
        swap: async (_in, _out, amount) => { sold = amount; return { outputAmount: 3.6, signature: 'S' }; }
    };
    const { m } = makeMonitor(swapper);
    m.config.dryRun = false;
    m.positions.set('MintTST', position({ exitFailures: 2 }));
    await run(() => m.exitPosition('MintTST', m.positions.get('MintTST'), 'stop'));
    assert.strictEqual(sold, 4000000n);
    assert.strictEqual(m.positions.size, 0);
});

test('Kein DexScreener-Kurs ⇒ Jupiter-Ersatzkurs, Stop greift trotzdem', async () => {
    let sold = false;
    const swapper = {
        getQuote: async () => ({ outAmount: '8000000' }), // 8 USDC für 10 Tokens ⇒ 0,80 < Stop 0,90
        swap: async () => { sold = true; return { outputAmount: 8, signature: 'S' }; }
    };
    const { m } = makeMonitor(swapper);
    m.positions.set('MintTST', position());
    await run(() => m.checkPosition('MintTST', m.positions.get('MintTST'), undefined));
    assert.ok(sold, 'Stop-Exit trotz fehlendem DexScreener-Kurs');
});

test('Gar kein Kurs ⇒ Alarm nach MAX_PRICE_MISSES Takten', async () => {
    const swapper = { getQuote: async () => { throw new Error('quote down'); } };
    const { m, dir } = makeMonitor(swapper);
    m.positions.set('MintTST', position());
    for (let i = 0; i < 3; i++) {
        await run(() => m.checkPosition('MintTST', m.positions.get('MintTST'), undefined));
    }
    assert.match(m.entryHalt, /PRICE_UNAVAILABLE/);
    assert.strictEqual(logLines(dir).filter((e) => e.alert === 'PRICE_UNAVAILABLE').length, 1);
});

test('Entry gesendet, aber unbestätigt ⇒ Alarm mit Signatur + Entry-Stopp', async () => {
    const err = Object.assign(new Error('confirm timeout'), { signature: 'SIGX', unconfirmed: true });
    const swapper = { swap: async () => { throw err; } };
    const { m, dir } = makeMonitor(swapper);
    await run(() => m.enterPosition({ symbol: 'TST', address: 'MintTST', price: 1 }, 10,
        { strategy: 'legacy', reason: 't' }));
    assert.strictEqual(m.positions.size, 0);
    assert.match(m.entryHalt, /ENTRY_UNCONFIRMED/);
    assert.strictEqual(logLines(dir)[0].signature, 'SIGX');
});

test('Entry-Stopp blockiert scanMarkets', async () => {
    const { m } = makeMonitor();
    m.entryHalt = 'EXIT_FAILED (TST)';
    let scanned = false;
    m.scanTrend = async () => { scanned = true; };
    m.scanLegacy = async () => { scanned = true; };
    await run(() => m.scanMarkets());
    assert.strictEqual(scanned, false);
});
