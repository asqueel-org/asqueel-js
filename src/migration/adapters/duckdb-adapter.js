// Translation of asqueel_migration/adapters/duckdb_adapter.py (asqueel-migration tag v0.4.0).
//
// DuckdbAdapter gives DDL generation to DuckdbWriter and introspection to
// DuckdbReader. DuckdbDatabase is the facade. The driver is the optional
// dependency @duckdb/node-api.
//
// connectionParams = {dbname: '/abs/path/base.duckdb'} names the database
// file. Schemas are DuckDB schemas inside that file. The first migration
// creates the file.
//
// DDL runs in one transaction: DuckDB rolls back ALTER, CREATE and DROP.
// DuckDB refuses most ALTER TABLE operations on a table with an index, on a
// column of a PRIMARY KEY or UNIQUE constraint, and on a table that a
// foreign key references. conversionRefusal finds these cases before a type
// change, so the plan records them as skipped changes.

import {mkdirSync} from 'node:fs';
import {dirname, resolve} from 'node:path';
import {BaseAdapter, Database} from '../database.js';
import {SqlConnectionException, SqlMigrationError} from '../exceptions.js';
import {DuckdbReader} from '../readers/duckdb-reader.js';
import {DuckdbWriter} from '../writers/duckdb-writer.js';
import {truthy} from '../python.js';

/** DuckDB adapter: DuckdbWriter for DDL, DuckdbReader for introspection. */
export class DuckdbAdapter extends BaseAdapter {
    static TYPE_CONVERSIONS = DuckdbWriter.TYPE_CONVERSIONS;
    static supportsAtomicDdl = true;

    // Maps to self._reader: a private field, because the name reader is the property.
    #reader;

    constructor(database) {
        super();
        this.database = database;
        this.writer = new DuckdbWriter();
        this.#reader = null;
    }

    /** Open the database file, creating it and its folder if missing. */
    async connect({manager = false, autocommit = false} = {}) {
        const {DuckDBInstance} = await import('@duckdb/node-api'); // optional dependency (duckdb extra)

        const dbname = this.database.getDbname();
        // Maps to os.makedirs(os.path.dirname(os.path.abspath(dbname)), exist_ok=True).
        mkdirSync(dirname(resolve(dbname)), {recursive: true});
        try {
            return await (await DuckDBInstance.fromCache(dbname)).connect();
        } catch (error) {
            // Maps to except duckdb.Error: @duckdb/node-api has no own error class.
            throw new SqlConnectionException(dbname, {originalError: error});
        }
    }

    /** Run a SQL script in one transaction; any error rolls it back. */
    async execute(sql, {autoCommit = false, manager = false} = {}) {
        const connection = await this.connect();
        try {
            await connection.run('BEGIN TRANSACTION');
            await connection.run(sql);
            await connection.run('COMMIT');
        } catch (error) {
            await connection.run('ROLLBACK');
            throw error;
        } finally {
            connection.closeSync();
        }
    }

    get reader() {
        if (this.#reader === null) this.#reader = new DuckdbReader({connectionParams: this.database.connectionParams()});
        return this.#reader;
    }

    get capabilities() {
        return this.writer.CAPABILITIES;
    }

    /** Return why DuckDB cannot change the type of this column, or None. */
    async conversionRefusal(schemaName, tableName, columnName) {
        const reasons = [
            ['SELECT count(*) FROM duckdb_indexes() WHERE database_name = current_database() ' +
             'AND schema_name = ? AND table_name = ?', [schemaName, tableName],
             'the table has an index'],
            ["SELECT count(*) FROM duckdb_constraints() WHERE database_name = current_database() " +
             "AND schema_name = ? AND table_name = ? AND constraint_type IN ('PRIMARY KEY', 'UNIQUE') " +
             "AND list_contains(constraint_column_names, ?)", [schemaName, tableName, columnName],
             'the column is part of a PRIMARY KEY or UNIQUE constraint'],
            ["SELECT count(*) FROM duckdb_constraints() WHERE database_name = current_database() " +
             "AND schema_name = ? AND constraint_type = 'FOREIGN KEY' AND referenced_table = ?",
             [schemaName, tableName], 'a foreign key references the table'],
        ];
        for (const [sql, parameters, reason] of reasons) {
            if ((await this.database.execute(sql, parameters)).fetchone()[0])
                return `DuckDB cannot change the column type: ${reason}; create the table again`;
        }
        return null;
    }

    // -- SQL generation (delegated to DuckdbWriter) ---------------------------

    createDbSql(dbname, {encoding = 'UNICODE'} = {}) {
        return this.writer.createDbSql(dbname);
    }

    createSchemaSql(schemaName) {
        if (schemaName === 'main') return '';
        return this.writer.createSchemaSql(schemaName);
    }

    columnSqlType(dtype, {size = null} = {}) {
        return this.writer.columnSqlType(dtype, {size});
    }

    columnSqlDefinition(columnName, dtype, {size = null, notnull = false, default: defaultValue = null,
        extraSql = null, generatedExpression = null} = {}) {
        return this.writer.columnSqlDefinition(
            columnName, dtype, {size, notnull, default: defaultValue,
                extraSql, generatedExpression});
    }

    adaptSqlName(name) {
        return this.writer.quoteIdentifier(name);
    }

    structConstraintSql(constraintName, constraintType, {columns = null, checkClause = null, ...kwargs} = {}) {
        return this.writer.constraintSql(constraintName, constraintType, {columns, checkClause});
    }

    structForeignKeySql(fkName, columns, relatedTable, relatedSchema, relatedColumns,
        {onDelete = null, onUpdate = null, deferrable = false, initiallyDeferred = false} = {}) {
        return this.writer.foreignKeySql(
            fkName, columns, relatedTable, relatedSchema, relatedColumns,
            {onDelete, onUpdate, deferrable, initiallyDeferred});
    }

    structCreateIndexSql(schemaName, tableName, columns, {indexName = null, unique = false, method = null,
        withOptions = null, tablespace = null, where = null} = {}) {
        return this.writer.createIndexSql(
            schemaName, tableName, columns, {indexName, unique,
                method, withOptions, tablespace, where});
    }

    structCreateExtensionSql(extensionName) {
        return this.writer.createExtensionSql(extensionName);
    }

    structCommentOnColumnSql(schemaName, tableName, columnName, comment) {
        return this.writer.commentOnColumnSql(schemaName, tableName, columnName, comment);
    }

    structCommentOnTableSql(schemaName, tableName, comment) {
        return this.writer.commentOnTableSql(schemaName, tableName, comment);
    }

    structDropTablePkeySql(schemaName, tableName) {
        return this.writer.dropTablePkeySql(schemaName, tableName);
    }

    structAddTablePkeySql(schemaName, tableName, pkeys) {
        return this.writer.addTablePkeySql(schemaName, tableName, pkeys);
    }

    structAlterColumnSql(columnName, newSqlType, {...kwargs} = {}) {
        return this.writer.alterColumnSql(columnName, newSqlType);
    }

    structAlterColumnWithConversionSql(columnName, newSqlType, conversionExpression, {...kwargs} = {}) {
        return this.writer.alterColumnWithConversionSql(columnName, newSqlType,
            conversionExpression);
    }

    structAddNotNullSql(columnName, {...kwargs} = {}) {
        return this.writer.addNotNullSql(columnName);
    }

    structDropNotNullSql(columnName, {...kwargs} = {}) {
        return this.writer.dropNotNullSql(columnName);
    }

    structDropConstraintSql(constraintName, {...kwargs} = {}) {
        return this.writer.dropConstraintSql(constraintName);
    }

    structAddColumnSql(columnDefinition) {
        return this.writer.addColumnSql(columnDefinition);
    }

    structAlterTableCommands(schemaName, tableName, columnFragments) {
        return this.writer.alterTableCommands(schemaName, tableName, columnFragments);
    }
}

/**
 * DuckDB database facade.
 * connectionParams = {dbname: '/abs/path/base.duckdb'}; the schema lists name DuckDB schemas inside that file.
 */
export class DuckdbDatabase extends Database {
    // Maps to self._connection_params, self._read_only_schemas and self._adapter:
    // private fields, because the names without _ are methods or properties.
    #connectionParams;
    #readOnlySchemas;
    #adapter;

    constructor(connectionParams, {applicationSchemas = null, readOnlySchemas = null, tenantSchemas = null} = {}) {
        super();
        this.#connectionParams = {...connectionParams};
        if (!Object.hasOwn(this.#connectionParams, 'dbname'))
            throw new SqlMigrationError("connection_params must include 'dbname'");
        this.applicationSchemas = [...(truthy(applicationSchemas) ? applicationSchemas : [])];
        this.#readOnlySchemas = [...(truthy(readOnlySchemas) ? readOnlySchemas : [])];
        this.tenantSchemas = [...(truthy(tenantSchemas) ? tenantSchemas : [])];
        this.#adapter = new DuckdbAdapter(this);
        this.connection = null;
    }

    get adapter() {
        return this.#adapter;
    }

    getDbname() {
        return this.#connectionParams['dbname'];
    }

    connectionParams({manager = false} = {}) {
        return {...this.#connectionParams};
    }

    getApplicationSchemas() {
        return this.applicationSchemas;
    }

    readOnlySchemas() {
        return this.#readOnlySchemas;
    }

    getTenantSchemas() {
        return this.tenantSchemas;
    }

    /** Open the persistent connection lazily (legacy db.startup()). */
    async startup() {
        if (this.connection === null) this.connection = await this.#adapter.connect();
    }

    // Maps to execute(sql, parameters=()) that returns a DuckDB cursor. JS: the
    // object with sync fetchone() / fetchall() over the rows read at once
    // (rows as arrays, BigInt as Number, where Python gets an int).
    async execute(sql, parameters = []) {
        await this.startup();
        const rows = (await this.connection.runAndReadAll(sql, parameters)).getRowsJS()
            .map(row => row.map(value => typeof value === 'bigint' ? Number(value) : value));
        return {fetchone: () => rows.length ? rows[0] : null, fetchall: () => rows};
    }

    /** DuckDB statements on the persistent connection run in autocommit. */
    async commit() {
    }

    async closeConnection() {
        if (this.connection !== null) this.connection.closeSync();
        this.connection = null;
    }
}
