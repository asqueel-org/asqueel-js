// Translation of asqueel-migration src/asqueel_migration/database.py (tag v0.4.0).
//
// Provides the Database and BaseAdapter classes that define the this.db /
// this.db.adapter interface of the migration modules (command-builder,
// executor, readers, migrator).
//
// Concrete adapters give SQL generation to a BaseWriter, introspection to a
// BaseReader, and run SQL through their database driver. Database facades
// give connection settings and schema selection. They do not depend on an
// ORM or an application server.
//
// Python ABC and @abstractmethod: each abstract method throws an Error.
// JavaScript does not refuse to create an instance of the class.

/** Maps to the body of a Python @abstractmethod: the subclass must override it. */
function abstract(instance, name) {
    return new Error(`${instance.constructor.name}.${name} is abstract`);
}

/**
 * Abstract adapter with the interface that the migration modules use.
 *
 * Subclasses (for example DuckdbAdapter) connect each method to the reader
 * or writer of their dialect.
 */
export class BaseAdapter {
    // Python: TYPE_CONVERSIONS: dict[tuple[str, str], str | bool | None] = {}.
    // A dict keyed by a tuple: a Map keyed by tupleKey(oldDtype, newDtype).
    static TYPE_CONVERSIONS = new Map();
    // Directional adoption pairs (actual, desired): the existing storage
    // already satisfies the model, so keep it without conversion DDL.
    // Python: frozenset of tuples: a Set of tupleKey(actual, desired).
    static TYPE_COMPATIBILITY = new Set();
    // Python: supports_atomic_ddl = False (class attribute).
    static supportsAtomicDdl = false;

    // -- SQL generation (given to the writer) ---------------------------------

    createDbSql(dbname, {encoding = 'UNICODE'} = {}) {
        throw abstract(this, 'createDbSql');
    }

    createSchemaSql(schemaName) {
        throw abstract(this, 'createSchemaSql');
    }

    columnSqlType(dtype, {size = null} = {}) {
        throw abstract(this, 'columnSqlType');
    }

    columnSqlDefinition(columnName, dtype, {size = null, notnull = false, default: defaultValue = null,
        extraSql = null, generatedExpression = null} = {}) {
        throw abstract(this, 'columnSqlDefinition');
    }

    adaptSqlName(name) {
        throw abstract(this, 'adaptSqlName');
    }

    structConstraintSql(constraintName, constraintType, {columns = null, checkClause = null, ...kwargs} = {}) {
        throw abstract(this, 'structConstraintSql');
    }

    structForeignKeySql(fkName, columns, relatedTable, relatedSchema, relatedColumns,
        {onDelete = null, onUpdate = null, deferrable = false, initiallyDeferred = false} = {}) {
        throw abstract(this, 'structForeignKeySql');
    }

    structCreateIndexSql(schemaName, tableName, columns, {indexName = null, unique = false, method = null,
        withOptions = null, tablespace = null, where = null} = {}) {
        throw abstract(this, 'structCreateIndexSql');
    }

    structDropIndexSql(schemaName, tableName, indexName) {
        return this.writer.dropIndexSql(schemaName, tableName, indexName);
    }

    structRenameIndexSql(schemaName, tableName, oldName, newName) {
        return this.writer.renameIndexSql(schemaName, tableName, oldName, newName);
    }

    structCreateExtensionSql(extensionName) {
        throw abstract(this, 'structCreateExtensionSql');
    }

    structCommentOnColumnSql(schemaName, tableName, columnName, comment) {
        throw abstract(this, 'structCommentOnColumnSql');
    }

    structCommentOnTableSql(schemaName, tableName, comment) {
        throw abstract(this, 'structCommentOnTableSql');
    }

    structDropTablePkeySql(schemaName, tableName) {
        throw abstract(this, 'structDropTablePkeySql');
    }

    structAddTablePkeySql(schemaName, tableName, pkeys) {
        throw abstract(this, 'structAddTablePkeySql');
    }

    structAlterColumnSql(columnName, newSqlType, {...kwargs} = {}) {
        throw abstract(this, 'structAlterColumnSql');
    }

    structAlterColumnWithConversionSql(columnName, newSqlType, conversionExpression, {...kwargs} = {}) {
        throw abstract(this, 'structAlterColumnWithConversionSql');
    }

    structAddNotNullSql(columnName, {...kwargs} = {}) {
        throw abstract(this, 'structAddNotNullSql');
    }

    structDropNotNullSql(columnName, {...kwargs} = {}) {
        throw abstract(this, 'structDropNotNullSql');
    }

    structDropConstraintSql(constraintName, {...kwargs} = {}) {
        throw abstract(this, 'structDropConstraintSql');
    }

    structAddColumnSql(columnDefinition) {
        throw abstract(this, 'structAddColumnSql');
    }

    structAlterTableCommands(schemaName, tableName, columnFragments) {
        throw abstract(this, 'structAlterTableCommands');
    }

    async structIsEmptyColumn(schemaName, tableName, columnName) {
        return await this.reader.isEmptyColumn(schemaName, tableName, columnName);
    }

    /** Return why the dialect cannot change the type of this column, or null. */
    async conversionRefusal(schemaName, tableName, columnName) {
        return null;
    }

    /**
     * Return the index that the dialect created for a foreign key, or null.
     *
     * The migration drops that index with the foreign key.
     */
    async foreignKeyIndex(schemaName, tableName, constraintName) {
        return null;
    }

    /** Return the introspection reader (BaseReader) of this dialect. */
    get reader() {
        throw abstract(this, 'reader');
    }

    /** Return the capability Set of the dialect (see BaseWriter.CAPABILITIES). */
    get capabilities() {
        throw abstract(this, 'capabilities');
    }

    // -- Execution (given to the reader/connection) ---------------------------

    async execute(sql, {autoCommit = false, manager = false} = {}) {
        throw abstract(this, 'execute');
    }

    async connect() {
        throw abstract(this, 'connect');
    }
}

/**
 * Abstract database object with the this.db interface.
 *
 * Gives access to the adapter and to the database-level queries that the
 * migrator and the database readers use.
 */
export class Database {
    /** Return the database adapter instance. */
    get adapter() {
        throw abstract(this, 'adapter');
    }

    getDbname() {
        throw abstract(this, 'getDbname');
    }

    // Python: execute(self, sql) returns a cursor. JS: async, it resolves to
    // an object with sync fetchone() / fetchall() (rows as arrays).
    async execute(sql) {
        throw abstract(this, 'execute');
    }

    getApplicationSchemas() {
        throw abstract(this, 'getApplicationSchemas');
    }

    readOnlySchemas() {
        throw abstract(this, 'readOnlySchemas');
    }

    getTenantSchemas() {
        throw abstract(this, 'getTenantSchemas');
    }
}
