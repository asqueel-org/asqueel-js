import assert from 'node:assert/strict';
import {openNodePostgres} from '@asqueel/asqueel-js/adapters/postgres';
import {fixture,columns,grouped} from '../test/cache-fixture.js';

const [database, ...keys] = process.argv.slice(2);
if (!/^opt_[0-9a-f]{12}$/.test(database)) throw new Error('Expected disposable parity database');
const adapter = await openNodePostgres({database},{readOnly:false});
try {
    const invoice = fixture(database).queries().table('app.invoice');
    if (!keys.length) {
        const key = 'js:invoices';
        await invoice.query({columns,order_by:'$id'}).fetch({destinationName:key,cacheAdapter:adapter});
        const cache = invoice.cached(key,adapter);
        assert.equal(await cache.search('yes'),4);
        await cache.sort('amount DESC');
    }
    for (const key of keys) {
        const cache = invoice.cached(key,adapter);
        assert.equal((await cache.metadata).find(f=>f.name==='client').relation.key,'app.customer.id');
        const q = cache.query(grouped);
        assert.equal(await q.count(),2);
        assert.deepEqual(await q.fetch(),[{state:null,n:'1',total:'17'}]);
        assert.deepEqual(await cache.query({columns:'$state,@client.state AS live',where:'$id=1'}).fetch(),
            [{state:'VIC',live:'WA'}]);
        console.log('JS read',key);
    }
} finally { await adapter.close(); }
