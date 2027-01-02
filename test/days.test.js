import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel} from '../src/index.js';

function calendar(dialect, spec, dtype='D', inverse='issued_invoices') {
    return defineModel(root => {
        const db=root.db({name:'shop',implementation:dialect});
        if (spec) db.options().days(spec);
        const t=db.packages().package({name:'sales',sqlprefix:false}).table({name:'invoice',pkey:'id'});
        t.column({name:'id',dtype:'I'});
        t.column({name:'issued',dtype,calendar:inverse});
        t.column({name:'due',dtype:'D',calendar:true});
        t.formulaColumn({name:'same',dtype:'D',sql_formula:'$issued',calendar:'calculated'});
    });
}
for (const d of ['sqlite','postgres','duckdb','mysql','mssql']) {
    test('civil dates in '+d,()=>{
        const model=calendar(d,{});
        const s=model.toMigration().root;
        assert.deepEqual(calendar(d,null).toMigration().root,s);
        assert.deepEqual(s.days,{start_year:1900,end_year:2200});
        const local=d==='sqlite';
        const days=local?s.schemas.main.tables._asql_days:s.schemas._asql_.tables.days;
        assert.equal(days.attributes.pkeys,'date');
        assert.equal(Object.keys(days.columns).length,9);
        const resolved = calendar(d,null).resolve();
        for (const name of ['semester','year_month','year_quarter','year_week',
            'is_weekend','is_month_end','is_leap_year']) {
            assert.equal(resolved.column('_asql_.days.' + name).dtype, name.startsWith('is_') ? 'B' : 'I');
            assert.ok(!(name in days.columns));
        }
        const table=s.schemas[local?'main':'public'].tables.invoice;
        assert.equal(Object.keys(table.constraints).length,2);
        assert.equal(Object.keys(table.indexes).length,2);
        assert.deepEqual(model.toMigration().root,s);
    });
}
test('invalid calendar declarations',()=>{
    for(const args of [[null,'DH'],[null,'D','bad name'],[{},'DH'],[{},'DHZ'],[{start_year:2022,end_year:2021}],[{},'D','sales_invoice_due']])
        assert.throws(()=>calendar('sqlite',...args).toMigration(),/calendar|days/i);
});
test('the calendar cannot replace an incompatible primary key',()=>{
    assert.throws(()=>defineModel(root=>{
        const db=root.db({name:'shop',implementation:'sqlite'});
        db.options().days({});
        db.packages().package({name:'_asql_',sqlprefix:false,sqlschema:'_asql_'})
            .table({name:'days',pkey:'id'}).column({name:'id',dtype:'I'});
    }).toMigration(),/incompatible primary key/);
});
for (const mode of ['off','explicit','named','virtual','packages']) {
    test('calendar activation ' + mode, () => {
        const model = defineModel(root => {
            const db = root.db({name:'shop',implementation:'sqlite'});
            if (mode === 'explicit') db.options().days({});
            for (const name of mode === 'packages' ? ['sales','returns'] : ['sales']) {
                const t = db.packages().package({name}).table({name:'item',pkey:'id'});
                t.column({name:'id',dtype:'I'});
                t.column({name:'plain',dtype:'D'});
                t.column({name:'ignored',dtype:'D',calendar:false});
                if (mode === 'packages') t.column({name:'issued',dtype:'D',calendar:true});
                if (mode === 'named') t.column({name:'sent',dtype:'D',calendar:'by_sent'});
                if (mode === 'virtual') t.formulaColumn({name:'calc',dtype:'D',sql_formula:'$plain',calendar:'by_calc'});
            }
        });
        const {root} = model.toMigration();
        assert.deepEqual(model.toMigration().root, root);
        assert.equal('days' in root, mode !== 'off');
        assert.equal('_asql_days' in root.schemas.main.tables, mode !== 'off');
    });
}
