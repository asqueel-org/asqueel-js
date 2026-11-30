// Removal of tables, indexes and foreign keys on SQLite (allowRemovals).
// Translation of the SQLite cases of asqueel-migration tests/test_removals.py (789660b).
import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel} from '../src/index.js';
import {migrateSQLite, planSQLite} from '../src/sqlite.js';
import {nativeSQLite as database} from './native-sqlite.js';

const full = defineModel(root => {
    const tables = root.db({name: 'demo'}).packages().package({name: 'alfa'}).tables();
    const region = tables.table({name: 'region', pkey: 'id'}).columns();
    region.column({name: 'id', dtype: 'I', notnull: true});
    region.column({name: 'name', dtype: 'A', size: ':40'});
    const customer = tables.table({name: 'customer', pkey: 'id'}).columns();
    customer.column({name: 'id', dtype: 'I', notnull: true});
    customer.column({name: 'region_id', dtype: 'I'})
        .relation({related_column: 'alfa.region.id', foreign_key: true, onUpdate_sql: 'no action'});
    customer.column({name: 'name', dtype: 'A', size: ':40', indexed: true});
    const note = tables.table({name: 'note', pkey: 'id'}).columns();
    note.column({name: 'id', dtype: 'I', notnull: true});
    note.column({name: 'customer_id', dtype: 'I'})
        .relation({related_column: 'alfa.customer.id', foreign_key: true, onUpdate_sql: 'no action'});
}).toMigration();

function model({tables = ['region', 'customer', 'note'], customerIndex = true, customerFk = true, regionName = true} = {}) {
    const structure = structuredClone(full);
    const schema = structure.root.schemas.main;
    for (const name of ['region', 'customer', 'note'])
        if (!tables.includes(name)) delete schema.tables[`alfa_${name}`];
    const customer = schema.tables.alfa_customer;
    if (customer && !customerIndex)
        for (const [id, index] of Object.entries(customer.indexes))
            if (Object.hasOwn(index.attributes.columns, 'name')) delete customer.indexes[id];
    if (customer && !customerFk) customer.relations = {};
    if (schema.tables.alfa_region && !regionName) delete schema.tables.alfa_region.columns.name;
    return structure;
}

async function populate(db) {
    await migrateSQLite(db, model());
    for (const sql of ["INSERT INTO alfa_region (id, name) VALUES (1, 'north')",
        "INSERT INTO alfa_customer (id, region_id, name) VALUES (10, 1, 'acme')",
        'INSERT INTO alfa_note (id, customer_id) VALUES (100, 10)']) await db.execute(sql);
}

const capabilities = plan => plan.skippedChanges.map(change => change.capability);

test('removals need allowRemovals', async () => {
    const db = database();
    try {
        await populate(db);
        // Without allowRemovals a removal gives no statement, no skipped change and no blocked item.
        for (const desired of [model({tables: ['region']}), model({customerIndex: false}),
            model({customerFk: false}), model({regionName: false})]) {
            const plan = await planSQLite(db, desired);
            assert.deepEqual([plan.statements, plan.skipped, plan.blocked], [[], [], []]);
        }
    } finally { await db.close(); }
});

test('a removed index is dropped', async () => {
    const db = database();
    try {
        await populate(db);
        const desired = model({customerIndex: false});
        const plan = await planSQLite(db, desired, {allowRemovals: true});
        assert.ok(plan.statements.some(sql => sql.startsWith('DROP INDEX')));
        await migrateSQLite(db, desired, {allowRemovals: true});
        assert.deepEqual((await planSQLite(db, desired, {allowRemovals: true})).statements, []);
    } finally { await db.close(); }
});

test('a removed column is dropped and a backup column is kept', async () => {
    const db = database();
    try {
        await populate(db);
        await db.execute(`ALTER TABLE alfa_region ADD COLUMN name_bck TEXT DEFAULT (NULL /* asqueel:conversion-backup */)`);
        const desired = model({regionName: false});
        const plan = await planSQLite(db, desired, {allowRemovals: true});
        assert.deepEqual(plan.statements, ['ALTER TABLE "main"."alfa_region"\nDROP COLUMN "name";']);
        await migrateSQLite(db, desired, {allowRemovals: true});
        assert.deepEqual((await db.query('PRAGMA table_info(alfa_region)')).map(c => c.name), ['id', 'name_bck']);
    } finally { await db.close(); }
});

test('a removed foreign key is skipped as drop_constraint', async () => {
    const db = database();
    try {
        await populate(db);
        const desired = model({customerFk: false});
        const plan = await planSQLite(db, desired, {allowRemovals: true});
        assert.deepEqual(capabilities(plan), ['drop_constraint']);
        assert.deepEqual(plan.blocked, []);
        await assert.rejects(migrateSQLite(db, desired, {allowRemovals: true}), /unsupported 'drop_constraint'/);
    } finally { await db.close(); }
});

test('removed tables drop in dependency order', async () => {
    const db = database();
    try {
        await populate(db);
        const desired = model({tables: ['region']});
        const sql = (await planSQLite(db, desired, {allowRemovals: true})).statements.join('\n');
        assert.ok(sql.indexOf('"alfa_note"') < sql.indexOf('"alfa_customer"'));
        await migrateSQLite(db, desired, {allowRemovals: true});
        assert.deepEqual((await planSQLite(db, desired, {allowRemovals: true})).statements, []);
        assert.equal((await db.query('SELECT count(*) AS n FROM alfa_region'))[0].n, 1);
    } finally { await db.close(); }
});

test('a removed table referenced by a kept table is skipped', async () => {
    const db = database();
    try {
        await populate(db);
        await db.execute('DELETE FROM alfa_note');
        await db.execute('DELETE FROM alfa_customer');
        const desired = model({tables: ['customer', 'note'], customerFk: false});
        const plan = await planSQLite(db, desired, {allowRemovals: true});
        assert.deepEqual(capabilities(plan), ['drop_constraint', 'drop_constraint']);
        assert.ok(!plan.statements.some(sql => sql.includes('DROP TABLE')));
    } finally { await db.close(); }
});
