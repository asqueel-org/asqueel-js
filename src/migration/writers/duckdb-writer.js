// Translation of asqueel_migration/writers/duckdb_writer.py (asqueel-migration tag v0.4.0).
//
// SQL generator for DuckDB. The writer covers creation and additive changes,
// and refuses the rest with explicit errors.
//
// All text dtypes become VARCHAR: DuckDB does not enforce or store a text
// length. An unsized N becomes DECIMAL(38,10). serial becomes BIGINT with the
// default nextval('<schema>.<table>_<column>_seq'). The migration creates that
// sequence before the column and drops it after the column.
//
// Foreign keys and UNIQUE constraints are created only with the table. Comments
// are supported. Type changes follow the conversion loss rule with TRY_CAST.
// One ALTER TABLE carries one action.

import {quoteIdentifier} from '../sql.js';
import {SqlMigrationError} from '../exceptions.js';
import {str, tupleKey} from '../python.js';
import {BaseWriter} from './base-writer.js';

export const TEXT_DTYPES = ['A', 'C', 'P', 'T', 'X', 'Z'];

export const REV_TYPES_DICT = {
    'B': 'BOOLEAN',
    'D': 'DATE',
    'DH': 'TIMESTAMP',
    'DHZ': 'TIMESTAMP WITH TIME ZONE',
    'H': 'TIME',
    'HZ': 'TIME WITH TIME ZONE',
    'I': 'INTEGER',
    'L': 'BIGINT',
    'N': 'DECIMAL',
    'O': 'BLOB',
    'R': 'FLOAT',
    'serial': 'BIGINT',
    'jsonb': 'JSON',
    // Maps to **dict.fromkeys(TEXT_DTYPES, 'VARCHAR').
    ...Object.fromEntries(TEXT_DTYPES.map(dtype => [dtype, 'VARCHAR'])),
};

// Every pair among these dtypes converts with TRY_CAST: a value that does not
// convert becomes NULL, and the loss rule counts it as a lost value.
export const CONVERTIBLE = ['B', 'D', 'DH', 'DHZ', 'H', 'I', 'L', 'N', 'R', 'T'];

/** Return the quoted full name of the sequence of a serial column. */
export function serialSequenceName(schemaName, tableName, columnName) {
    return `${quoteIdentifier(schemaName)}.${quoteIdentifier(`${tableName}_${columnName}_seq`)}`;
}

/** Return the default of a serial column, as DuckDB stores it. */
export function serialDefault(schemaName, tableName, columnName) {
    const literal = serialSequenceName(schemaName, tableName, columnName).replaceAll("'", "''");
    return `nextval('${literal}')`;
}

/** SQL generator for DuckDB (see the module header). */
export class DuckdbWriter extends BaseWriter {
    // Maps to the dict comprehension keyed by (old, new) tuples: Map keyed by tupleKey(old, new).
    static TYPE_CONVERSIONS = (() => {
        const conversions = new Map();
        for (const old of CONVERTIBLE)
            for (const newDtype of CONVERTIBLE)
                if (old !== newDtype) conversions.set(tupleKey(old, newDtype), 'TRY_CAST({column_name} AS {new_sql_type})');
        return conversions;
    })();

    static ALTER_USING = true;

    // Maps to the Python frozenset.
    static CAPABILITIES = new Set([
        'foreign_keys', 'inline_foreign_keys', 'unique_constraints', 'comments',
        'alter_column_type', 'conversion_loss_rule', 'serial_sequence',
    ]);

    /** DuckDB stores no text length: the desired structure drops it. */
    static TEXT_SIZE_STORED = false;

    static DEFAULT_NUMERIC_SIZE = BaseWriter.NUMERIC_SIZE_WITHOUT_SIZE;

    columnSqlType(dtype, {size = null} = {}) {
        if (TEXT_DTYPES.includes(dtype)) return 'VARCHAR';
        if (dtype === 'N') return `DECIMAL(${str(size || this.DEFAULT_NUMERIC_SIZE)})`;
        if (!Object.hasOwn(REV_TYPES_DICT, dtype))
            throw new SqlMigrationError(`dtype ${str(dtype)} is not supported by DuckDB`);
        return REV_TYPES_DICT[dtype];
    }

    columnSqlDefinition(columnName, dtype, {size = null, notnull = false, default: defaultValue = null,
        extraSql = null, generatedExpression = null} = {}) {
        if (generatedExpression)
            throw new SqlMigrationError('Generated columns are not supported by the DuckDB migration');
        const parts = [`${this.quoteIdentifier(columnName)} ${this.columnSqlType(dtype, {size})}`];
        if (defaultValue) parts.push(`DEFAULT ${str(defaultValue)}`);
        if (notnull) parts.push('NOT NULL');
        if (extraSql) parts.push(extraSql);
        return parts.join(' ');
    }

    tableFullname(schemaName, tableName) {
        return `${this.quoteIdentifier(schemaName)}.${this.quoteIdentifier(tableName)}`;
    }

    /** Emit one ALTER TABLE per fragment (DuckDB allows one action each). */
    alterTableCommands(schemaName, tableName, columnFragments) {
        const fullTable = this.tableFullname(schemaName, tableName);
        return columnFragments.map(fragment => `ALTER TABLE ${fullTable}\n${fragment};`);
    }

    createDbSql(dbname, {encoding = 'UNICODE'} = {}) {
        return 'SELECT 1;';
    }

    createSchemaSql(schemaName) {
        return `CREATE SCHEMA ${this.quoteIdentifier(schemaName)};`;
    }

    alterColumnSql(columnName, newSqlType) {
        return `ALTER COLUMN ${this.quoteIdentifier(columnName)} TYPE ${newSqlType}`;
    }

    alterColumnWithConversionSql(columnName, newSqlType, conversionExpression) {
        return (`ALTER COLUMN ${this.quoteIdentifier(columnName)} TYPE ${newSqlType} ` +
                `USING ${conversionExpression}`);
    }

    addNotNullSql(columnName) {
        return `ALTER COLUMN ${this.quoteIdentifier(columnName)} SET NOT NULL`;
    }

    dropNotNullSql(columnName) {
        return `ALTER COLUMN ${this.quoteIdentifier(columnName)} DROP NOT NULL`;
    }

    constraintSql(constraintName, constraintType, {columns = null, checkClause = null} = {}) {
        if (constraintType !== 'UNIQUE')
            throw new SqlMigrationError(`${str(constraintType)} constraints are not supported by the DuckDB migration`);
        const columnsSql = columns.map(column => this.quoteIdentifier(column)).join(', ');
        return `CONSTRAINT ${this.quoteIdentifier(constraintName)} UNIQUE (${columnsSql})`;
    }

    dropConstraintSql(constraintName) {
        throw new SqlMigrationError('DROP CONSTRAINT is not supported by DuckDB');
    }

    /** Inline FOREIGN KEY for CREATE TABLE (DuckDB has no ADD FOREIGN KEY). */
    foreignKeySql(fkName, columns, relatedTable, relatedSchema, relatedColumns,
        {onDelete = null, onUpdate = null, deferrable = false, initiallyDeferred = false} = {}) {
        for (const action of [onDelete, onUpdate]) {
            if (action && action.toUpperCase() !== 'NO ACTION')
                throw new SqlMigrationError(`Foreign key action ${action} is not supported by DuckDB`);
        }
        const q = this.quoteIdentifier;
        const local = columns.map(column => q(column)).join(', ');
        const remote = relatedColumns.map(column => q(column)).join(', ');
        return (`CONSTRAINT ${q(fkName)} FOREIGN KEY (${local}) ` +
                `REFERENCES ${q(relatedSchema)}.${q(relatedTable)} (${remote})`);
    }

    createIndexSql(schemaName, tableName, columns, {indexName = null, unique = false, method = null,
        withOptions = null, tablespace = null, where = null} = {}) {
        const q = this.quoteIdentifier;
        let columnList;
        // Maps to isinstance(columns, dict).
        if (columns !== null && typeof columns === 'object' && !Array.isArray(columns)) {
            columnList = Object.entries(columns)
                .map(([column, order]) => order ? `${q(column)} ${order}` : q(column)).join(', ');
        } else {
            columnList = columns.map(column => q(column)).join(', ');
        }
        const uniqueClause = unique ? ' UNIQUE ' : ' ';
        return (`CREATE${uniqueClause}INDEX ${q(indexName)} ` +
                `ON ${this.tableFullname(schemaName, tableName)} (${columnList});`);
    }

    dropTablePkeySql(schemaName, tableName) {
        throw new SqlMigrationError('Dropping a primary key is not supported by DuckDB');
    }

    addTablePkeySql(schemaName, tableName, pkeys) {
        throw new SqlMigrationError('Changing a primary key is not supported by the DuckDB migration');
    }

    /** Return the CREATE SEQUENCE statement for a serial column. */
    createSerialSequenceSql(schemaName, tableName, columnName) {
        return `CREATE SEQUENCE ${serialSequenceName(schemaName, tableName, columnName)}`;
    }

    /** Return the DROP SEQUENCE statement for a removed serial column. */
    dropSerialSequenceSql(schemaName, tableName, columnName) {
        return `DROP SEQUENCE ${serialSequenceName(schemaName, tableName, columnName)}`;
    }

    /** Return the default of a serial column. */
    serialDefault(schemaName, tableName, columnName) {
        // The bare name is the module function serialDefault, not this method.
        return serialDefault(schemaName, tableName, columnName);
    }

    createExtensionSql(extensionName) {
        throw new SqlMigrationError('Extensions are not managed by the DuckDB migration');
    }

    commentOnColumnSql(schemaName, tableName, columnName, comment) {
        return (`COMMENT ON COLUMN ${this.tableFullname(schemaName, tableName)}.` +
                `${this.quoteIdentifier(columnName)} IS ${this.constructor.commentLiteral(comment)}`);
    }

    commentOnTableSql(schemaName, tableName, comment) {
        return `COMMENT ON TABLE ${this.tableFullname(schemaName, tableName)} IS ${this.constructor.commentLiteral(comment)}`;
    }

    static commentLiteral(comment) {
        if (comment === null) return 'NULL';
        return "'" + str(comment).replaceAll("'", "''") + "'";
    }

    /** Return a statement that aborts the transaction when check is not expected. */
    countCheckSql(check, expected, message) {
        const literal = message.replaceAll("'", "''");
        return `SELECT CASE WHEN (${str(check)}) <> ${str(expected)} THEN error('${literal}') END`;
    }

    execute(sql, {autoCommit = false, manager = false} = {}) {
        throw new SqlMigrationError('DuckdbWriter does not execute SQL; use DuckdbAdapter.execute');
    }
}
