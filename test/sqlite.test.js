import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {defineModel} from '../src/index.js';
import {browserSqlite, browserSqliteV2} from '../examples/browser-sqlite.js';
import {diffSQLite, readSQLite, migrateSQLite} from '../src/sqlite.js';
import {nativeSQLite as database} from './native-sqlite.js';
import modelInputs from './model-inputs.json' with {type:'json'};
import {evaluateModel} from './model-cases.js';

const oracle = JSON.parse(readFileSync(new URL('./fixtures/sqlite.json', import.meta.url)));
test('0.6.1 linked hierarchy creates both foreign keys and migrates idempotently', async () => {
    const desired = evaluateModel(modelInputs.find(c => c.name === '061/linked_sysfields_master')).migration;
    assert.ok(desired);
    const db = database();
    try {
        await migrateSQLite(db, desired);
        const tree = await db.query('PRAGMA foreign_key_list(app_item)');
        const master = await db.query('PRAGMA foreign_key_list(app_master)');
        assert.ok(tree.some(r => r.from === 'master_id' && r.table === 'app_master'));
        assert.ok(master.some(r => r.from === 'root_item_id' && r.table === 'app_item' && r.on_delete === 'SET NULL'));
        assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
    } finally { db.close(); }
});
test('SQLite models and live catalog equal independent Python migrations', async () => {
    const db = database();
    try {
        for (const [version, recipe] of [['v1', browserSqlite], ['v2', browserSqliteV2]]) {
            const desired = defineModel(recipe).toMigration();
            assert.deepEqual(desired, oracle[version].desired);
            const result = await migrateSQLite(db, desired);
            assert.deepEqual(result.current, oracle[version].actual);
            assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
            if (version === 'v1') {
                await db.execute('INSERT INTO crm_customer (id,name) VALUES (?,?)', ['demo-customer', 'Sample customer']);
                await db.execute('INSERT INTO sales_invoice (id,customer_id,amount) VALUES (?,?,?)', ['demo-invoice', 'demo-customer', 42.5]);
            }
        }
        assert.equal((await db.query('SELECT name FROM crm_customer'))[0].name, 'Sample customer');
        assert.equal((await db.query('SELECT amount FROM sales_invoice'))[0].amount, 42.5);
        await assert.rejects(db.execute("INSERT INTO sales_invoice (id,customer_id) VALUES ('bad','missing')"), /FOREIGN KEY/);
    } finally { db.close(); }
});
test('unsupported and destructive changes block the entire migration', async () => {
    const db = database();
    try {
        await migrateSQLite(db, oracle.v1.desired);
        const before = await readSQLite(db);
        const invalid = structuredClone(oracle.v2.desired);
        invalid.root.schemas.main.tables.sales_invoice.columns.amount.attributes.dtype = 'DH';
        delete invalid.root.schemas.main.tables.sales_invoice.columns.amount.attributes.size;
        await assert.rejects(migrateSQLite(db, invalid), /not supported/);
        assert.deepEqual(await readSQLite(db), before);
        assert.throws(() => diffSQLite({root: {schemas: {public: {tables: {}}}}}, before), /main schema only/);
    } finally { db.close(); }
});
test('execution failure rolls back previous DDL in the same migration', async () => {
    const db = database();
    try {
        await migrateSQLite(db, oracle.v1.desired);
        const before = await readSQLite(db);
        const failing = {...db, execute: async sql => {
            if (sql.includes('CREATE INDEX')) throw new Error('simulated index failure');
            await db.execute(sql);
        }};
        await assert.rejects(migrateSQLite(failing, oracle.v2.desired), /simulated/);
        assert.deepEqual(await readSQLite(db), before);
        await migrateSQLite(db, oracle.v2.desired);
    } finally { db.close(); }
});

test('composite keys, deferred FKs and partial descending indexes round-trip', async () => {
    const model = defineModel(root => {
        const tables = root.db({name: 'browser'}).packages().package({name: 'main', sqlschema: 'main', sqlprefix: false}).tables();
        const parent = tables.table({name: 'parent', pkey: 'key'});
        const pc = parent.columns();
        pc.column({name: 'part', dtype: 'I'});
        pc.column({name: 'code', dtype: 'T'});
        parent.composites().compositeColumn({name: 'key', columns: 'part,code'});
        const child = tables.table({name: 'child', pkey: 'id'});
        const cc = child.columns();
        cc.column({name: 'id', dtype: 'I'});
        cc.column({name: 'part', dtype: 'I'});
        cc.column({name: 'code', dtype: 'T'});
        cc.column({name: 'note', dtype: 'T', sql_default: "'NOT DEFERRABLE'"});
        child.composites().compositeColumn({name: 'parent_key', columns: 'part,code'})
            .relation({related_column: 'main.parent', foreign_key: true, deferred: true});
        child.indexes().index({name: 'note_partial', columns: {note: 'DESC'}, where: 'note IS NOT NULL'});
    });
    const db = database();
    try {
        const desired = model.toMigration();
        await migrateSQLite(db, desired);
        const actual = await readSQLite(db);
        const fk = Object.values(actual.root.schemas.main.tables.child.relations)[0].attributes;
        assert.equal(fk.deferrable, true);
        assert.equal(fk.initially_deferred, true);
        assert.deepEqual(fk.related_columns, ['part', 'code']);
        assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
        await db.execute('BEGIN');
        await db.execute("INSERT INTO child(id,part,code) VALUES(1,2,'abc')");
        await db.execute("INSERT INTO parent(part,code) VALUES(2,'abc')");
        await db.execute('COMMIT');
    } finally { db.close(); }
});

test('catalog features not represented by the PoC fail explicitly', async () => {
    const db = database();
    try {
        await db.execute('CREATE TABLE special (id integer, amount numeric CHECK(amount>0))');
        await assert.rejects(readSQLite(db), /unsupported/);
    } finally { db.close(); }
});

test('adding a required column supplies its literal default to existing rows', async () => {
    const db = database();
    try {
        const desired = structuredClone(oracle.v1.desired);
        await migrateSQLite(db, desired);
        await db.execute("INSERT INTO crm_customer (id,name) VALUES ('a','Ada')");
        const cols = desired.root.schemas.main.tables.crm_customer.columns;
        cols.status = {...cols.name, entity_name: 'status', column_name: 'status',
            attributes: {dtype: 'T', notnull: true}};
        for (const value of [undefined, 'NULL', 'CURRENT_TIMESTAMP', '(1+1)']) {
            if (value !== undefined) cols.status.attributes.sqldefault = value;
            await assert.rejects(migrateSQLite(db, desired), /non-NULL literal default/);
        }
        cols.status.attributes.sqldefault = "'l''amico'";
        await migrateSQLite(db, desired);
        assert.deepEqual(await db.query('SELECT name,status FROM crm_customer'), [{name:'Ada',status:"l'amico"}]);
        assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
    } finally { await db.close(); }
});

test('a populated column converts exactly or the whole migration is rejected', async () => {
    const db = database();
    const desired = structuredClone(oracle.v1.desired);
    try {
        await migrateSQLite(db, desired);
        await db.execute("INSERT INTO crm_customer(id,name) VALUES ('a','0042'), ('b','-3')");
        desired.root.schemas.main.tables.crm_customer.columns.name.attributes = {dtype:'I', notnull:true};
        await assert.rejects(migrateSQLite(db, desired), /lose values/);
        const values = () => db.query('SELECT name,typeof(name) AS storage FROM crm_customer ORDER BY id');
        assert.deepEqual(await values(), [{name:'0042', storage:'text'}, {name:'-3', storage:'text'}]);
        await db.execute("UPDATE crm_customer SET name='42' WHERE id='a'");
        await migrateSQLite(db, desired);
        assert.deepEqual(await values(), [{name:42, storage:'integer'}, {name:-3, storage:'integer'}]);
        assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
        assert.equal((await db.query('PRAGMA foreign_keys'))[0].foreign_keys, 1);
    } finally { await db.close(); }
});

test('backup keeps every original and supplies NULL only for unconvertible values', async () => {
    const db = database();
    try {
        const desired = structuredClone(oracle.v1.desired);
        const columns = desired.root.schemas.main.tables.crm_customer.columns;
        columns.label = {...columns.name, entity_name:'label', column_name:'label', attributes:{dtype:'T'}};
        await migrateSQLite(db, desired);
        await db.execute("INSERT INTO crm_customer(id,name,label) VALUES ('a','Ada','001'),('b','Bea','2')");
        columns.label.attributes.dtype = 'I';
        await migrateSQLite(db, desired, {backup:true});
        assert.deepEqual(await db.query('SELECT label,label_bck FROM crm_customer ORDER BY id'),
            [{label:null,label_bck:'001'}, {label:2,label_bck:'2'}]);
        assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
    } finally { await db.close(); }
});

test('force sets lost values to NULL without a backup column', async () => {
    const db = database();
    try {
        const desired = structuredClone(oracle.v1.desired);
        const columns = desired.root.schemas.main.tables.crm_customer.columns;
        columns.label = {...columns.name, entity_name:'label', column_name:'label', attributes:{dtype:'T'}};
        await migrateSQLite(db, desired);
        await db.execute("INSERT INTO crm_customer(id,name,label) VALUES ('a','Ada','0042'),('b','Bea','42'),('c','Cal',NULL)");
        columns.label.attributes.dtype = 'I';
        await assert.rejects(migrateSQLite(db, desired), /lose values/);
        await migrateSQLite(db, desired, {force:true});
        assert.deepEqual(await db.query('SELECT label, typeof(label) AS type FROM crm_customer ORDER BY id'),
            [{label:null, type:'null'}, {label:42, type:'integer'}, {label:null, type:'null'}]);
        assert.equal((await db.query("SELECT name FROM pragma_table_xinfo('crm_customer') WHERE name='label_bck'")).length, 0);
        assert.deepEqual((await migrateSQLite(db, desired)).executed, []);
    } finally { await db.close(); }
});
