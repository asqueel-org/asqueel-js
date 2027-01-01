import test from 'node:test';
import assert from 'node:assert/strict';
import {substituteParameters} from '../src/parameter-tokens.js';
import {defineModel} from '../src/index.js';
import {prepareParameters} from '../src/sql-parameters.js';
import {nativeSQLite} from './native-sqlite.js';

for (const protectedText of ["'doc:xyz'", "'it''s :xyz'", '"doc:xyz"', '`doc:xyz`', '[:xyz]', '-- :xyz\r', '/* :xyz */']) {
    test(`named bindings preserve ${protectedText}`, () => {
        const sql = `${protectedText} || :xyz || :xyz`;
        assert.equal(substituteParameters(sql, m => ':f1_' + m.groups.parameter), `${protectedText} || :f1_xyz || :f1_xyz`);
    });
}
test('SQLite executes literals, scoped bindings, comments and adjacent parameters', async () => {
    const model = defineModel(root => {
        const pkg = root.db({name:'quotes',implementation:'sqlite'}).packages()
            .package({name:'app',sqlprefix:false,sqlschema:'main'});
        const table = pkg.table({name:'item',pkey:'id'});
        table.column({name:'id',dtype:'L'});
        table.formulaColumn({name:'label',dtype:'T',sql_formula:"'doc:xyz' || :xyz",var_xyz:'bound'});
    });
    const db = nativeSQLite();
    try {
        await db.execute('CREATE TABLE item(id INTEGER PRIMARY KEY); INSERT INTO item VALUES(1);');
        const q = model.queries(db).table('app.item').query({
            columns:"$label, :a+:b AS n, ':env_secret' AS literal",
            sqlparams:{a:1,b:2},environment:{secret:'hidden'}
        });
        assert.deepEqual(q.compiled.params,{__asq_f1_xyz:'bound',a:1,b:2});
        const {sql, params} = q.compiled;
        assert.deepEqual(prepareParameters(sql + ' /* :missing */', params), {sql: sql + ' /* :missing */', params});
        assert.deepEqual(await q.fetch(), [{label:'doc:xyzbound',n:3,literal:':env_secret'}]);
    } finally { await db.close(); }
});
test('collection expansion and escaped colons preserve literal text', () => {
    const compiled = prepareParameters("SELECT 'IN :ids', 1 IN :ids, 'doc\\:xyz' -- IN :ids", {ids:[1,2]});
    assert.equal(compiled.sql, "SELECT 'IN :ids', 1 IN (:__asq_l1_0,:__asq_l1_1), 'doc:xyz' -- IN :ids");
    assert.deepEqual(compiled.params, {__asq_l1_0:1, __asq_l1_1:2});
});

test('collection expansion avoids reserved and legacy name collisions and handles empty lists', () => {
    const plan = prepareParameters('id IN :ids AND id <> :ids0 AND id <> :__asq_l1_0 OR id IN :empty',
        {ids: [1], ids0: 2, __asq_l1_0: 3, empty: []});
    assert.equal(plan.sql, 'id IN (:__asq_l2_0) AND id <> :ids0 AND id <> :__asq_l1_0 OR id IN (SELECT NULL WHERE 1=0)');
    assert.deepEqual(plan.params, {ids0: 2, __asq_l1_0: 3, __asq_l2_0: 1});
});
