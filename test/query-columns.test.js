// Same model and expectations as Python tests/test_query_columns.py.
import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel} from '../src/index.js';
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
        const related = {name: '_state_name', dtype: 'T', source: 'app.state.name', name_long: 'State name', name_short: 'State'};
        const expected = [identifier, related, {...related, name: 'StateName'}, {...identifier, name: 'City ID'},
            {name: 'next_id', dtype: null, source: null, name_long: null, name_short: null}];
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
