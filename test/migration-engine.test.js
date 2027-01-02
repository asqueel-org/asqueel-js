import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp, rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {bunSqliteSession, DatabaseError, databaseFor, nodeSqliteSession, pgSession, SqlValidationError, StaleMigrationPlan}
    from '@asqueel/asqueel-js/migration';

// The Rust engine is an optional peer dependency: the tests that run it need it installed.
const installed = await import('@asqueel/asqueel-migration-engine').then(() => true, error => {
    if (process.env.ASQUEEL_REQUIRE_RUST || error.code !== 'ERR_MODULE_NOT_FOUND'
        || !error.message.includes('@asqueel/asqueel-migration-engine')) throw error;
    return false;
});
const needsEngine = {skip: installed ? false : '@asqueel/asqueel-migration-engine is not installed'};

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
    }}), /engine 'rust' needs the package @asqueel\/asqueel-migration-engine ~0\.5\.4; install it with: npm install/);
    await assert.rejects(databaseFor('sqlite', {dbname: 'x.db'}, {engine: 'rust',
        importEngine: async () => ({VERSION: '0.4.2', CONTRACT: 'asqueel-migration/1'})}),
    {message: '@asqueel/asqueel-migration-engine 0.4.2 (contract asqueel-migration/1) does not match: '
        + 'asqueel-js needs ~0.5.4 with contract asqueel-migration/1'});
    for (const VERSION of ['0.5.0', '0.5.1', '0.5.2', '0.5.3']) {
        await assert.rejects(databaseFor('sqlite', {dbname: 'x.db'}, {engine: 'rust',
            importEngine: async () => ({VERSION, CONTRACT: 'asqueel-migration/1'})}),
        /needs ~0\.5\.4/);
    }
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

// A stand-in engine: one query step with 64-bit values, then the reply as the result.
const MAX_INT8 = '9223372036854775807';
const int8Engine = async () => ({
    VERSION: '0.5.4', CONTRACT: 'asqueel-migration/1',
    MigrationRun: class {
        constructor() {
            this.calls = 0;
        }

        next(reply) {
            this.calls += 1;
            if (this.calls === 1)
                return `{"step":"query","sql":"SELECT ${MAX_INT8}, CAST(? AS INTEGER), 2","parameters":[-${MAX_INT8}]}`;
            return `{"step":"result","response":{"contract":"asqueel-migration/1","ok":true,"op":"catalog",`
                + `"result":{"catalog":${JSON.stringify(reply)}}}}`;
        }
    },
});

test('a caller SQLite session keeps 64-bit integers exact', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asq-engine-'));
    try {
        const {session, close} = await sqliteSession(join(folder, 'int8.db'));
        const database = await databaseFor('sqlite', {dbname: join(folder, 'int8.db')},
            {engine: 'rust', connection: session, importEngine: int8Engine});
        assert.equal(await database.catalog(), `{"rows":[[${MAX_INT8},-${MAX_INT8},2]]}`);
        close();
    } finally {
        await rm(folder, {recursive: true, force: true});
    }
});

test('a caller PostgreSQL session keeps 64-bit integers exact', {
    skip: !process.env.ASQUEEL_TEST_POSTGRES_DATABASE,
}, async () => {
    const {default: pg} = await import('pg');
    const client = new pg.Client({database: process.env.ASQUEEL_TEST_POSTGRES_DATABASE});
    await client.connect();
    try {
        const engine = async () => {
            const base = await int8Engine();
            return {...base, MigrationRun: class extends base.MigrationRun {
                next(reply) {
                    const step = super.next(reply);
                    return step.replace('CAST(? AS INTEGER)', '$1::int8');
                }
            }};
        };
        const database = await databaseFor('postgres', {dbname: process.env.ASQUEEL_TEST_POSTGRES_DATABASE},
            {engine: 'rust', connection: pgSession(client), importEngine: engine});
        assert.equal(await database.catalog(), `{"rows":[[${MAX_INT8},-${MAX_INT8},2]]}`);
    } finally {
        await client.end();
    }
});

const withUniqueLabel = structuredClone(structure);
withUniqueLabel.root.schemas.main.tables.items.indexes = {idx_38089037: {entity: 'index', entity_name: 'idx_38089037',
    schema_name: 'main', table_name: 'items', attributes: {columns: {label: null}, unique: true,
        index_name: 'items_label_key'}}};

test('a database error keeps the error of the driver', needsEngine, async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asq-engine-'));
    try {
        // The engine's own connection: a DatabaseError with the fields of Python sqlite3.
        const own = join(folder, 'own.db');
        const opened = await sqliteSession(own);
        opened.close();
        let database = await databaseFor('sqlite', {dbname: own}, {applicationSchemas: ['main'], engine: 'rust'});
        await database.migrate(structure);
        const data = await sqliteSession(own);
        data.exec("INSERT INTO items (id, label) VALUES (1, 'same'), (2, 'same')");
        data.close();
        const failure = await database.migrate(withUniqueLabel).catch(error => error);
        assert.equal(failure.name, 'MigrationExecutionError');
        assert.ok(failure.originalError instanceof DatabaseError);
        assert.deepEqual([failure.originalError.driver, failure.originalError.name, failure.originalError.code],
            ['sqlite3', 'IntegrityError', 2067]);
        assert.equal(failure.originalError.message, 'UNIQUE constraint failed: items.label');

        // The caller's connection: the error object of that connection.
        const caller = await sqliteSession(own);
        database = await databaseFor('sqlite', {dbname: own}, {applicationSchemas: ['main'], engine: 'rust',
            connection: caller.session});
        const callerFailure = await database.migrate(withUniqueLabel).catch(error => error);
        caller.close();
        assert.equal(callerFailure.name, 'MigrationExecutionError');
        assert.ok(!(callerFailure.originalError instanceof DatabaseError));
        assert.match(callerFailure.originalError.message, /UNIQUE constraint failed: items\.label/);
    } finally {
        await rm(folder, {recursive: true, force: true});
    }
});

test('a Rust migration on a caller PostgreSQL session preserves rollback', {
    skip: !process.env.ASQUEEL_TEST_POSTGRES_DATABASE || needsEngine.skip,
}, async () => {
    const {default: pg} = await import('pg');
    const dbname = process.env.ASQUEEL_TEST_POSTGRES_DATABASE;
    const client = new pg.Client({database: dbname});
    await client.connect();
    try {
        await client.query('BEGIN');
        // Refuse to touch an existing application schema in a developer database.
        await client.query('CREATE SCHEMA main');
        const db = await databaseFor('postgres', {dbname}, {
            engine: 'rust', applicationSchemas: ['main'], connection: pgSession(client),
        });
        const plan = await db.migrationPlan(structure);
        assert.match(plan.sql, /CREATE TABLE/);
        const result = await db.migrate(structure, {expectedPlan: plan});
        assert.equal(result.remaining.empty, true);
        assert.equal((await db.migrationPlan(structure)).empty, true);
        await client.query('INSERT INTO main.items (id, label) VALUES (1, $1)', ['città']);
        await client.query('ROLLBACK');
        assert.equal((await client.query("SELECT to_regclass('main.items') AS name")).rows[0].name, null);
    } finally {
        await client.end();
    }
});
