import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel} from '../src/index.js';
import {nativeSQLite} from './native-sqlite.js';
import {migrateSQLite} from '../src/sqlite.js';

test('relative indexes follow the extension transaction', async () => {
    const model = defineModel(root => {
        const pkg = root.db({name:'shop', implementation:'sqlite'}).packages().package({name:'sales', sqlprefix:false});
        const table = name => {
            const t = pkg.table({name, pkey:'id'});
            t.column({name:'id', dtype:'I'});
            return t;
        };
        table('parent');
        table('parent_xtd').column({name:'main_id', dtype:'I'});
        const line = table('line');
        line.column({name:'parent_id', dtype:'I'}).relation({related_column:'sales.parent.id'});
        line.options().relidx({relation:'@parent_id', field:'sequence_no'});
    });
    const adapter = nativeSQLite();
    try {
        await migrateSQLite(adapter, model.toMigration());
        const db = model.queries(adapter);
        for (const id of [1,2]) await db.table('sales.parent').insert({id});
        const q = db.table('sales.parent').query({columns:'$id',where:'$id>:floor',floor:0,order_by:'$id'});
        for (const method of ['fetch','fetchPkeys','count','exists']) {
            await assert.rejects(async () => q[method]({sqlparams:{floor:1},floor:0}), /Duplicate parameter/);
        }
        assert.deepEqual(await q.fetchPkeys(),[1,2]);
        assert.throws(() => q.describe('it'), /available in/);
        const add = async (tx,id,parent_id,n) => {
            const saved = await tx.table('sales.line').insert({id,parent_id});
            assert.equal(saved.sequence_no,n);
        };
        await add(db,1,1,1);
        await add(db,2,2,1);
        await assert.rejects(db.transaction(async tx => {
            await add(tx,3,1,2);
            throw new Error('cancel');
        }), /cancel/);
        await add(db,4,1,2);
    } finally { await adapter.close(); }
});
