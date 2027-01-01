// Same model and expectations as Python tests/test_query_columns.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel} from '@asqueel/asqueel-js';
import {nativeSQLite} from './native-sqlite.js';

function metadata(root) {
    const pkg = root.db({name: 'metadata', implementation: 'sqlite'}).packages().package({name: 'app', sqlschema: 'main', sqlprefix: false});
    const state = pkg.table({name: 'state', pkey: 'id'});
    state.column({name: 'id', dtype: 'I'});
    state.column({name: 'name', dtype: 'T', name_long: 'State name', name_short: 'State'});
    const city = pkg.table({name: 'city', pkey: 'id'});
    city.column({name: 'id', dtype: 'I', name_long: 'Identifier'});
    city.column({name: 'state', dtype: 'I'}).relation({related_column: 'app.state.id'});
    city.aliasColumn({name: 'region', relation_path: '@state.name', name_long: 'Region'});
}

test('query.columns describes the ordered result before fetch', async () => {
    const adapter = nativeSQLite();
    try {
        const table = defineModel(metadata).queries(adapter).table('app.city');
        const columns = '$id, @state.name, @state.name AS StateName, $id AS "City ID", $id + 1 AS next_id';
        const query = table.query({columns, order_by: '$id'});
        const identifier = {name: 'id', dtype: 'I', source: 'app.city.id', name_long: 'Identifier', name_short: null};
        const related = {name: '_at_state_name', dtype: 'T', source: 'app.state.name', name_long: 'State name', name_short: 'State'};
        const expected = [identifier, related, {...related, name: 'StateName'}, {...identifier, name: 'City ID'},
            {name: 'next_id', dtype: 'L', source: null, name_long: null, name_short: null}];
        // No physical tables exist yet.
        assert.deepEqual(query.columns, expected);
        assert.deepEqual(table.query('$region AS area').columns, [{...related, name: 'area', name_long: 'Region'}]);
        query.columns[0].name = 'changed';
        assert.deepEqual(query.columns, expected);
        assert.deepEqual(query.query('$StateName AS label').columns, [{...related, name: 'label'}]);
        assert.deepEqual(table.query('$id').union(table.query('$state')).columns,
            [{name: 'id', dtype: 'I', source: null, name_long: null, name_short: null}]);
        await adapter.execute('CREATE TABLE state(id integer, name text)');
        await adapter.execute('CREATE TABLE city(id integer, state integer)');
        assert.deepEqual(await query.fetch(), []);
        await adapter.execute("INSERT INTO state VALUES (1, 'West')");
        await adapter.execute('INSERT INTO city VALUES (1, 1), (2, NULL)');
        const rows = await query.fetch();
        assert.deepEqual(rows.map(Object.keys), rows.map(() => expected.map(c => c.name)));
        assert.deepEqual(rows.map(Object.values), [[1, 'West', 'West', 1, 2], [2, null, null, 2, 3]]);
        assert.deepEqual(query.columns, expected);
    } finally { await adapter.close(); }
});

test('relation names distinguish each hop, explicit aliases and physical fields', async () => {
    const adapter = nativeSQLite();
    try {
        const model = defineModel(root => {
            const pkg = root.db({name: 'names', implementation: 'sqlite'}).packages()
                .package({name: 'invc', sqlschema: 'main', sqlprefix: false});
            const state = pkg.table({name: 'state', pkey: 'code'});
            state.column({name: 'code', dtype: 'T'});
            state.column({name: 'name', dtype: 'T'});
            state.column({name: 'parent', dtype: 'T'}).relation({related_column: 'invc.state.code'});
            const customer = pkg.table({name: 'customer', pkey: 'id'});
            customer.column({name: 'id', dtype: 'I'});
            customer.column({name: 'state', dtype: 'T'}).relation({related_column: 'invc.state.code'});
            customer.column({name: '_state_name', dtype: 'T'});
        });
        const table = model.queries(adapter).table('invc.customer');
        const query = table.query({columns: '$_state_name,@state.name,@state.name AS state_name,@state.@parent.name', order_by: '$id'});
        const names = ['_state_name', '_at_state_name', 'state_name', '_at_state_at_parent_name'];
        assert.deepEqual(query.columns.map(c => c.name), names);
        assert.match(query.compiled.sql, /"t1"\."name" AS "_at_state_name"/);
        assert.match(query.compiled.sql, /"t1"\."name" AS state_name/);
        await adapter.execute('CREATE TABLE state(code text, name text, parent text)');
        await adapter.execute('CREATE TABLE customer(id integer, state text, _state_name text)');
        await adapter.execute("INSERT INTO state VALUES ('AU','Australia',NULL), ('VIC','Victoria','AU')");
        await adapter.execute("INSERT INTO customer VALUES (1,'VIC','local'), (2,NULL,'unknown')");
        const rows = await query.fetch();
        assert.deepEqual(rows.map(Object.keys), [names, names]);
        assert.deepEqual(rows.map(Object.values), [['local', 'Victoria', 'Victoria', 'Australia'], ['unknown', null, null, null]]);
        assert.deepEqual((await query.query('$_at_state_name').fetch()).map(Object.values), [['Victoria'], [null]]);
    } finally { await adapter.close(); }
});

test('inspecting SQL and parameters cannot redirect a subsequent fetch', async () => {
    const adapter = nativeSQLite();
    try {
        await adapter.execute('CREATE TABLE city(id integer)');
        await adapter.execute('INSERT INTO city VALUES (1), (2)');
        const table = defineModel(metadata).queries(adapter).table('app.city');
        const q = table.query({columns: '$id', where: '$id=:v', sqlparams: {v: 1}});
        const visible = q.compiled;
        visible.params.v = 2;
        visible.sql = 'SELECT 3 AS id';
        assert.deepEqual((await q.fetch()).map(row => row.id), [1]);
    } finally {
        await adapter.close();
    }
});

test('Rust is mandatory for normal queries and cannot be replaced by a JS factory', () => {
    const model = defineModel(metadata);
    const db = model.queries();
    assert.throws(() => model.queries(null, {readCompiler: () => ({compile() {}})}), /cannot be replaced/);
    assert.throws(() => { db.readCompiler = null; }, TypeError);
    assert.throws(() => { db.readCompiler.compile = () => {}; }, TypeError);
    const q = db.table('app.city').query('$id');
    assert.equal(db.readCompiler.nativeCalls, 1);
    q.compile({}, true);
    q.cte('cities').query({columns: '$id'}).compile();
    assert.equal(db.readCompiler.nativeCalls, 3);
    assert.throws(() => db.table('app.city').query('$missing'), /missing/i);
    assert.equal(db.readCompiler.nativeCalls, 3);
});

test('SQLite inserts, updates and deletes must each use Rust', () => {
    const db = defineModel(metadata).queries();
    for (const [i, operation] of ['insert', 'update', 'delete'].entries()) {
        const {sql} = db.compile({table: 'app.city', operation, values: {id: 3}});
        assert.ok(sql.startsWith(operation.toUpperCase()));
        assert.equal(db.readCompiler.nativeCalls, i + 1);
    }
});

test('reject multiple statements and preserve quoted ILIKE and semicolons', () => {
    const db = defineModel(metadata).queries();
    const table = db.table('app.city');
    assert.throws(() => table.query({columns:'$id',where:'$id=1; SELECT 1'}), /^Error: query: statement separator in where$/);
    const q = table.query({columns:"'ILIKE; test' AS example", where:"'A' ILIKE 'a'"});
    assert.match(q.compiled.sql, /'ILIKE; test'/);
    assert.match(q.compiled.sql, /'A' LIKE 'a'/);
});

// Same model, rows and parameters as Python tests/test_symbolic_reuse.py.
function products(root) {
    const shop = root.db({name:'shop', implementation:'sqlite'}).packages()
        .package({name:'shop', sqlschema:'main', sqlprefix:false});
    const category = shop.table({name:'category', pkey:'id'});
    category.column({name:'id', dtype:'I'});
    category.column({name:'name', dtype:'T'});
    const product = shop.table({name:'product', pkey:'code'});
    product.column({name:'code', dtype:'T'});
    product.column({name:'name', dtype:'T'});
    product.column({name:'category_id', dtype:'I'}).relation({related_column:'shop.category.id'});
}

for (const reverse of [false, true]) for (const explicit of [false, true]) {
    test(`symbolic and literal bindings, reverse=${reverse}, explicit=${explicit}`, async () => {
        const adapter = nativeSQLite();
        try {
            const table = defineModel(products).queries(adapter).table('shop.product');
            await adapter.execute('CREATE TABLE category(id INTEGER PRIMARY KEY, name TEXT)');
            await adapter.execute("INSERT INTO category VALUES(1,'GREEN')");
            await adapter.execute('CREATE TABLE product(code TEXT PRIMARY KEY, name TEXT, category_id INTEGER)');
            const codes = ['TEA', 'GREEN', '$name', '@category_id.name', '$missing'];
            for (const code of codes) await table.insert({code, name:'TEA', category_id:1});
            const cases = [['\\$name', '$name'], ['$name', 'TEA'], ['GREEN', 'GREEN'],
                ['\\@category_id.name', '@category_id.name'], ['@category_id.name', 'GREEN'],
                ['$missing', '$missing'], ['$code', null]];
            for (const [other, expected] of reverse ? cases.reverse() : cases) {
                const args = explicit ? {sqlparams: {other}} : {other};
                const q = table.query({columns:'$code', where:'$code = :other', ...args});
                assert.equal(await q.count(), expected === null ? 5 : 1);
                assert.deepEqual((await q.fetch()).map(row => row.code).sort(),
                    expected === null ? [...codes].sort() : [expected]);
            }
        } finally { await adapter.close(); }
    });
}
