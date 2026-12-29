'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { resolveDryRun } = require('../monitor');

test('DRY_RUN fail-safe: unset/empty/typo → paper', () => {
    for (const v of [undefined, '', 'true', 'TRUE', 'yes', 'flase', '0', ' ']) {
        assert.strictEqual(resolveDryRun({ DRY_RUN: v }), true, `value ${JSON.stringify(v)}`);
    }
});

test('DRY_RUN=false (case/space-insensitive) → live', () => {
    for (const v of ['false', 'FALSE', ' false ']) {
        assert.strictEqual(resolveDryRun({ DRY_RUN: v }), false);
    }
});
