import assert from 'node:assert/strict';
import test from 'node:test';
import {defineModel} from '@asqueel/asqueel-js';
import {openNodePostgres} from '@asqueel/asqueel-js/adapters/postgres';

const model = defineModel(root => {
    const pkg = root.db({name: 'metadata', implementation: 'postgres'})
        .packages().package({name: 'catalog', sqlschema: 'pg_catalog', sqlprefix: false});
    const namespace = pkg.table({name: 'schema', sqlname: 'pg_namespace', pkey: 'id'});
    namespace.column({name: 'id', sqlname: 'oid', dtype: 'I'});
    namespace.column({name: 'name', sqlname: 'nspname', dtype: 'T'});
    const relation = pkg.table({name: 'relation', sqlname: 'pg_class', pkey: 'id'});
    relation.column({name: 'id', sqlname: 'oid', dtype: 'I'});
    relation.column({name: 'name', sqlname: 'relname', dtype: 'T'});
    relation.column({name: 'schema_id', sqlname: 'relnamespace', dtype: 'I'})
        .relation({related_column: 'catalog.schema.id'});
});

test('PostgreSQL projects native selectors and binds each named value once', () => {
    const db = model.queries();
    const query = db.table('catalog.relation').query({
        columns: '$name,@schema_id.name AS schema',
        where: '$name ILIKE :term AND (@schema_id.name IN :names OR $name=:term) AND :show IS TRUE',
        sqlparams: {unused: 'ignored', names: ['pg_catalog', 'public'], term: 'Pg_%', show: true},
        order_by: '$name', offset: 1,
    });
    assert.deepEqual(query.columns, [
        {name: 'name', dtype: 'T', source: 'catalog.relation.name', name_long: null, name_short: null},
        {name: 'schema', dtype: 'T', source: 'catalog.schema.name', name_long: null, name_short: null},
    ]);
    const compiled = query.compiled;
    // IN :names is expanded by the driver after the optimizer has inspected the SQL.
    assert.equal(compiled.optimization, 'unparsed');
    assert.deepEqual(compiled.params, ['Pg_%', ['pg_catalog', 'public'], true]);
    assert.match(compiled.sql, /LEFT JOIN "pg_catalog"\."pg_namespace"/);
    assert.match(compiled.sql, /ILIKE \$1/);
    assert.match(compiled.sql, /= ANY\(\$2\)/);
    assert.match(compiled.sql, /=\$1\).*\$3 IS TRUE/);
    assert.doesNotMatch(compiled.sql, /LIMIT/);
    assert.match(compiled.sql, /OFFSET 1$/);
    assert.throws(() => model.queries({dialect: 'sqlite'}), /cannot execute/);
    assert.throws(() => db.compile({table: 'catalog.relation', operation: 'delete', pkey: 1}), /read-only/);
    const relations = db.table('catalog.relation').query({columns: '$name'});
    assert.equal(relations.compiled.optimization, 'unchanged');
    assert.match(relations.query({columns: '$name'}).compiled.sql, /FROM\s*\(SELECT/i);
    assert.match(relations.union(relations).compiled.sql, /\bUNION\b/);
});

test('PostgreSQL reads from real catalogs and recovers after an aborted transaction', {
    skip: !process.env.ASQUEEL_TEST_POSTGRES_DATABASE,
}, async () => {
    const adapter = await openNodePostgres({database: process.env.ASQUEEL_TEST_POSTGRES_DATABASE});
    try {
        const db = model.queries(adapter);
        assert.equal((await adapter.query('SHOW transaction_read_only'))[0].transaction_read_only, 'on');
        const table = db.table('catalog.relation');
        const query = {
            columns: '$name,@schema_id.name AS schema',
            where: '$name ILIKE :term AND @schema_id.name IN :names',
            sqlparams: {term: 'PG_CLASS', names: ['pg_catalog']},
        };
        assert.deepEqual(await table.query(query).fetch(), [{name: 'pg_class', schema: 'pg_catalog'}]);
        assert.equal(await table.query(query).count(), 1);
        const hit = table.query(query);
        assert.deepEqual(await hit.query({columns: '$name'}).fetch(), [{name: 'pg_class'}]);
        assert.deepEqual(await hit.union(hit).fetch(), [{name: 'pg_class', schema: 'pg_catalog'}]);
        assert.deepEqual(await table.query({...query, sqlparams: {term: '%', names: []}}).fetch(), []);
        assert.equal(await table.query({columns: '$id', where: '$id IN (:ids)', sqlparams: {ids: []}}).exists(), false);
        assert.equal(await table.query({columns: '$id', where: '$id NOT IN :ids', sqlparams: {ids: []}}).exists(), true);
        await assert.rejects(db.transaction(tx => tx.table('catalog.relation').query({
            columns: '$name', where: '1 / 0 = 1',
        }).fetch()), /division by zero/);
        assert.equal(await db.transaction(tx => tx.table('catalog.relation').query(query).exists()), true);
        await assert.rejects(table.insert({name: 'denied'}), /read-only/);
    } finally {
        await adapter.close();
    }
});

test('PostgreSQL optimizes a joined pivot before binding and keeps count on the native path', () => {
    const model = defineModel(root => {
        const pkg = root.db({name:'sales', implementation:'postgres'}).packages()
            .package({name:'pairs', sqlschema:'pairs', sqlprefix:false});
        const invoice = pkg.table({name:'invoice', pkey:'id'});
        invoice.column({name:'id', dtype:'I'});
        invoice.column({name:'customer_id', dtype:'I'});
        invoice.column({name:'date', dtype:'D'});
        invoice.formulaColumn({name:'year', sql_formula:'EXTRACT(YEAR FROM $date)', dtype:'I'});
        const line = pkg.table({name:'line', pkey:'id'});
        for (const name of ['id','product_id','tot_price']) line.column({name, dtype:'I'});
        line.column({name:'invoice_id',dtype:'I'}).relation({related_column:'pairs.invoice.id',relation_name:'lines'});
        line.aliasColumn({name:'buyer',relation_path:'@invoice_id.customer_id'});
        line.aliasColumn({name:'year',relation_path:'@invoice_id.year'});
        line.formulaColumn({name:'amount',sql_formula:'COALESCE($tot_price,0)',dtype:'N'});
        line.virtualRelation({name:'purchases',table:'pairs.line',condition:'$product_id=:var_product AND $buyer=:var_buyer',
            var_product:'$product_id',var_buyer:'$buyer'});
    });
    const db = model.queries();
    const pairs = db.table('pairs.line').query({
        columns: '$product_id, $buyer, @purchases.aggregate(sum($amount) AS sales, pivot=($year,[2024,2025]))',
        where: '$product_id IS NOT NULL AND $buyer IS NOT NULL AND $year IN (2024,2025)',
        distinct: true,
    });
    const query = pairs.query({columns:'$product_id, $buyer, $sales_2024, $sales_2025',
        where:'$sales_2025 > :minimum', sqlparams:{minimum:10}});
    const plan = query.compiled;
    // The installed 0.1.1 predates the shared filtered-measure rule.
    assert.equal(plan.optimization, process.env.ASQUEEL_EXPECT_PIVOT_RULE ?? 'pair_pivot');
    assert.equal(plan.sql.split('FROM "pairs"."line"').length, 2);
    assert.equal(plan.sql.match(/FILTER \(WHERE/g).length, 2);
    assert.match(plan.sql, /\$1/);
    assert.deepEqual(plan.params, [10]);
    const count = query.compile({}, true);
    assert.ok(count.optimization);
    assert.deepEqual(count.params, [10]);
});
