import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel, SqlBuilder} from '../src/index.js';
import {nativeSQLite} from './native-sqlite.js';
import {migrateSQLite} from '../src/sqlite.js';

function employees(configure) {
    return defineModel(root => {
        const pkg = root.db({name:'shop', implementation:'sqlite'}).packages().package({name:'hr', sqlprefix:false});
        const t = pkg.table({name:'employee', pkey:'id'});
        t.column({name:'id', dtype:'I'});
        t.column({name:'name', dtype:'T'});
        t.column({name:'manager_id', dtype:'I'}).relation({related_column:'hr.employee.id', relation_name:'reports'});
        configure?.(t);
    });
}

test('recursive paths survive TYTX and reject invalid paths', () => {
    const model = employees(t => t.recursiveRelation({name:'ancestors', relation:'@manager_id'}));
    assert.deepEqual(SqlBuilder.fromTytx(model.toTytx()).toSource(), model.toSource());
    model.validateModel();
    for (const path of [{relation:'manager_id'}, {relation:'@reports', through:'bad'}])
        assert.throws(() => employees(t => t.recursiveRelation({name:'ancestors', ...path})), /relation path/);
});

test('removed options cannot be used in a model', () => {
    employees(t => {
        for (const key of ['reset','df','fullUpd','release','retention','sysrecords','archive','enabled_when','broadcast'])
            assert.throws(() => t.options()[key]({}), TypeError);
    });
});

test('insertOrUpdate chooses the ordinary write cycle and respects rollback', async () => {
    const model = employees(), adapter = nativeSQLite();
    try {
        await migrateSQLite(adapter, model.toMigration());
        const db = model.queries(adapter), t = db.table('hr.employee');
        await t.insertOrUpdate({id:0, name:'Ada'});
        await t.insertOrUpdate({id:1, name:'Ben', manager_id:0});
        await t.insertOrUpdate({id:1, name:'Bea'});
        await assert.rejects(db.transaction(async tx => {
            await tx.table('hr.employee').insertOrUpdate({id:0, name:'Changed'});
            throw new Error('cancel');
        }), /cancel/);
        const rows = await t.query({columns:'$id,$name,$manager_id', order_by:'$id'}).fetch();
        assert.deepEqual(rows.map(r => [r.id, r.name, r.manager_id]), [[0,'Ada',null],[1,'Bea',0]]);
    } finally { await adapter.close(); }
});

test('direct SQL writes and query writes preserve keys and transaction boundaries', async () => {
    const model = employees(), adapter = nativeSQLite();
    try {
        await migrateSQLite(adapter, model.toMigration());
        const db = model.queries(adapter), t = db.table('hr.employee');
        await t.sql_insert([{id:1,name:'Ada'}, {id:2,name:'Ben'}, {id:3,name:'Cid'}]);
        await t.sql_update({id:3,name:'C'});
        const q = t.query({where:'$id < :upper', sqlparams:{upper:3}, order_by:'$id DESC'});
        assert.deepEqual(await q.fetchPkeys(), [2,1]);
        assert.deepEqual(await q.update({name:'Edited'}), [2,1]);
        await assert.rejects(q.update(row => {
            if (row.id === 1) throw new Error('stop');
            row.name = 'Cancelled';
        }), /stop/);
        assert.deepEqual((await q.delete()).map(r => r.name), ['Edited','Edited']);
        assert.equal((await t.query().fetchRecord()).name,'C');
        await t.sql_delete({id:3});
        await t.sql_delete({id:3});
        assert.deepEqual(await t.query().fetchPkeys(), []);
    } finally { await adapter.close(); }
});

test('result formats preserve primary keys, ordering and repeated group keys', async () => {
    const model = employees(), adapter = nativeSQLite();
    try {
        await migrateSQLite(adapter, model.toMigration());
        const t = model.queries(adapter).table('hr.employee');
        await t.sql_insert([{id:1,name:'A'}, {id:2,name:'B'}, {id:3,name:'B'}]);
        const q = t.query({columns:'$id,$name',order_by:'$id DESC'});
        assert.deepEqual(JSON.parse(await q.fetchAsJson()).map(r=>r.id), [3,2,1]);
        assert.equal((await q.fetchAsDict()).get(1).name,'A');
        assert.equal((await q.fetchAsDict('name',{pkeyOnly:true})).get('B'),2);
        assert.equal((await q.fetchAsBag()).getNode('1').getAttr('name'),'A');
        assert.deepEqual((await q.fetchGrouped('name')).get('B').map(r=>r.id),[3,2]);
        assert.equal((await q.fetchGrouped('name',{asBag:true})).getNode('B').value.length,2);
        await assert.rejects(t.query({columns:'$name'}).fetchPkeys(), /primary key/);
    } finally { await adapter.close(); }
});

test('single statement selection writes respect order, limit and parameters', async () => {
    const model = employees(), adapter = nativeSQLite();
    try {
        await migrateSQLite(adapter, model.toMigration());
        const t = model.queries(adapter).table('hr.employee');
        await t.sql_insert([{id:1,name:'A'}, {id:2,name:'B'}, {id:3,name:'C'}]);
        const cursorQuery=t.query({columns:'$id',order_by:'$id',where:'$id>:floor',sqlparams:{floor:0}});
        const [cursor,chunks]=await cursorQuery.serverfetch(2);
        const pages=[];
        for await(const chunk of chunks) pages.push(chunk.map(r=>r.id));
        assert.deepEqual(pages,[[1,2],[3],[]]);
        assert.equal(cursor.closed,true);
        await assert.rejects(cursor.fetchone(),/closed/);
        await assert.rejects(cursorQuery.serverfetch(0),/positive/);
        const q = t.query({where:'$id > :floor',sqlparams:{floor:1},order_by:'$id',limit:1});
        assert.equal(await q.sql_update({name:'Z'}),1);
        assert.equal((await q.fetchRecord()).name,'Z');
        assert.equal(await q.sql_delete(),1);
        assert.deepEqual(await t.query({order_by:'$id'}).fetchPkeys(),[1,3]);
    } finally { await adapter.close(); }
});

test('grouping options reach the compiler and never select physical writes', async () => {
    const db = employees().queries();
    const t = db.table('hr.employee');
    const base = t.query({columns:'$manager_id,$name'});
    for (const [name,value] of Object.entries({
        rollup:'$manager_id,$name', cube:'$manager_id,$name', grouping_sets:['$manager_id','$name','']
    })) {
        const derived = base.query({columns:'$manager_id,$name,COUNT(*) AS n'});
        const grouped = derived[name](value);
        assert.equal(grouped.source, base);
        assert.equal(derived.options[name], undefined);
        assert.deepEqual(grouped.request()[name], value);
        assert.throws(() => grouped[name](value), /only one/);
        assert.throws(() => t.query({group_by:'$name',[name]:value}), /only one/);
        assert.throws(() => t.query({for_update:true,[name]:value}), /for_update/);
        await assert.rejects(grouped.delete(), /read-only/);
    }
});

test('PostgreSQL selection writes use one DML and roll back with their caller',
    {skip: !process.env.ASQUEEL_TEST_POSTGRES_DATABASE}, async () => {
    const {openNodePostgres} = await import('../src/adapters/node-postgres.js');
    const adapter = await openNodePostgres({database:process.env.ASQUEEL_TEST_POSTGRES_DATABASE},{readOnly:false});
    try {
        await adapter.execute('CREATE TEMP TABLE employee(id INTEGER PRIMARY KEY, name TEXT)');
        const model = defineModel(root => {
            const pkg = root.db({name:'shop',implementation:'postgres'}).packages()
                .package({name:'hr',sqlschema:'pg_temp',sqlprefix:false});
            const t = pkg.table({name:'employee',pkey:'id'});
            t.column({name:'id',dtype:'I'});
            t.column({name:'name',dtype:'T'});
        });
        const calls = [], original = adapter.query.bind(adapter);
        adapter.query = (sql, params) => {calls.push(sql);return original(sql,params);};
        const db = model.queries(adapter), t = db.table('hr.employee');
        await t.sql_insert([{id:1,name:'A'},{id:2,name:'B'},{id:3,name:'C'}]);
        const cursorQuery=t.query({columns:'$id',order_by:'$id',where:'$id>:floor',sqlparams:{floor:0}});
        const [cursor,chunks]=await cursorQuery.serverfetch(2);
        const pages=[];
        for await(const chunk of chunks) pages.push(chunk.map(r=>r.id));
        assert.deepEqual(pages,[[1,2],[3],[]]);
        assert.equal(cursor.closed,true);
        await assert.rejects(cursor.fetchone(),/closed/);
        await assert.rejects(cursorQuery.serverfetch(0),/positive/);
        await t.insertOrUpdate({id:3,name:'C2'});
        await assert.rejects(db.transaction(async tx => {
            const q = tx.table('hr.employee').query({where:'$id > :floor',sqlparams:{floor:1},order_by:'$id',limit:1});
            calls.length = 0;
            assert.equal(await q.sql_update({name:'Z'}),1);
            assert.equal(await q.sql_delete(),1);
            assert.equal(calls.length,2);
            assert.match(calls[0],/^UPDATE /);
            assert.match(calls[1],/^DELETE /);
            throw new Error('test rollback');
        }),/test rollback/);
        const rows = await t.query({columns:'$id,$name',order_by:'$id'}).fetch();
        assert.deepEqual(rows.map(row=>row.name),['A','B','C2']);
        await t.delete(rows[0]);
        await assert.rejects(t.delete(rows[0]),/DELETE removed 0/);
        const removed=await t.query({where:'$id>1',order_by:'$id'}).delete();
        assert.deepEqual(removed.map(row=>row.id),[2,3]);
        assert.equal(await t.query().count(),0);
        assert.equal(calls.some(sql=>sql.includes('changes()')),false);
    } finally {await adapter.close();}
});

test('record authorizes before reading and defers both directions',async()=>{
    const model=employees(),adapter=nativeSQLite();
    try{
        await migrateSQLite(adapter,model.toMigration());
        const t=model.queries(adapter).table('hr.employee'),seen=[];
        await t.sql_insert([{id:1,name:'A'},{id:2,name:'B',manager_id:1}]);
        const pending=t.record(2,{authorize:(_,via)=>{seen.push(via);return true;}});
        assert.deepEqual(seen,[]);
        const child=await pending.output('bag');
        assert.deepEqual(seen,[null]);
        assert.equal(child.getNode('@manager_id').getAttr('_target_fld'),'hr.employee.id');
        const parent=await child.getItem('@manager_id');
        assert.equal(parent.getItem('name'),'A');
        const reports=await parent.getItem('@reports');
        assert.equal(reports.getNode('2').getAttr('name'),'B');
        assert.deepEqual(seen,[null,'@manager_id','@reports']);
        await assert.rejects(t.record(1,{storename:'other'}).output('bag'),/stores/);
        await assert.rejects(t.record(1,{authorize:()=>false}).output('bag'),/denied/);
    }finally{await adapter.close();}
});

test('fetch parameters, factories and exports are local to the call',async()=>{
    const model=employees(),adapter=nativeSQLite();
    try {
        await migrateSQLite(adapter,model.toMigration());
        const t=model.queries(adapter).table('hr.employee');
        await t.sql_insert([{id:1,name:'A, B'},{id:2,name:'Á'}]);
        const q=t.query({columns:'$id,$name',where:'$id > :floor',sqlparams:{floor:1},order_by:'$id'});
        assert.deepEqual(await q.fetch({floor:0,row_factory:Array}),[[1,'A, B'],[2,'Á']]);
        let text='';
        const destination={write:s=>{text+=s;}};
        assert.equal(await q.fetch({sqlparams:{floor:0},destination,format:'csv'}),2);
        assert.equal(text,'id,name\r\n1,"A, B"\r\n2,Á\r\n');
        text='';
        assert.equal(await q.fetch({destination,format:'json'}),1);
        assert.deepEqual(JSON.parse(text),[{id:2,name:'Á'}]);
        assert.deepEqual(await q.fetch(),[{id:2,name:'Á'}]);
    } finally {await adapter.close();}
});

test('SQL updates on a table with sysFields leave application hooks alone',async()=>{
    const model=defineModel(root=>{
        const t=root.db({name:'shop',implementation:'sqlite'}).packages()
            .package({name:'hr',sqlschema:'main',sqlprefix:false}).table({name:'note'});
        t.options().sysFields();
        t.column({name:'title',dtype:'T'});
    }),adapter=nativeSQLite();
    try{
        await migrateSQLite(adapter,model.toMigration());
        const t=model.queries(adapter).table('hr.note');
        const record={title:'initial'};
        await t.insert(record);
        const first=await t.query().fetchRecord();
        await t.sql_update({id:first.id,title:'edited'});
        assert.deepEqual(await t.query().fetchRecord(),{...first,title:'edited'});
        assert.equal(await t.query({where:'$id=:k',sqlparams:{k:first.id}}).sql_update({title:'final'}),1);
        assert.deepEqual(await t.query().fetchRecord(),{...first,title:'final'});
    }finally{await adapter.close();}
});

test('record filters are local and snapshotted for lazy reads',async()=>{
    const model=employees(),adapter=nativeSQLite();
    try {
        await migrateSQLite(adapter,model.toMigration());
        const t=model.queries(adapter).table('hr.employee');
        await t.sql_insert([{id:1,name:'A'},{id:2,name:'B',manager_id:1},{id:3,name:'C',manager_id:1}]);
        const pending=t.record(1,{joinConditions:{'@reports':{condition:'$tbl.id>:floor',params:{floor:2}}}});
        const reports=await (await pending.output('bag')).getItem('@reports');
        assert.equal(reports.getNode('2'),null);
        assert.equal(reports.getNode('3').getAttr('name'),'C');
        const q=t.record(1);
        q.setJoinCondition('hr.employee.manager_id','hr.employee.id','$tbl.id=:wanted',{one_one:true,wanted:2});
        const snapshot=await q.output('bag');
        q.setJoinCondition('hr.employee.manager_id','hr.employee.id','$tbl.id=:wanted',{one_one:true,wanted:3});
        assert.equal((await snapshot.getItem('@reports')).getItem('name'),'B');
        assert.equal((await (await q.output('bag')).getItem('@reports')).getItem('name'),'C');
    } finally {await adapter.close();}
});

test('all read terminals respect replacement bindings for one call only',async()=>{
    const model=employees(),adapter=nativeSQLite();
    try {
        await migrateSQLite(adapter,model.toMigration());
        const t=model.queries(adapter).table('hr.employee');
        await t.sql_insert([{id:1,name:'A'},{id:2,name:'B'}]);
        const q=t.query({columns:'$id,$name',where:'$id>:floor',floor:0,order_by:'$id'});
        const options={sqlparams:{floor:1}};
        assert.deepEqual(await q.fetchPkeys(options),[2]);
        assert.equal(await q.count(options),1);
        assert.equal(await q.exists({floor:2}),false);
        assert.equal((await q.fetchRecord(options)).id,2);
        assert.deepEqual([...await q.fetchAsDict(null,options)].map(([key])=>key),[2]);
        assert.equal((await q.fetchAsBag(null,options)).getNode('2').getAttr('name'),'B');
        assert.deepEqual([...await q.fetchGrouped('name',options)].map(([key])=>key),['B']);
        assert.deepEqual(JSON.parse(await q.fetchAsJson(options)),[{id:2,name:'B'}]);
        assert.deepEqual(await q.fetchPkeys(),[1,2]);
    }finally{await adapter.close();}
});
for (const dtype of ['X','Z','P']) test('unselected '+dtype+' does not block ordinary columns',()=>{
    const model=employees(t=>t.column({name:'payload',dtype}));
    assert.deepEqual(model.queries().table('hr.employee').query({columns:'$id'}).columns.map(c=>c.name),['id']);
});

test('computedColumn resolves hidden inputs before the public hook',async()=>{
    const model=employees(t=>{
        t.computedColumn({name:'twice',depends_on:'$id',dtype:'I'});
        t.computedColumn({name:'score',depends_on:'$twice',method:'plus',dtype:'I'});
        assert.equal(t.pyColumn,undefined);
    });
    const adapter=nativeSQLite();
    try {
        await migrateSQLite(adapter,model.toMigration());
        const db=model.queries(adapter,{computed:{'hr.employee':{
            computedColumn_twice(row,{field}){assert.equal(field,'twice');return row.id*2;},
            plus(row,{field}){assert.equal(field,'score');return row.twice+1;}
        }},hooks:{'hr.employee':{onFetch(rows){
            for(const row of rows)assert.deepEqual(Object.keys(row),['x','y']);
        }}}});
        const t=db.table('hr.employee');
        await t.sql_insert([{id:7,name:'A'}]);
        const q=t.query({columns:'$id AS x,$score AS y'});
        assert.deepEqual(q.columns.map(c=>c.name),['x','y']);
        assert.deepEqual(await q.fetch(),[{x:7,y:15}]);
        assert.equal((await q.fetchRecord()).y,15);
        let text='';
        const destination={write:s=>{text+=s;}};
        assert.equal(await q.fetch({destination,format:'csv'}),1);
        assert.equal(text,'x,y\r\n7,15\r\n');
        text='';
        assert.equal(await q.fetch({destination,format:'json'}),1);
        assert.deepEqual(JSON.parse(text),[{x:7,y:15}]);
        for await(const part of q.iterfetch(1))if(part.length)assert.equal(part[0].y,15);
        assert.throws(()=>t.query({columns:'$score',distinct:true}),/dependency/i);
    }finally{await adapter.close();}
});
