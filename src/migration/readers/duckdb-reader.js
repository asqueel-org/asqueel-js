// Translation of asqueel_migration/readers/duckdb_reader.py (asqueel-migration tag v0.4.0).
//
// DuckDB introspection. Reads the catalog functions duckdb_schemas(),
// duckdb_tables(), duckdb_columns(), duckdb_constraints() and duckdb_indexes()
// of the current database.
//
// - Text columns read as T without size: DuckDB stores no text length.
// - A BIGINT column with the default nextval('<schema>.<table>_<column>_seq')
//   reads as serial without default. Another nextval default stays a default.
// - Foreign keys reference a table of the same schema; their actions are always NO ACTION.
// - Index columns come from the stored CREATE INDEX text.
// - CHECK constraints and generated columns are not read.

import {existsSync} from 'node:fs';
import {NonExistingDbException, SqlConnectionException} from '../exceptions.js';
import {BaseReader} from './base-reader.js';
import {serialDefault} from '../writers/duckdb-writer.js';
import {defaultdict, get, tupleKey} from '../python.js';

export const DUCKDB_TYPES_DICT = {
    'BIGINT': 'L',
    'BLOB': 'O',
    'BOOLEAN': 'B',
    'DATE': 'D',
    'DOUBLE': 'R',
    'FLOAT': 'R',
    'INTEGER': 'I',
    'JSON': 'jsonb',
    'SMALLINT': 'I',
    'TIME': 'H',
    'TIME WITH TIME ZONE': 'HZ',
    'TIMESTAMP': 'DH',
    'TIMESTAMP WITH TIME ZONE': 'DHZ',
    'TINYINT': 'I',
    'VARCHAR': 'T',
};

export const COLUMNS_SQL = `
    SELECT s.schema_name, t.table_name, c.column_name, c.data_type, c.is_nullable,
           c.column_default, c.comment, t.comment
    FROM duckdb_schemas() s
    LEFT JOIN duckdb_tables() t
      ON t.database_name = s.database_name AND t.schema_name = s.schema_name AND NOT t.temporary
    LEFT JOIN duckdb_columns() c
      ON c.database_name = t.database_name AND c.schema_name = t.schema_name AND c.table_name = t.table_name
    WHERE s.database_name = current_database() AND s.schema_name IN ({placeholders})
    ORDER BY s.schema_name, t.table_name, c.column_index
`;

export const CONSTRAINTS_SQL = `
    SELECT schema_name, table_name, constraint_type, constraint_name,
           constraint_column_names, referenced_table, referenced_column_names
    FROM duckdb_constraints()
    WHERE database_name = current_database() AND schema_name IN ({placeholders})
      AND constraint_type IN ('PRIMARY KEY', 'UNIQUE', 'FOREIGN KEY')
    ORDER BY schema_name, table_name, constraint_index
`;

export const INDEXES_SQL = `
    SELECT schema_name, table_name, index_name, is_unique, sql
    FROM duckdb_indexes()
    WHERE database_name = current_database() AND schema_name IN ({placeholders})
    ORDER BY schema_name, table_name, index_name
`;

export const DECIMAL_RE = /^DECIMAL\((\d+),\s*(\d+)\)$/;

/** Introspection reader for a DuckDB database file (see the module header). */
export class DuckdbReader extends BaseReader {
    constructor({connectionParams = null} = {}) {
        super({connectionParams});
        this.conn = null;
    }

    get dbname() {
        return this.connectionParams['dbname'];
    }

    /** Open the database file; a missing file raises NonExistingDbException. */
    async connect() {
        const {DuckDBInstance} = await import('@duckdb/node-api'); // optional dependency (duckdb extra)

        if (!existsSync(this.dbname)) throw new NonExistingDbException(this.dbname);
        try {
            this.conn = await (await DuckDBInstance.fromCache(this.dbname)).connect();
        } catch (error) {
            // Maps to except duckdb.Error: @duckdb/node-api has no own error class.
            throw new SqlConnectionException(this.dbname, {originalError: error});
        }
    }

    async close() {
        if (this.conn !== null) this.conn.closeSync();
        this.conn = null;
    }

    /** Maps to _fetch: run sql with one ? placeholder per schema and return all rows. */
    async fetch(sql, schemas) {
        schemas = [...schemas];
        const placeholders = schemas.map(() => '?').join(', ');
        return (await this.conn.runAndReadAll(sql.replaceAll('{placeholders}', placeholders), schemas)).getRowsJS();
    }

    /** Return [dtype, size] for a DuckDB data_type text. */
    static reverseType(dataType) {
        const match = DECIMAL_RE.exec(dataType);
        if (match) return ['N', `${match[1]},${match[2]}`];
        return [get(DUCKDB_TYPES_DICT, dataType, 'T'), null];
    }

    async fetchBaseStructure(schemas) {
        const columns = [];
        for (const row of await this.fetch(COLUMNS_SQL, schemas)) {
            let [schemaName, tableName, columnName, dataType, isNullable,
                columnDefault, comment, tableComment] = row;
            const col = {
                '_pg_schema_name': schemaName,
                '_pg_table_name': tableName,
                'name': columnName,
                '_pg_is_nullable': isNullable || columnName === null ? 'YES' : 'NO',
            };
            if (columnName !== null) {
                let [dtype, size] = this.constructor.reverseType(dataType);
                if (dtype === 'L' && columnDefault === serialDefault(schemaName, tableName, columnName))
                    [dtype, columnDefault] = ['serial', null];
                Object.assign(col, {'dtype': dtype, 'sqldefault': columnDefault, 'comment': comment,
                    '_pg_table_comment': tableComment});
                if (size !== null) col['size'] = size;
            }
            columns.push(col);
        }
        return columns;
    }

    async fetchConstraints(schemas) {
        // Maps to defaultdict(lambda: defaultdict(dict)) keyed by (schema_name, table_name):
        // a Map keyed by tupleKey, with the inner defaultdict created explicitly.
        const constraints = new Map();
        for (const row of await this.fetch(CONSTRAINTS_SQL, schemas)) {
            const [schemaName, tableName, constraintType, constraintName,
                columns, referencedTable, referencedColumns] = row;
            const key = tupleKey(schemaName, tableName);
            if (!constraints.has(key)) constraints.set(key, defaultdict(() => ({})));
            const tableConstraints = constraints.get(key);
            if (constraintType === 'PRIMARY KEY') {
                tableConstraints['PRIMARY KEY'] = {
                    'constraint_name': constraintName, 'constraint_type': 'PRIMARY KEY',
                    'columns': [...columns],
                };
            } else if (constraintType === 'UNIQUE') {
                tableConstraints['UNIQUE'][constraintName] = {
                    'constraint_name': constraintName, 'constraint_type': 'UNIQUE',
                    'columns': [...columns],
                };
            } else {
                tableConstraints['FOREIGN KEY'][constraintName] = {
                    'constraint_name': constraintName,
                    'constraint_type': 'FOREIGN KEY',
                    'columns': [...columns],
                    'related_schema': schemaName,
                    'related_table': referencedTable,
                    'related_columns': [...referencedColumns],
                    'on_update': 'NO ACTION',
                    'on_delete': 'NO ACTION',
                    'deferrable': false,
                    'initially_deferred': false,
                };
            }
        }
        return constraints;
    }

    /** Return the ordered {column: sort_order} map from a CREATE INDEX text. */
    static indexColumns(indexSql) {
        const body = indexSql.slice(indexSql.indexOf('(', indexSql.toUpperCase().indexOf(' ON ')) + 1,
            indexSql.lastIndexOf(')'));
        const columns = {};
        for (let part of body.split(',')) {
            // Maps to part.strip().rsplit(None, 1).
            const stripped = part.trim();
            const split = /^(.*\S)\s+(\S+)$/s.exec(stripped);
            const words = split ? [split[1], split[2]] : (stripped ? [stripped] : []);
            let order = null;
            if (words.length === 2 && ['ASC', 'DESC'].includes(words[1].toUpperCase())) {
                order = words[1].toUpperCase() === 'DESC' ? 'DESC' : null;
                part = words[0];
            }
            let name = part.trim();
            if (name.startsWith('"') && name.endsWith('"')) name = name.slice(1, -1).replaceAll('""', '"');
            columns[name] = order;
        }
        return columns;
    }

    async fetchIndexes(schemas) {
        // Maps to defaultdict(dict) keyed by (schema_name, table_name): a Map keyed by tupleKey.
        const indexes = new Map();
        for (const [schemaName, tableName, indexName, isUnique, sql] of await this.fetch(INDEXES_SQL, schemas)) {
            const key = tupleKey(schemaName, tableName);
            if (!indexes.has(key)) indexes.set(key, {});
            indexes.get(key)[indexName] = {
                'unique': Boolean(isUnique),
                'columns': this.constructor.indexColumns(sql),
                'constraint_type': null,
                'where': null,
            };
        }
        return indexes;
    }

    async fetchExtensions() {
        return {};
    }

    async fetchEventTriggers() {
        return {};
    }

    /** Return True if the column contains only NULL values. */
    async isEmptyColumn(schemaName, tableName, columnName) {
        const sql = (`SELECT count(*) = 0 FROM ${this.quoteIdentifier(schemaName)}.` +
            `${this.quoteIdentifier(tableName)} WHERE ${this.quoteIdentifier(columnName)} IS NOT NULL`);
        try {
            await this.connect();
            return Boolean((await this.conn.runAndReadAll(sql)).getRowsJS()[0][0]);
        } finally {
            await this.close();
        }
    }
}
