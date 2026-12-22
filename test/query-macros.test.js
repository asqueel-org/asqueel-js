import {currentCorpus, pythonPlan, templateValues} from './native-plan.js';
import test from 'node:test';
import assert from 'node:assert/strict';
import {assertSameSource} from './source-parity.js';
import {defineModel} from '../src/index.js';
import {queryMacros} from '../examples/query-macros.js';
import {migrateSQLite} from '../src/sqlite.js';
import {nativeSQLite} from './native-sqlite.js';
import legacy from './fixtures/macros.json' with {type: 'json'};
const oracle = currentCorpus(legacy);
const model = defineModel(queryMacros);
test('TEMPLATE/IN_RANGE model/migrate match independent Python', () => {
    assertSameSource(model, oracle.source);
    assert.deepEqual(model.toMigration(), oracle.desired);
});
for (const c of oracle.cases) test(`Macro SQL/parameters exactly match Python: ${c.name}`, () => {
    const before = structuredClone(c.request), source = model.toTytx();
    assert.deepEqual(pythonPlan(model.queries().compile(c.request), c.compiled), c.compiled);
    assert.deepEqual(pythonPlan(model.queries().compile(c.request), c.compiled), c.compiled);
    assert.deepEqual(c.request, before);
    assert.equal(model.toTytx(), source);
});
for (const c of oracle.errors) if (templateValues.has(c.name)) {
    test('Rust template executes: ' + c.name, async () => {
        const db = nativeSQLite();
        try {
            await migrateSQLite(db, model.toMigration());
            const queries = model.queries(db);
            for (const seed of oracle.cases.filter(x => x.request.operation === 'insert'))
                await queries.execute(seed.request);
            const rows = await queries.execute({...c.request, order_by: '$id'});
            assert.deepEqual(rows.map(row => Object.values(row)[0]), templateValues.get(c.name));
        } finally { await db.close(); }
    });
} else test(`Macro rejected like Python: ${c.name}`, () => {
    assert.throws(() => model.queries().compile(c.request));
});
test('TEMPLATE/IN_RANGE macros execute on real SQLite with Python results', async () => {
    const db = nativeSQLite();
    try {
        await migrateSQLite(db, model.toMigration());
        const queries = model.queries(db);
        for (const c of oracle.cases) assert.deepEqual(await queries.execute(c.request), c.rows, c.name);
    } finally { await db.close(); }
});
