import {pythonPlan} from './native-plan.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {assertSameSource} from './source-parity.js';
import {defineModel} from '../src/index.js';
import {readFormulas} from '../examples/read-formulas.js';
import {migrateSQLite} from '../src/sqlite.js';
import {nativeSQLite} from './native-sqlite.js';
import oracle from './fixtures/reads.json' with {type: 'json'};

const model = defineModel(readFormulas);
test('computed read model and migrate match the independent Python recipe', () => {
    assertSameSource(model, oracle.source);
    assert.deepEqual(model.toMigration(), oracle.desired);
});
for (const c of oracle.cases) test(`Computed read SQL/parameters match Python: ${c.name}`, () => {
    const original = structuredClone(c.request), source = model.toTytx();
    const expected = structuredClone(c.compiled);
    // The Rust optimizer orders by the first projected expression's ordinal.
    if (['repeated_formula_reuses_scope', 'formula_distinct'].includes(c.name)) {
        const expression = '( "t0"."unit_price" * :f1_rate )';
        assert.ok(expected.sql.startsWith('SELECT ' + (c.request.distinct ? 'DISTINCT ' : '') + expression));
        expected.sql = expected.sql.replace('ORDER BY ' + expression, 'ORDER BY 1');
    }
    for (let i = 0; i < 2; i++) assert.deepEqual(pythonPlan(model.queries().compile(c.request), expected), expected);
    assert.deepEqual(c.request, original);
    assert.equal(model.toTytx(), source);
});
test('computed reads execute with exactly the Python SQLite results', async () => {
    const db = nativeSQLite();
    try {
        await migrateSQLite(db, model.toMigration());
        const queries = model.queries(db);
        for (const c of oracle.cases) assert.deepEqual(await queries.execute(c.request), c.rows, c.name);
    } finally { await db.close(); }
});
test('missing environment and non-portable environment values fail explicitly', () => {
    assert.throws(() => model.queries().compile({operation: 'select', table: 'read.item', columns: '$label'}), /#ENV/);
    assert.throws(() => model.queries().compile({operation: 'select', table: 'read.item', columns: '$env_value', environment: {value: {a: 1}}}), /not portable/);
});
