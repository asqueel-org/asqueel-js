// DuckDB migration: the JavaScript SqlMigrator against the Python one.
// test/fixtures/duckdb.json comes from scripts/duckdb_oracle.py (asqueel-migration 0.4.0).
// Each step runs the same desired structure and options and compares the SQL,
// the warnings, the skipped changes, the apply error, the backups, the residual
// SQL, the structure read back and the table rows.
import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {defineModel} from '../src/index.js';
import {duckdbModel} from '../examples/duckdb-migration.js';
import {SqlMigrator} from '../src/migration/migrator.js';
import {DuckdbDatabase} from '../src/migration/adapters/duckdb-adapter.js';
import {DuckdbReader} from '../src/migration/readers/duckdb-reader.js';

const oracle = JSON.parse(readFileSync(new URL('./fixtures/duckdb.json', import.meta.url)));
const SCHEMAS = ['public'];
const TABLES = ['crm_region', 'crm_customer', 'crm_scratch', 'stats_measure'];
// The SQL that scripts/duckdb_oracle.py runs after step 1.
const AFTER = {1: [
    "INSERT INTO public.crm_region (name) VALUES ('North'), ('South')",
    "INSERT INTO public.crm_customer (id, name, region_id, note) VALUES "
    + "(1, 'Alpha', 1, 'first'), (2, 'Beta', 2, NULL)",
    "INSERT INTO public.crm_scratch (id, payload) VALUES (1, 'tmp')",
    'INSERT INTO public.stats_measure (id, label, value, amount, taken) VALUES '
    + "(1, '10', '12', 3.25, DATE '2026-01-31'), (2, 'x', 'abc', 7.5, NULL), "
    + "(3, NULL, NULL, NULL, DATE '2026-02-01')",
]};

// The oracle writes integer columns as numbers and every other value as Python str().
// DuckDB VARCHAR casts give the same text for the DECIMAL, DATE and VARCHAR values here.
const INTEGER_TYPES = new Set(['INTEGER', 'BIGINT']);

async function tableRows(db) {
    const rows = {};
    for (const table of TABLES) {
        const [exists] = (await db.execute(
            "SELECT count(*) FROM duckdb_tables() WHERE schema_name = 'public' AND table_name = ?",
            [table])).fetchone();
        if (!exists) continue;
        const connection = await db.adapter.connect();
        try {
            const typed = await connection.runAndReadAll(`SELECT * FROM public."${table}" ORDER BY 1`);
            const texts = (await connection.runAndReadAll(
                `SELECT CAST(COLUMNS(*) AS VARCHAR) FROM public."${table}" ORDER BY 1`)).getRowsJS();
            const names = typed.columnNames(), types = typed.columnTypes().map(String);
            rows[table] = typed.getRowsJS().map((row, r) => Object.fromEntries(names.map((name, i) =>
                [name, row[i] != null && INTEGER_TYPES.has(types[i]) ? Number(row[i]) : texts[r][i]])));
        } finally { connection.closeSync(); }
    }
    return rows;
}

test('DuckDB models equal the Python models', () => {
    for (const step of oracle)
        assert.deepEqual(defineModel(duckdbModel(step.version)).toMigration(), step.desired, `version ${step.version}`);
});

test('DuckDB migration steps equal the Python migrator', async () => {
    const directory = mkdtempSync(join(tmpdir(), 'asqueel-duckdb-'));
    try {
        const path = join(directory, 'analysis.duckdb');
        const db = new DuckdbDatabase({dbname: path}, {applicationSchemas: SCHEMAS});
        for (const step of oracle) {
            const label = `version ${step.version}`;
            const migrator = new SqlMigrator(db, {structure: step.desired, ...step.options});
            await migrator.prepareMigrationCommands();
            assert.equal(await migrator.getChanges(), step.sql, `${label}: sql`);
            assert.deepEqual(migrator.warnings, step.warnings, `${label}: warnings`);
            assert.deepEqual(migrator.skipped, step.skipped, `${label}: skipped`);
            if (step.apply) {
                let error = null;
                try { await migrator.applyChanges(); } catch (failure) {
                    error = {type: failure.constructor.name, message: failure.message};
                }
                assert.deepEqual(error, step.error, `${label}: error`);
                await db.closeConnection();
                assert.deepEqual(await migrator.verifyConversionBackups(), step.backups, `${label}: backups`);
                const repeat = new SqlMigrator(db, {structure: step.desired, ...step.options});
                await repeat.prepareMigrationCommands();
                assert.equal(await repeat.getChanges(), step.residual, `${label}: residual`);
            }
            await db.closeConnection();
            const actual = await new DuckdbReader({connectionParams: {dbname: path}}).getJsonStruct('analysis', {schemas: SCHEMAS});
            assert.deepEqual(actual, step.actual, `${label}: structure read back`);
            for (const sql of AFTER[step.version] || []) await db.execute(sql);
            assert.deepEqual(await tableRows(db), step.rows, `${label}: rows`);
            await db.closeConnection();
        }
    } finally {
        rmSync(directory, {recursive: true, force: true});
    }
});
