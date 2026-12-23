import test from 'node:test';
import assert from 'node:assert/strict';
import {defineModel} from '../src/index.js';

function model(kind, type = 'T') {
    return defineModel(root => {
        const p = root.db({name:'d', implementation:'postgres'}).packages()
            .package({name:'app', sqlschema:'app', sqlprefix:false});
        const customer = p.table({name:'customer', pkey:'id'});
        customer.column({name:'id', dtype:kind === 'primary' ? type : 'T'});
        customer.column({name:'code', dtype:'T', unique:true});
        const invoice = p.table({name:'invoice', pkey:'id'});
        invoice.column({name:'id', dtype:'L'});
        const field = invoice.column({name:'cid', dtype:type, sqlname:'client_key'});
        invoice.column({name:'note', dtype:'T'});
        if (kind === 'weak') field.relation({related_column:'app.customer.code', foreign_key:false});
        if (kind === 'virtual') customer.virtualRelation({name:'items', table:'app.invoice',
            condition:"$cid=:var_owner AND $note='ok'", var_owner:'$code'});
        if (kind === 'select') customer.formulaColumn({name:'n', dtype:'L', select:{
            table:'app.invoice', columns:'COUNT(*)', where:'$cid=#THIS.code'}});
    });
}

for (const kind of ['primary', 'weak', 'virtual']) {
    test(`citext is forbidden for ${kind} keys`, () => {
        assert.throws(() => model(kind, 'CiTeXt').toMigration(), /citext is forbidden/);
    });
}
for (const kind of ['weak', 'virtual', 'select']) {
    test(`physical ${kind} key names without extra DDL`, () => {
        const {customer, invoice} = model(kind).toMigration().root.schemas.app.tables;
        assert.deepEqual(customer.attributes.relation_keys, ['code']);
        assert.deepEqual(invoice.attributes.relation_keys, ['client_key']);
        assert.deepEqual(invoice.relations, {});
    });
}

test('virtual join path resolves the physical key on the intermediate table', () => {
    const m = defineModel(root => {
        const p = root.db({name:'d', implementation:'postgres'}).packages()
            .package({name:'app', sqlschema:'app', sqlprefix:false});
        const owner = p.table({name:'customer', pkey:'id'});
        owner.column({name:'id', dtype:'T'});
        const invoice = p.table({name:'invoice', pkey:'id'});
        invoice.column({name:'id', dtype:'L'});
        invoice.column({name:'cid', dtype:'T', sqlname:'client_key'});
        const line = p.table({name:'line', pkey:'id'});
        line.column({name:'id', dtype:'L'});
        line.column({name:'invoice_id', dtype:'L'}).relation({related_column:'app.invoice.id'});
        owner.virtualRelation({name:'lines', table:'app.line', condition:'@invoice_id.cid=#THIS.id'});
    });
    const tables = m.toMigration().root.schemas.app.tables;
    assert.deepEqual(tables.invoice.attributes.relation_keys, ['client_key']);
});
