import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bunSqliteSession, databaseFor, nodeSqliteSession, SqlValidationError, StaleMigrationPlan}
    from '@asqueel/asqueel-js/migration';

// The Rust engine is an optional peer dependency: the tests that run it need it installed.
const installed = await import('asqueel-migration-engine').then(() => true, () => false);
const needsEngine = {skip: installed ? false : 'asqueel-migration-engine is not installed'};

const structure = {root: {entity: 'db', entity_name: 'example', extensions: {}, event_triggers: {}, schemas: {main: {
    entity: 'schema', entity_name: 'main', schema_name: 'main', tables: {items: {
        entity: 'table', entity_name: 'items', schema_name: 'main', table_name: 'items',
        attributes: {pkeys: 'id'}, constraints: {}, indexes: {}, relations: {}, columns: {
            id: {entity: 'column', entity_name: 'id', schema_name: 'main', table_name: 'items', column_name: 'id',
                attributes: {dtype: 'L', notnull: '_auto_'}},
            label: {entity: 'column', entity_name: 'label', schema_name: 'main', table_name: 'items',
                column_name: 'label', attributes: {dtype: 'T'}}}}}}}}};

async function sqliteSession(path) {
    if (process.versions.bun) {
        const {Database} = await import('bun:sqlite');
        const database = new Database(path);
        return {session: bunSqliteSession(database), raw: query => database.prepare(query).all(),
            exec: sql => database.run(sql), close: () => database.close()};
    }
    const {DatabaseSync} = await import('node:sqlite');
    const database = new DatabaseSync(path);
    return {session: nodeSqliteSession(database), raw: query => database.prepare(query).all(),
        exec: sql => database.exec(sql), close: () => database.close()};
}

test('the engine must be named', async () => {
    await assert.rejects(databaseFor('sqlite', {dbname: 'x.db'}), {message: "Unknown migration engine null: use 'rust'"});
    await assert.rejects(databaseFor('sqlite', {dbname: 'x.db'}, {engine: 'python'}),
        {message: `Unknown migration engine "python": use 'rust'`});
});

test('a missing or incompatible engine gives a clear error', async () => {
    await assert.rejects(databaseFor('sqlite', {dbname: 'x.db'}, {engine: 'rust', importEngine: async () => {
        throw new Error('Cannot find package');
    }}), /engine 'rust' needs the package asqueel-migration-engine 0\.5\.x; install it with: npm install/);
    await assert.rejects(databaseFor('sqlite', {dbname: 'x.db'}, {engine: 'rust',
        importEngine: async () => ({VERSION: '0.4.2', CONTRACT: 'asqueel-migration/1'})}),
    {message: 'asqueel-migration-engine 0.4.2 (contract asqueel-migration/1) does not match: '
        + 'asqueel-js needs 0.5.x with contract asqueel-migration/1'});
    await assert.rejects(databaseFor('duckdb', {dbname: 'x.duckdb'}, {engine: 'rust', connection: {}}),
        {message: 'Only SQLite and PostgreSQL migrate through a caller connection, not duckdb'});
});

test('the engine migrates a file it opens itself', needsEngine, async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asq-engine-'));
    try {
        const path = join(folder, 'own.db');
        const {close} = await sqliteSession(path);
        close();
        const database = await databaseFor('sqlite', {dbname: path}, {applicationSchemas: ['main'], engine: 'rust'});
        const plan = await database.migrationPlan(structure, {analyze: true});
        assert.match(plan.sql, /CREATE TABLE "main"\."items"/);
        const result = await database.migrate(structure, {expectedPlan: plan.plan_id});
        assert.equal(result.remaining.empty, true);
        await assert.rejects(database.migrate({root: {entity: 'db'}}), SqlValidationError);
    } finally {
        await rm(folder, {recursive: true, force: true});
    }
});

test('the engine keeps the transaction of the caller connection', needsEngine, async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asq-engine-'));
    try {
        const path = join(folder, 'caller.db');
        for (const end of ['ROLLBACK', 'COMMIT']) {
            const {session, raw, exec, close} = await sqliteSession(path);
            exec('BEGIN');
            exec('CREATE TEMP TABLE scratch (v TEXT)');
            const database = await databaseFor('sqlite', {dbname: path},
                {applicationSchemas: ['main'], engine: 'rust', connection: session});
            const result = await database.migrate(structure);
            assert.equal(result.remaining.empty, true);
            assert.equal(await session.inTransaction(), true);
            assert.deepEqual(raw('SELECT count(*) AS n FROM scratch').map(row => ({...row})), [{n: 0}]);
            exec(end);
            const tables = raw("SELECT name FROM sqlite_schema WHERE type = 'table'").map(row => row.name);
            assert.deepEqual(tables, end === 'COMMIT' ? ['items'] : []);
            close();
        }
    } finally {
        await rm(folder, {recursive: true, force: true});
    }
});

test('a changed plan is refused with StaleMigrationPlan', needsEngine, async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asq-engine-'));
    try {
        const path = join(folder, 'stale.db');
        const {exec, close} = await sqliteSession(path);
        const database = await databaseFor('sqlite', {dbname: path}, {applicationSchemas: ['main'], engine: 'rust'});
        const plan = await database.migrationPlan(structure);
        exec('CREATE TABLE intruder (id INTEGER)');
        close();
        await assert.rejects(database.migrate(structure, {expectedPlan: plan, allowRemovals: true}), StaleMigrationPlan);
    } finally {
        await rm(folder, {recursive: true, force: true});
    }
});
