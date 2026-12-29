'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { priceImpactPercent, assertPriceImpact } = require('../swap');

test('priceImpactPct: API-Bruchteil → Prozent', () => {
    assert.ok(Math.abs(priceImpactPercent({ priceImpactPct: '0.1936' }) - 19.36) < 1e-9);
    assert.strictEqual(priceImpactPercent({}), 0);
    assert.ok(Math.abs(priceImpactPercent({ priceImpactPct: '-0.002' }) - 0.2) < 1e-9);
});

test('assertPriceImpact blockiert über Limit und bei NaN', () => {
    assert.doesNotThrow(() => assertPriceImpact(0.5, 1));
    assert.throws(() => assertPriceImpact(1.5, 1), /Limit/);
    assert.throws(() => assertPriceImpact(NaN, 1), /Limit/);
});
