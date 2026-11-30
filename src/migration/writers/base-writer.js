// Translation of asqueel_migration/writers/base_writer.py (asqueel-migration tag v0.4.0).
//
// Base interface of the SQL writers. A writer generates SQL fragments for
// one database engine (column definitions, constraints, indexes, ALTER
// TABLE). A writer does not execute SQL.

import {quoteIdentifier} from '../sql.js';
import {SqlMigrationError} from '../exceptions.js';

// Python ABC and @abstractmethod: each abstract method throws an Error, as in database.js.
// JavaScript does not refuse to create an instance of the class.

/** Maps to the body of a Python @abstractmethod: the subclass must override it. */
function abstract(instance, name) {
    return new Error(`${instance.constructor.name}.${name} is abstract`);
}

/** Base interface of the SQL generation writers (Python ABC). */
export class BaseWriter {
    // Supported type conversions. Key: tupleKey(old_dtype, new_dtype).
    // Value: None/True (plain) or str (USING expression).
    // Maps to the Python dict keyed by (old, new) tuples.
    static TYPE_CONVERSIONS = new Map();

    /** False when the dialect stores no text length (DuckDB). */
    static TEXT_SIZE_STORED = true;

    /** Size of an N column declared without one, on the dialects whose bare numeric type rounds. */
    static NUMERIC_SIZE_WITHOUT_SIZE = '38,10';

    /** Size that the dialect gives to a numeric column declared without one. */
    static DEFAULT_NUMERIC_SIZE = null;

    /** True when the dialect converts a column with ALTER ... USING (PostgreSQL, DuckDB). */
    static ALTER_USING = false;

    // Capability flags declared by each dialect writer. Maps to the Python frozenset.
    static CAPABILITIES = new Set();

    // Instance getters: Python reads these class attributes through self.X / writer.X.
    get TYPE_CONVERSIONS() { return this.constructor.TYPE_CONVERSIONS; }
    get TEXT_SIZE_STORED() { return this.constructor.TEXT_SIZE_STORED; }
    get NUMERIC_SIZE_WITHOUT_SIZE() { return this.constructor.NUMERIC_SIZE_WITHOUT_SIZE; }
    get DEFAULT_NUMERIC_SIZE() { return this.constructor.DEFAULT_NUMERIC_SIZE; }
    get ALTER_USING() { return this.constructor.ALTER_USING; }
    get CAPABILITIES() { return this.constructor.CAPABILITIES; }

    /** Quote one identifier, never a dotted path or SQL expression. */
    static quoteIdentifier(name) {
        return quoteIdentifier(name);
    }

    // Maps to the @staticmethod quote_identifier read through self.quote_identifier.
    get quoteIdentifier() { return this.constructor.quoteIdentifier; }

    /** Drop an index in a schema namespace (PostgreSQL and SQLite). */
    dropIndexSql(schemaName, tableName, indexName) {
        const q = this.quoteIdentifier;
        return `DROP INDEX IF EXISTS ${q(schemaName)}.${q(indexName)};`;
    }

    /** Return native rename SQL, or None to rebuild the index. */
    renameIndexSql(schemaName, tableName, oldName, newName) {
        return null;
    }

    /** ALTER TABLE fragment that adds a column (PostgreSQL default). */
    addColumnSql(columnDefinition) {
        return `ADD COLUMN ${columnDefinition}`;
    }

    /** Assemble the ALTER TABLE statements from the column fragments (one statement, comma-joined). */
    alterTableCommands(schemaName, tableName, columnFragments) {
        const joined = columnFragments.join(',\n');
        return [
            `ALTER TABLE ${this.tableFullname(schemaName, tableName)}\n` +
            `${joined};`,
        ];
    }

    /** Return the SQL type for a dtype and size. */
    columnSqlType(dtype, {size = null} = {}) {
        throw abstract(this, 'columnSqlType');
    }

    /** Return the full SQL definition of a column. */
    columnSqlDefinition(columnName, dtype, {size = null, notnull = false, default: defaultValue = null,
        extraSql = null, generatedExpression = null} = {}) {
        throw abstract(this, 'columnSqlDefinition');
    }

    /** Return the full SQL name of a table. */
    tableFullname(schemaName, tableName) {
        throw abstract(this, 'tableFullname');
    }

    /** Return the CREATE DATABASE command. */
    createDbSql(dbname, {encoding = 'UNICODE'} = {}) {
        throw abstract(this, 'createDbSql');
    }

    /** Return the CREATE SCHEMA command. */
    createSchemaSql(schemaName) {
        throw abstract(this, 'createSchemaSql');
    }

    /** Return the ALTER COLUMN TYPE fragment. */
    alterColumnSql(columnName, newSqlType) {
        throw abstract(this, 'alterColumnSql');
    }

    /** Return the ALTER COLUMN TYPE fragment with USING. */
    alterColumnWithConversionSql(columnName, newSqlType, conversionExpression) {
        throw abstract(this, 'alterColumnWithConversionSql');
    }

    /** Return the fragment that adds NOT NULL. */
    addNotNullSql(columnName) {
        throw abstract(this, 'addNotNullSql');
    }

    /** Return the fragment that removes NOT NULL. */
    dropNotNullSql(columnName) {
        throw abstract(this, 'dropNotNullSql');
    }

    /** Return the SQL definition of a constraint. */
    constraintSql(constraintName, constraintType, {columns = null, checkClause = null} = {}) {
        throw abstract(this, 'constraintSql');
    }

    /** Return the DROP CONSTRAINT fragment. */
    dropConstraintSql(constraintName) {
        throw abstract(this, 'dropConstraintSql');
    }

    /** Return the SQL definition of a FOREIGN KEY. */
    foreignKeySql(fkName, columns, relatedTable, relatedSchema, relatedColumns,
        {onDelete = null, onUpdate = null, deferrable = false, initiallyDeferred = false} = {}) {
        throw abstract(this, 'foreignKeySql');
    }

    /** Return the CREATE INDEX command. */
    createIndexSql(schemaName, tableName, columns, {indexName = null, unique = false, method = null,
        withOptions = null, tablespace = null, where = null} = {}) {
        throw abstract(this, 'createIndexSql');
    }

    /** Return the DROP command of the primary key. */
    dropTablePkeySql(schemaName, tableName) {
        throw abstract(this, 'dropTablePkeySql');
    }

    /** Return the ADD PRIMARY KEY command. */
    addTablePkeySql(schemaName, tableName, pkeys) {
        throw abstract(this, 'addTablePkeySql');
    }

    /** Return the CREATE EXTENSION command. */
    createExtensionSql(extensionName) {
        throw abstract(this, 'createExtensionSql');
    }

    /** Return a statement that aborts the transaction when check is not expected. */
    countCheckSql(check, expected, message) {
        throw new SqlMigrationError(`${this.constructor.name} does not implement count_check_sql`);
    }

    /** Return expression converted to the type of dtype and size. */
    conversionCastSql(expression, dtype, {size = null} = {}) {
        throw new SqlMigrationError(`${this.constructor.name} does not implement conversion_cast_sql`);
    }

    /** Return a condition that is true when the conversion of column loses nothing. */
    exactConversionSql(column, converted, oldDtype, oldSize, newDtype, newSize) {
        throw new SqlMigrationError(`${this.constructor.name} does not implement exact_conversion_sql`);
    }

    /** Return the statements that set the lost values of column to NULL. */
    setLostValuesNullSql(fullTable, column, exact) {
        return [`UPDATE ${fullTable} SET ${column} = NULL WHERE NOT (${exact})`];
    }

    /** Return the ALTER TABLE fragment that changes the type of a column in place. */
    changeColumnTypeSql(columnName, dtype, {size = null, notnull = false, default: defaultValue = null} = {}) {
        throw new SqlMigrationError(`${this.constructor.name} does not implement change_column_type_sql`);
    }

    /** Return the COMMENT ON COLUMN command. */
    commentOnColumnSql(schemaName, tableName, columnName, comment) {
        throw abstract(this, 'commentOnColumnSql');
    }

    /** Return the COMMENT ON TABLE command. */
    commentOnTableSql(schemaName, tableName, comment) {
        throw abstract(this, 'commentOnTableSql');
    }

    /** Execute a SQL command on the database. */
    execute(sql, {autoCommit = false, manager = false} = {}) {
        throw abstract(this, 'execute');
    }
}
