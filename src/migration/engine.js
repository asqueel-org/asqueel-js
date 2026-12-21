// Translation of asqueel_migration/engine.py (asqueel-migration, branch feat/rust-engine):
// the selection of the Rust engine.
//
// databaseFor(..., {engine: 'rust'}) returns a RustDatabase. Its migrationPlan,
// migrate and catalog run the Rust engine of the package asqueel-migration-engine,
// a translation of asqueel-migration: the same plans, plan identifiers, SQL,
// results and exceptions as Python.
//
// Without `connection` the Rust engine opens its own connections. With
// `connection` (a session: see nodeSqliteSession, bunSqliteSession, pgSession)
// every statement runs on the connection of the caller, through the step
// protocol. If that connection is in a transaction, the engine works in the
// savepoint asqueel_migration and does not end the transaction.
//
// JavaScript has no translation of the Python engine: 'rust' is the only engine,
// and it must be named. The SQLite migrator of src/sqlite.js stays as it is.
// The engine package is imported only here, on demand: the browser build never loads it.

import {MigrationExecutionError, NonExistingDbException, SqlConnectionException, SqlMigrationError,
    SqlValidationError} from './exceptions.js';

/** The engines that databaseFor accepts. */
export const ENGINES = ['rust'];

/** The exchange contract of the Rust engine. */
export const CONTRACT = 'asqueel-migration/1';

/** The major.minor version of asqueel-migration-engine that this module needs. */
export const RUST_ENGINE_SERIES = '0.5';

export const RUST_ENGINE_PACKAGE = 'asqueel-migration-engine';

/** Python asqueel_migration.service.StaleMigrationPlan. */
export class StaleMigrationPlan extends SqlMigrationError {}

/** Python asqueel_migration.service.UnsupportedMigration. */
export class UnsupportedMigration extends SqlMigrationError {}

/** Import the Rust engine and check its version and contract. */
export async function loadRustEngine(importEngine = () => import(RUST_ENGINE_PACKAGE)) {
    let engine;
    try {
        const module = await importEngine();
        engine = module.default ?? module;
    } catch (error) {
        throw new SqlMigrationError(
            `engine 'rust' needs the package ${RUST_ENGINE_PACKAGE} ${RUST_ENGINE_SERIES}.x; `
            + `install it with: npm install ${RUST_ENGINE_PACKAGE}@${RUST_ENGINE_SERIES} (${error.message})`);
    }
    const version = engine.VERSION ?? '';
    const contract = engine.CONTRACT ?? '';
    if (version.split('.').slice(0, 2).join('.') !== RUST_ENGINE_SERIES || contract !== CONTRACT) {
        throw new SqlMigrationError(
            `${RUST_ENGINE_PACKAGE} ${version} (contract ${contract}) does not match: `
            + `asqueel-js needs ${RUST_ENGINE_SERIES}.x with contract ${CONTRACT}`);
    }
    return engine;
}

/** The value encoding of the session contract asqueel-migration-session/1. */
function encode(value) {
    if (value instanceof Uint8Array) return Array.from(value);
    if (Array.isArray(value)) return value.map(encode);
    if (typeof value === 'bigint') return Number.isSafeInteger(Number(value)) ? Number(value) : String(value);
    if (value instanceof Date) return value.toISOString();
    return value;
}

// SQLite binds a JavaScript number as REAL: an integer parameter binds as BigInt (src/adapters/sqlite-bindings.js).
const sqliteParameter = value => typeof value === 'number' && Number.isSafeInteger(value) ? BigInt(value) : value;

/**
 * The session of a node:sqlite DatabaseSync. Before Node.js 24 the driver reads
 * rows as objects: a statement with duplicate column names is refused.
 */
export function nodeSqliteSession(database) {
    return {
        query(sql, parameters) {
            const statement = database.prepare(sql);
            const values = parameters.map(sqliteParameter);
            if (typeof statement.setReturnArrays === 'function') {
                statement.setReturnArrays(true);
                return statement.all(...values);
            }
            const names = statement.columns().map(column => column.name);
            if (new Set(names).size !== names.length)
                throw new Error(`node:sqlite reads rows as objects before Node.js 24: duplicate column names in ${sql}`);
            return statement.all(...values).map(row => names.map(name => row[name]));
        },
        batch(sql) {
            database.exec(sql);
        },
        inTransaction() {
            if (typeof database.isTransaction === 'boolean') return database.isTransaction;
            // BEGIN fails only inside a transaction; outside it the deferred BEGIN takes no lock.
            try {
                database.exec('BEGIN');
            } catch (error) {
                if (/within a transaction/.test(error.message)) return true;
                throw error;
            }
            database.exec('ROLLBACK');
            return false;
        },
    };
}

/** The session of a bun:sqlite Database. */
export function bunSqliteSession(database) {
    return {
        query(sql, parameters) {
            return database.prepare(sql).values(...parameters.map(sqliteParameter));
        },
        batch(sql) {
            database.run(sql);
        },
        inTransaction() {
            return database.inTransaction;
        },
    };
}

// pg parses int8 as a string: the engine reads counts as integers, as psycopg gives them.
const INTEGER_OIDS = new Set([20, 21, 23, 26]);

/** The session of a pg Client (or a client of a pg Pool, kept for the whole call). */
export function pgSession(client) {
    const types = {
        getTypeParser(oid, format) {
            if (INTEGER_OIDS.has(oid)) return text => Number(text);
            return client.getTypeParser ? client.getTypeParser(oid, format) : text => text;
        },
    };
    return {
        async query(sql, parameters) {
            const result = await client.query({text: sql, values: parameters, rowMode: 'array', types});
            return result.rows;
        },
        async batch(sql) {
            await client.query(sql);
        },
        async inTransaction() {
            // SAVEPOINT fails only outside a transaction block.
            try {
                await client.query('SAVEPOINT asqueel_probe');
            } catch (error) {
                if (error.code === '25P01') return false;
                throw error;
            }
            await client.query('RELEASE SAVEPOINT asqueel_probe');
            return true;
        },
    };
}

/** Answer the steps of a MigrationRun with the session of the caller. */
async function runOnSession(engine, job, session) {
    const run = new engine.MigrationRun(JSON.stringify(job));
    let step = JSON.parse(run.next(null));
    while (step.step !== 'result') {
        let reply;
        try {
            if (step.step === 'query') {
                const rows = await session.query(step.sql, step.parameters);
                reply = {rows: rows.map(row => Array.from(row, encode))};
            } else if (step.step === 'batch') {
                await session.batch(step.sql);
                reply = {done: true};
            } else {
                reply = {in_transaction: Boolean(await session.inTransaction())};
            }
        } catch (error) {
            reply = {error: String(error?.message ?? error)};
        }
        step = JSON.parse(run.next(JSON.stringify(reply)));
    }
    return step.response;
}

/** Python _raise: throw the exception of a contract error. */
function raiseError(error) {
    const {type, message} = error;
    if (type === 'SqlValidationError') throw new SqlValidationError(error.errors);
    if (type === 'SqlConnectionException')
        throw new SqlConnectionException(error.dbname, {originalError: error.original_error});
    if (type === 'MigrationExecutionError')
        throw new MigrationExecutionError(error.phase, error.original_error,
            {rolledBack: error.rolled_back, partialStatePossible: error.partial_state_possible});
    const classes = {SqlMigrationError, NonExistingDbException, StaleMigrationPlan, UnsupportedMigration,
        ValueError: RangeError, TypeError};
    if (!Object.hasOwn(classes, type)) throw new SqlMigrationError(`${type}: ${message}`);
    throw new classes[type](message);
}

/** The database facade of the Rust engine (see the module comment). */
export class RustDatabase {
    engine = 'rust';

    constructor(engine, implementation, connectionParams, {applicationSchemas = null, readOnlySchemas = null,
        tenantSchemas = null, connection = null} = {}) {
        if (!Object.hasOwn(connectionParams, 'dbname'))
            throw new SqlMigrationError("connection_params must include 'dbname'");
        this.rustEngine = engine;
        this.implementation = implementation;
        this.connectionParams = {...connectionParams};
        this.applicationSchemas = [...(applicationSchemas ?? [])];
        this.readOnlySchemas = [...(readOnlySchemas ?? [])];
        this.tenantSchemas = [...(tenantSchemas ?? [])];
        this.session = connection;
    }

    getDbname() {
        return this.connectionParams.dbname;
    }

    /** Send one request of the contract and return its result. */
    async run(op, structure = null, {expectedPlan = null, ...options} = {}) {
        const request = {contract: CONTRACT, op, options};
        if (op !== 'catalog') request.structure = structure;
        if (expectedPlan !== null && expectedPlan !== undefined) request.expected_plan = expectedPlan;
        const job = {backend: this.implementation, connection: this.connectionParams,
            application_schemas: this.applicationSchemas, read_only_schemas: this.readOnlySchemas,
            tenant_schemas: this.tenantSchemas, request};
        const response = this.session === null
            ? JSON.parse(await this.rustEngine.runJob(JSON.stringify(job)))
            : await runOnSession(this.rustEngine, job, this.session);
        if (!response.ok) raiseError(response.error);
        return response.result;
    }

    /** Return the proposed changes for a normalized structure. */
    migrationPlan(structure, {analyze = false, allowRemovals = false, force = false, backup = false,
        ignoreConstraintName = true} = {}) {
        return this.run('migration_plan', structure, {analyze, allow_removals: allowRemovals, force, backup,
            ignore_constraint_name: ignoreConstraintName});
    }

    /** Apply immediately or check a reviewed plan before execution. */
    migrate(structure, {expectedPlan = null, allowRemovals = false, force = false, backup = false,
        ignoreConstraintName = true} = {}) {
        return this.run('migrate', structure, {expectedPlan, allow_removals: allowRemovals, force, backup,
            ignore_constraint_name: ignoreConstraintName});
    }

    /** Return the normalized structure of the live database. */
    async catalog() {
        return (await this.run('catalog')).catalog;
    }
}

const DATABASE_NAMES = ['duckdb', 'mssql', 'mysql', 'postgres', 'postgres3', 'sqlite'];

/**
 * Python database_for(..., engine='rust'). `connection` is a session; only
 * SQLite and PostgreSQL accept one.
 */
export async function databaseFor(implementation, connectionParams, {applicationSchemas = null,
    readOnlySchemas = null, tenantSchemas = null, connection = null, engine = null, importEngine} = {}) {
    if (!ENGINES.includes(engine))
        throw new SqlMigrationError(`Unknown migration engine ${JSON.stringify(engine)}: use 'rust'`);
    const name = implementation.split(':')[0];
    if (!DATABASE_NAMES.includes(name)) throw new SqlMigrationError(`Unsupported migration backend: ${implementation}`);
    if (connection !== null && !['sqlite', 'postgres', 'postgres3'].includes(name))
        throw new SqlMigrationError(`Only SQLite and PostgreSQL migrate through a caller connection, not ${implementation}`);
    const rustEngine = await loadRustEngine(importEngine);
    return new RustDatabase(rustEngine, implementation, connectionParams,
        {applicationSchemas, readOnlySchemas, tenantSchemas, connection});
}
