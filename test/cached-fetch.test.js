import assert from 'node:assert/strict';
import test from 'node:test';
import {defineModel} from '@asqueel/asqueel-js';
import {fixture,columns,grouped} from './cache-fixture.js';
import {openNodePostgres} from '@asqueel/asqueel-js/adapters/postgres';

const model = fixture('pg_temp');

test('cache accepts only read operations and validated pages', () => {
    const cache = model.queries().table('app.invoice').cached('grid:invoices');
    assert.throws(() => cache.query({for_update:true}), /read-only/);
    assert.throws(() => cache.query().fetch({destinationName:'grid:copy'}), /read-only/);
    assert.throws(() => cache.query({start:0,offset:1}), /Conflicting/);
    assert.throws(() => cache.query({limit:-1}), /Invalid/);
});

const database = process.env.ASQUEEL_TEST_POSTGRES_DATABASE;
async function fixtureDatabase(t) {
    const adapter = await openNodePostgres({database},{readOnly:false});
    const db = model.queries();
    const owner = 'js'+process.pid;
    t.after(async () => {
        try { await db.cleanupCachedTables(owner,adapter); } finally { await adapter.close(); }
    });
    await adapter.execute(`CREATE SCHEMA IF NOT EXISTS _asql_;
        CREATE TABLE IF NOT EXISTS _asql_._asql_cached_fetch (
            id text PRIMARY KEY,owner text,name text,tablename text,sqlschema text,sqltable text,
            rowcount bigint,created timestamptz,"user" text,sort_sqltable text,sort_order_by text,
            search_seed text,projection text);
        CREATE TEMP TABLE customer(id bigint primary key,state text);
        CREATE TEMP TABLE invoice(id bigint primary key,cid bigint,amount bigint,label text);
        INSERT INTO customer VALUES (1,'VIC'),(2,'NSW');
        INSERT INTO invoice VALUES (1,1,10,'yes'),(2,1,20,'yes'),(3,2,15,'yes'),(4,NULL,17,'yes'),(5,1,900,'no')`);
    return {db,adapter,owner};
}

test('PostgreSQL cached relations, grouped pages and filtered detail', {skip:!database}, async t => {
    const {db,adapter,owner} = await fixtureDatabase(t);
    const invoice = db.table('app.invoice'), key = owner+':invoices';
    const save = () => invoice.query({columns,order_by:'$id'}).fetch({destinationName:key,cacheAdapter:adapter});
    assert.equal(await save(),5);
    const cached = invoice.cached(key,adapter);
    assert.equal(await cached.search('yes'),4);
    await cached.sort('amount DESC');
    const metadata = await cached.metadata;
    assert.equal(metadata[1].relation.key,'app.customer.id');
    assert.equal(metadata[3].ui.name_long,'Total');
    assert.equal(metadata[5].kind,'expression');
    assert.equal(metadata[6].kind,'technical');
    const q = invoice.cached(key,adapter).query(grouped);
    assert.equal(await q.count(),2);
    assert.deepEqual(await q.fetch(),[{state:null,n:'1',total:'17'}]);
    assert.deepEqual((await q.columns).map(c=>c.name),['state','n','total']);
    assert.equal(await cached.count(),4);
    assert.deepEqual(await cached.query({columns:'$amount',where:'$state IS NULL'}).fetch(),[{amount:'17'}]);
    assert.deepEqual(await cached.query({columns:'$amount',start:1,count:1}).fetch(),[{amount:'17'}]);
    await adapter.execute("UPDATE customer SET state='WA' WHERE id=1");
    assert.deepEqual(await cached.query({columns:'$state, @client.state AS live',where:'$id=1'}).fetch(),
        [{state:'VIC',live:'WA'}]);
    await assert.rejects(cached.query('@doubled.state').fetch());
    const pending = cached.query('$id');
    await cached.search(null);
    await assert.rejects(pending.count(),/changed/);
    await assert.rejects(q.fetch(),/changed/);
    assert.equal(await cached.count(),5);
    await assert.rejects(invoice.query('$id AS _rowidx').fetch({destinationName:key,cacheAdapter:adapter}),/Reserved/);
    assert.equal(await cached.count(),5);
    const before = cached.query('$id');
    const materialize = query => query.fetch({destinationName:key,cacheAdapter:adapter});
    await materialize(invoice.query('$cid AS ref, $amount').query('$ref AS buyer, $amount'));
    await assert.rejects(before.fetch(),/changed/);
    const derived = cached.query({columns:'$buyer,$amount',where:'$amount < 100'})
        .query({columns:'@buyer.state AS region,SUM($amount) AS total',group_by:'@buyer.state',
            order_by:'total DESC',limit:1});
    assert.equal(await derived.count(),3);
    assert.deepEqual(await derived.fetch(),[{region:'WA',total:'30'}]);
    await materialize(invoice.query({columns:'$cid AS client,SUM($amount) AS total',group_by:'$cid'}));
    assert.equal((await cached.metadata)[1].kind,'aggregate');
    await adapter.execute('UPDATE _asql_._asql_cached_fetch SET projection=NULL WHERE id=$1',[key]);
    assert.ok((await cached.metadata).every(f=>!f.relation));
    await assert.rejects(cached.query('@client.state').fetch(),/relation/i);
    assert.equal(await cached.count(),3);
});

test('composite owner needs every key in the projection', {skip:!database}, async t => {
    const {adapter,owner} = await fixtureDatabase(t);
    const offices = defineModel(root => {
        const pkg = root.db({implementation:'postgres',name:'keys'}).packages()
            .package({name:'app',sqlschema:'pg_temp',sqlprefix:false});
        const office = pkg.table({name:'office',pkey:'identity'});
        const sale = pkg.table({name:'sale',pkey:'id'});
        for (const name of ['org','num']) {
            office.column({name,dtype:'L'});
            sale.column({name,dtype:'L'});
        }
        sale.column({name:'id',dtype:'L'});
        office.composites().compositeColumn({name:'identity',columns:'org,num'});
        sale.composites().compositeColumn({name:'office',columns:'org,num'})
            .relation({related_column:'app.office.identity',relation_name:'sales'});
    }).queries().table('app.office');
    await adapter.execute(`CREATE TEMP TABLE office(org bigint,num bigint,PRIMARY KEY(org,num));
        CREATE TEMP TABLE sale(id bigint PRIMARY KEY,org bigint,num bigint);
        INSERT INTO office VALUES(1,7),(2,7);
        INSERT INTO sale VALUES(23,1,7)`);
    const dest = owner+':offices';
    const save = columns => offices.query(columns).fetch({destinationName:dest,cacheAdapter:adapter});
    await save('$org AS parent,$num AS number');
    const read = () => offices.cached(dest,adapter);
    assert.deepEqual(await read().query({columns:'$parent,@sales.count() AS n',order_by:'$parent'}).fetch(),
        [{parent:'1',n:'1'},{parent:'2',n:'0'}]);
    await save('$num AS number');
    await assert.rejects(read().query('@sales.count() AS n').fetch(),/primary key/i);
});

test('cached computed columns read frozen inputs with live callbacks', {skip:!database}, async t=>{
    const {adapter,owner}=await fixtureDatabase(t);
    const key=owner+':computed';
    let factor=2;
    const db=model.queries(adapter,{computed:{'app.invoice':{
        computedColumn_score(row,{field}){assert.equal(field,'score');return Number(row.amount)*factor;}
    }}});
    const invoice=db.table('app.invoice');
    await invoice.query({columns:'$id,$score AS points',order_by:'$id'}).fetch({destinationName:key,cacheAdapter:adapter});
    await adapter.execute('UPDATE invoice SET amount=99');
    const cache=invoice.cached(key,adapter);
    assert.deepEqual(await cache.query({columns:'$points',limit:1}).fetch(),[{points:20}]);
    factor=3;
    const rows=await invoice.cached(key,adapter).fetch({count:1});
    assert.equal(rows[0].points,30);
    assert.equal(Object.hasOwn(rows[0],'amount'),false);
    await assert.rejects(cache.sort('points'),/sort column/);
});
