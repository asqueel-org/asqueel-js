import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel, DeferredCommitError, TransactionStateError} from '../src/index.js';
import {nativeSQLite} from './native-sqlite.js';

test('deferred operations respect the physical transaction boundary', async () => {
    const model = defineModel(root => root.db({name:'shop', implementation:'sqlite'}));
    const adapter = nativeSQLite();
    try {
        await adapter.execute('CREATE TABLE events (id INTEGER PRIMARY KEY)');
        const db = model.queries(adapter), order = [];
        const ids = async () => (await adapter.query('SELECT id FROM events ORDER BY id', {})).map(r => r.id);
        const add = id => adapter.execute('INSERT INTO events VALUES (' + id + ')');
        assert.throws(() => db.deferToCommit(add), TransactionStateError);
        await db.transaction(async tx => {
            const once = () => order.push('once');
            tx.deferToCommit(once, {_deferredBlock:'z', _deferredId:'1'});
            tx.deferToCommit(once, {_deferredBlock:'z', _deferredId:'1'});
            tx.deferToCommit(async () => {order.push('early'); await add(1);}, {_deferredBlock:'A'});
            tx.deferAfterCommit(() => db.transaction(async () => {order.push('after'); await add(2);}));
        });
        assert.deepEqual(order, ['early','once','after']);
        await assert.rejects(db.transaction(async tx => {
            tx.deferToCommit(add, 3);
            tx.deferredRaise(new Error('abort'));
            tx.deferAfterCommit(() => order.push('bad'));
        }), DeferredCommitError);
        await assert.rejects(db.transaction(async tx => {
            await add(4);
            tx.deferToCommit(() => {throw new Error('before');});
        }), /before/);
        await assert.rejects(db.transaction(async tx => {
            await add(5);
            tx.deferAfterCommit(() => {throw new Error('after');});
        }), /after/);
        assert.deepEqual(await ids(), [1,2,5]);
        assert.equal(order.length,3);
    } finally {await adapter.close();}
});

test('public key generation and table reservation use the same transaction', async () => {
    const model = defineModel(root => {
        const packageNode = root.db({name:'shop', implementation:'sqlite'}).packages().package({name:'sales', sqlprefix:false});
        packageNode.table({name:'customer', pkey:'id'}).column({name:'id', dtype:'I'});
    });
    const adapter = nativeSQLite();
    try {
        await adapter.execute('CREATE TABLE customer (id INTEGER PRIMARY KEY)');
        await adapter.execute('INSERT INTO customer VALUES (3)');
        const db = model.queries(adapter);
        await assert.rejects(db.table('sales.customer').lock(), /transaction/);
        await db.transaction(async tx => {
            const t = tx.table('sales.customer'), record = {};
            await assert.rejects(t.lock({mode:'invalid'}), TypeError);
            await t.lock();
            assert.equal(await t.pkeyValue(), 4);
            assert.equal(await t.newPkeyValue(), 4);
            assert.equal(await t.checkPkey(record), true);
            assert.equal(record.id, 4);
            assert.equal(await t.checkPkey(record), false);
        });
    } finally {await adapter.close();}
});
