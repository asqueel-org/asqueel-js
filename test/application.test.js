import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {defineModel} from '../src/index.js';
import {application} from '../examples/application.js';

const fixture = name => JSON.parse(readFileSync(new URL(`./fixtures/${name}.json`, import.meta.url)));
test('independently authored package/options example equals the Python output', () => {
    const builder = defineModel(application);
    assert.deepEqual(builder.toMigration(), fixture('application'));
});

test('expansion leaves the authored Bag unchanged and repeated renders independent', () => {
    const model = defineModel(application);
    const snapshot = () => {
        const read = bag => bag.getNodes().map(n => ({
            tag: n.nodeTag, attrs: n.getAttr(),
            children: n.value?.getNodes ? read(n.value) : [],
        }));
        return JSON.stringify(read(model.source));
    };
    const before = snapshot();
    const first = model.toMigration();
    first.root.schemas.business.tables.invoices.columns.id.attributes.size = '999';
    assert.deepEqual(model.toMigration(), fixture('application'));
    assert.equal(snapshot(), before);
});

function model(edit) {
    return defineModel(root => {
        const db = root.db({name: 'test'});
        const pkg = db.packages().package({name: 'app'});
        const tables = pkg.tables();
        const table = tables.table({name: 'item'});
        edit({db, pkg, tables, table});
    });
}

test('option-generated fields cannot overwrite incompatible user columns', () => {
    assert.throws(() => model(({table}) => {
        table.columns().column({name: 'id', dtype: 'L'});
        table.options().sysFields();
    }).toMigration(), /conflicts.*dtype/);
    assert.throws(() => model(({table}) => {
        table.columns().column({name: '__syscode', dtype: 'A', size: ':30'});
        table.options().sysFields({syscode: true});
    }).toMigration(), /conflicts.*size/);
    assert.throws(() => model(({table}) => {
        table.columns().column({name: '__syscode', dtype: 'A', size: ':20', unique: false});
        table.options().sysFields({syscode: true});
    }).toMigration(), /conflicts.*unique/);
});

test('missing dependencies are kept and schemas are outside the grammar', () => {
    assert.equal(model(({pkg}) => pkg.options().requires({packages: 'missing'})).resolve().package('app').options.get('requires').attributes.packages,'missing');
    assert.throws(() => model(({db}) => db.schemas()), TypeError);
});

test('enabled options retain Python preconditions and deferred features', () => {
    assert.throws(() => model(({table}) => table.options().relidx()).toMigration(), /relation is required/);
    assert.throws(() => model(({table}) => table.options().hierarchical()).toMigration(), /requires id/);
    assert.throws(() => model(({table}) => table.options().sysrecords({records: {a: {}}})).toMigration(), /deferred in Python/);
    assert.throws(() => model(({table}) => table.options().release({handlers: {'1': 'upgrade'}})).toMigration(), /deferred in Python/);
    assert.throws(() => model(({table}) => table.options().retention({field: 'date', days: -1})).toMigration(), /invalid value for attribute 'days'/);
    assert.throws(() => model(({pkg}) => pkg.options().sysFields()).toMigration(), /not available/);
    const cache = model(({db}) => db.options().cachedFetch()).toMigration().root.schemas._asql_.tables._asql_cached_fetch;
    assert.equal(cache.columns.projection.attributes.dtype, 'T');
    assert.equal(cache.attributes.pkeys, 'id');
    assert.equal(model(() => {}).toMigration().root.schemas._asql_, undefined);
    assert.throws(() => defineModel(root => root.db({name: 'test'}).packages({path: 'packages'})).toMigration(),
        /path is not implemented in JavaScript/);
});

test('remapped CHECK/partial expressions are not rewritten or silently accepted', () => {
    assert.throws(() => model(({table}) => {
        table.columns().column({name: 'code', dtype: 'T', sqlname: 'other'});
        table.constraints().constraint({name: 'check_code', constraint_type: 'CHECK', check_clause: '(code IS NOT NULL)'});
    }).toMigration(), /CHECK with remapped/);
    assert.throws(() => model(({table}) => {
        table.columns().column({name: 'code', dtype: 'T', sqlname: 'other'});
        table.indexes().index({name: 'idx', columns: 'code', where: 'code IS NOT NULL'});
    }).toMigration(), /partial index with remapped/);
});

test('the adapter gives the onUpdate_sql of a relation that omits it', () => {
    for (const [implementation, expected] of [['sqlite', 'CASCADE'], ['duckdb', undefined]]) {
        const built = defineModel(root => {
            const tables = root.db({name: 'test', implementation}).packages().package({name: 'app'}).tables();
            tables.table({name: 'a', pkey: 'id'}).columns().column({name: 'id', dtype: 'I'});
            const columns = tables.table({name: 'b', pkey: 'id'}).columns();
            columns.column({name: 'id', dtype: 'I'});
            columns.column({name: 'a_id', dtype: 'I'}).relation({related_column: 'app.a.id', foreign_key: true});
        });
        const schema = Object.values(built.toMigration().root.schemas)[0];
        assert.equal(Object.values(schema.tables.app_b.relations)[0].attributes.on_update, expected);
        const joiner = [...built.resolve().relations.values()].find(r => r.many_relation === 'app.b.a_id');
        assert.equal(joiner.onUpdate_sql ?? null, expected === undefined ? null : 'cascade');
    }
});
