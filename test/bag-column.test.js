import test from 'node:test';
import assert from 'node:assert/strict';
import {Bag} from '@genrojs/bag';
import {defineModel} from '../src/index.js';
import {nativeSQLite} from './native-sqlite.js';
import {storedValue,handleBagColumns} from '../src/bag-column.js';

test('GenRoBag leaves preserve types and NULLs',()=>{
    const source=new Bag();
    source.setItem('line.units',42,{taxable:true});
    source.setItem('line.name','Caffè & tè');
    const xml=storedValue(source,'X');
    const rows=[{doc:xml,parts:xml},{doc:null,parts:null}];
    handleBagColumns(rows,[['doc',false],['parts',true]]);
    assert.equal(rows[0].doc.getItem('line.units'),42);
    assert.equal(rows[0].doc.getNode('line.units').getAttr('taxable'),true);
    assert.equal(rows[0].parts_line_units,42);
    assert.equal(rows[0].parts_line_name,'Caffè & tè');
    assert.equal(rows[1].parts_line_units,null);
    assert.equal(source.getItem('line.units'),42);
});

test('X, Z and P round trip as text and Bag conversion requires a macro',async()=>{
    const model=defineModel(root=>{
        const t=root.db({name:'shop',implementation:'sqlite'}).packages().package({name:'sales',sqlprefix:false})
            .table({name:'item',pkey:'id'});
        for (const [name,dtype] of Object.entries({id:'I',payload:'X',zdata:'Z',pdata:'P'})) t.column({name,dtype});
    });
    const adapter=nativeSQLite();
    try {
        await adapter.execute('CREATE TABLE item(id INTEGER PRIMARY KEY,payload TEXT,zdata TEXT,pdata TEXT)');
        const t=model.queries(adapter).table('sales.item'), bag=new Bag();
        bag.setItem('title','Città');
        await t.sql_insert([{id:1,payload:bag,zdata:'z',pdata:'p'}]);
        const [raw]=await t.query({columns:'$payload,$zdata,$pdata'}).fetch();
        assert.deepEqual([raw.payload,raw.zdata,raw.pdata],[storedValue(bag,'X'),'z','p']);
        const [row]=await t.query({columns:'#BAG($payload) AS doc,#BAGCOLS($payload)'}).fetch();
        assert.equal(row.doc.getItem('title'),'Città');
        assert.equal(row.payload_title,'Città');
    } finally {await adapter.close();}
});
