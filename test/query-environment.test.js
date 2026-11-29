import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel, UnsupportedFeatureError} from '../src/index.js';
import {nativeSQLite} from './native-sqlite.js';
import {migrateSQLite} from '../src/sqlite.js';

const model = defineModel(root => {
    const columns = root.db({name: 'audit', implementation: 'sqlite'}).packages()
        .package({name: 'app'}).tables().table({name: 'customer', pkey: 'id'}).columns();
    columns.column({name: 'id', dtype: 'I'});
    columns.column({name: 'label', dtype: 'T'});
});
const request = {operation: 'select', table: 'app.customer', columns: '$label', order_by: '$id'};
const key = 'env_app_customer_condition_audit';
const blocked = {[key]: '$id=1'};
const expected = {name: 'UnsupportedFeatureError', message: `environment key '${key}' is not available in this release`};

// Python application._check_environment_keys rejects by key, not by value or queried table.
test('legacy environment keys fail explicitly during compilation', () => {
    for (const name of [key, 'env_other_table_condition_active', 'env_app_città_condition_attività', 'sql_comment', 'sql_details']) {
        for (const value of ['$id=1', '', false, null]) {
            assert.throws(() => model.queries().compile({...request, environment: {[name]: value}}), {
                name: 'UnsupportedFeatureError', message: `environment key '${name}' is not available in this release`,
            });
        }
    }
});

test('two-row SQLite query cannot silently ignore an environment condition', async () => {
    const adapter = nativeSQLite();
    try {
        await migrateSQLite(adapter, model.toMigration());
        const db = model.queries(adapter);
        await db.table('app.customer').insert({id: 1, label: 'A'});
        await db.table('app.customer').insert({id: 2, label: 'B'});
        assert.deepEqual(await db.execute(request), [{label: 'A'}, {label: 'B'}]);
        let reads = 0;
        const tracked = {query(...args) { reads++; return adapter.query(...args); }, execute: (...args) => adapter.execute(...args)};
        const guarded = model.queries(tracked);
        // query() eagerly compiles; even the public query construction fails closed.
        assert.throws(() => guarded.table('app.customer').query({...request, environment: blocked}), expected);
        await assert.rejects(guarded.execute({...request, environment: blocked}), UnsupportedFeatureError);
        for (const environment of [blocked, () => blocked]) {
            await assert.rejects(model.queries(tracked, {environment}).execute(request), expected);
        }
        await guarded.transaction(async tx => {
            await assert.rejects(tx.execute({...request, environment: blocked}), expected);
        });
        assert.equal(reads, 0, 'invalid environments must not reach the SQL driver');
        assert.deepEqual(await guarded.execute({...request, where: '$id=:env_id', environment: {id: 1}}), [{label: 'A'}]);
        assert.equal(reads, 1);
    } finally { await adapter.close(); }
});

test('a reused query rechecks the runtime environment at each terminal', async () => {
    const environment = {};
    let reads = 0;
    const adapter = {query() { reads++; return []; }};
    const query = model.queries(adapter, {environment: () => environment}).table('app.customer').query({columns: '$label', order_by: '$id'});
    environment[key] = '$id=1';
    for (const terminal of ['fetch', 'fetchRecord', 'count', 'exists']) {
        await assert.rejects(query[terminal](), expected);
    }
    assert.equal(reads, 0);
    delete environment[key];
    assert.deepEqual(await query.fetch(), []);
    assert.equal(reads, 1);
});
