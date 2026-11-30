// Translation of asqueel-migration src/asqueel_migration/migrator.py (tag v0.4.0).
//
// SqlMigrator is the main entry point of the migration system. It composes
// the three mixins of the migration phases:
// - DiffMixin (diff-engine.js): desired vs current schema comparison
// - CommandBuilderMixin (command-builder.js): SQL generation
// - ExecutorMixin (executor.js): assembly and execution
//
// Flow:
//   constructor()              snapshot of the normalized structure
//   prepareStructures()        extractOrm(), applyCapabilities(), extractSql()
//   prepareMigrationCommands() dictDifferChanges() -> handlers -> this.commands
//   getChanges()               sqlCommandsForTable() -> assembled SQL
//   applyChanges()             db.adapter.execute()
//
// Parameters:
// - structure: normalized object or JSON document of the desired schema,
//   with the extensions in root.extensions.
// - extensions: legacy parameter; this list alone adds no extension.
// - ignoreConstraintName (default true): ignore differences in constraint
//   and index names.
// - excludeReadOnly (default true): exclude read-only schemas from
//   introspection. Command generation always skips those schemas.
// - removeDisabled (default true): skip removal events.
// - force (default false): accept type conversions that lose values. Each
//   lost value becomes NULL.
// - backup (default false, implies force): keep the original values of a
//   column with lost values in a backup column.

import {CommandBuilderMixin} from './command-builder.js';
import {DiffMixin} from './diff-engine.js';
import {NonExistingDbException, SqlMigrationError} from './exceptions.js';
import {ExecutorMixin} from './executor.js';
import {deepcopy, equal, get, pop, setdefault, truthy, tupleKey} from './python.js';
import {conversionPlan} from '../sqlite-conversion.js';
import {nestedDefaultdict, uniqueIndexColumn} from './structures.js';
import {StructureValidator} from './validation.js';

/**
 * Main SQL migration orchestrator.
 *
 * Coordinates the supplied structures, database introspection, comparison,
 * SQL command generation and execution.
 *
 * Python: class SqlMigrator(DiffMixin, CommandBuilderMixin, ExecutorMixin).
 */
export class SqlMigrator extends DiffMixin(CommandBuilderMixin(ExecutorMixin(class {}))) {
    // Python: self._source_structure and self._orm_structure. The leading _
    // is dropped by the naming rule, and ormStructure is the property name,
    // so they are private fields here.
    #sourceStructure;
    #ormStructure;

    /**
     * @param db Database facade with an adapter and connection/schema settings.
     * @param options extensions, ignoreConstraintName, excludeReadOnly,
     *     removeDisabled, force, backup, structure (see the module header).
     */
    constructor(db, {
        extensions = null,
        ignoreConstraintName = true,
        excludeReadOnly = true,
        removeDisabled = true,
        force = false,
        backup = false,
        structure = null,
    } = {}) {
        super();
        this.db = db;
        this.extensions = extensions ? extensions.split(',') : [];
        this.commands = {};
        this.sqlCommands = {
            'db_creation': null,
            'build_commands': null,
            'extensions_commands': null,
        };
        this.excludeReadOnly = excludeReadOnly;
        this.removeDisabled = removeDisabled;
        this.ignoreConstraintName = ignoreConstraintName;
        this.force = force || backup;  // backup implies force
        this.backup = backup;
        this.ormStructure = {};
        this.warnings = [];
        this.skipped = [];
        if (structure !== null) {
            this.ormStructure = new StructureValidator().validate(this.constructor.decodeStructure(structure));
        }
    }

    /** Python: _decode_structure. A string is parsed as JSON; the result must be an object (Python dict). */
    static decodeStructure(value) {
        if (typeof value === 'string') {
            value = JSON.parse(value);
        }
        if (value === null || typeof value !== 'object' || Array.isArray(value)) {
            throw new TypeError('structure must be a dict or a JSON document containing an object');
        }
        return value;
    }

    /**
     * Current working structure; assign a new input to replace the source.
     *
     * Assignment accepts an object or serialized JSON and takes an independent
     * snapshot. Preparation always starts from that snapshot, before dialect
     * filtering. A change to this working view does not update the source.
     */
    get ormStructure() {
        return this.#ormStructure;
    }

    set ormStructure(value) {
        this.#sourceStructure = deepcopy(this.constructor.decodeStructure(value));
        this.#ormStructure = deepcopy(this.#sourceStructure);
        this.commands = {};
        this.sqlCommands = {};
    }

    /**
     * Prepare migration commands by comparison of ORM and DB.
     *
     * 1. Calls prepareStructures() to copy the desired schema and read the DB.
     * 2. Sets this.commands to a nested defaultdict.
     * 3. Iterates over the diff events (DiffMixin).
     * 4. For each event, calls the handler (CommandBuilderMixin) that fills
     *    this.commands.
     *
     * 'removed' events are skipped if removeDisabled is true. Entities in
     * read-only schemas are ignored.
     */
    async prepareMigrationCommands() {
        this.plannedBackups = {};
        this.appliedBackups = {};
        await this.prepareStructures();
        this.commands = nestedDefaultdict();
        this.sqlCommands = {};
        // kw is the handler argument: {item, changedAttribute, oldvalue, newvalue, entity, entityName}.
        for (const [evt, kw] of this.dictDifferChanges()) {
            if (evt === 'removed' && this.removeDisabled) {
                continue;
            }
            const item = kw['item'];
            if (this.readOnlySchemas.includes(get(item, 'schema_name'))) {
                continue;
            }
            // Python: getattr(self, f'{evt}_{kw["entity"]}', self.missing_handler_cb).
            // The Python method name is converted to camelCase ('added_event_trigger' -> 'addedEventTrigger').
            const handlerName = `${evt}_${kw['entity']}`.replace(/_([a-z0-9])/g, (_, ch) => ch.toUpperCase());
            const handler = handlerName in this ? this[handlerName] : this.missingHandlerCb;
            await handler.call(this, kw);
        }
        await this.planTableRemovals();

        // Collect every changed column before rebuilding a table once.
        if (this.db.adapter.capabilities.has('lossless_column_conversion')) {
            for (const [schema, entry] of Object.entries(get(get(this.commands, 'db', {}), 'schemas', {}))) {
                for (const [table, commands] of Object.entries(get(entry, 'tables', {}))) {
                    const changes = get(commands, 'sqlite_conversions');
                    if (!truthy(changes)) {
                        continue;
                    }
                    const desired = this.ormStructure['root']['schemas'][schema]['tables'][table]['columns'];
                    // Python passes self.db (Database.execute(sql, params)). JS conversionPlan calls
                    // db.query(sql, params) and returns row objects: this branch runs only on SQLite,
                    // which this JS engine does not serve yet. Python iterates desired (a dict) for
                    // its names; JS conversionPlan takes an array of names. losses is a Map.
                    const [statements, losses, problem] = await conversionPlan(
                        this.db, schema, table, Object.values(changes), Object.keys(desired),
                        {force: this.force, backup: this.backup});
                    for (const [column, count] of (this.backup ? losses.entries() : [])) {
                        const old = this.sqlStructure['root']['schemas'][schema]['tables'][table]['columns'][column];
                        this.plannedBackups[`${schema}.${table}.${column}`] = {
                            'conversion': `${old['attributes']['dtype']} -> ${desired[column]['attributes']['dtype']}`,
                            'lost_values': count, 'backup_column': `${column}_bck`,
                            'message': `${count} value(s) preserved in ${column}_bck`,
                        };
                    }
                    if (problem) {
                        this.recordSkipped('lossless_column_conversion',
                            `${schema}.${table} (${Object.keys(changes).join(', ')}): ${problem}`);
                    } else {
                        // Python: commands.setdefault('pre_commands', [])[:0] = statements.
                        setdefault(commands, 'pre_commands', []).splice(0, 0, ...statements);
                    }
                }
            }
        }
    }

    /**
     * Prepare the desired working copy and read the database structure.
     *
     * Schemas: applicationSchemas (managed by the application),
     * readOnlySchemas (excluded if excludeReadOnly is true), tenantSchemas.
     * Restores the supplied structure, removes unsupported capabilities and
     * reads the selected schemas through the reader of the adapter.
     */
    async prepareStructures() {
        this.warnings = [];
        this.skipped = [];
        this.applicationSchemas = this.db.getApplicationSchemas();
        this.readOnlySchemas = this.db.readOnlySchemas();
        if (this.excludeReadOnly) {
            this.applicationSchemas = this.applicationSchemas.filter(
                schema => !this.readOnlySchemas.includes(schema)
            );
        }
        try {
            this.tenantSchemas = this.db.getTenantSchemas();
        } catch (error) {
            if (!(error instanceof NonExistingDbException)) throw error;
            this.tenantSchemas = [];
        }
        this.extractOrm();
        this.applyCapabilities();
        await this.extractSql({
            schemas: [...this.applicationSchemas, ...this.tenantSchemas],
        });
    }

    /**
     * Restore a fresh working copy of the source that the caller supplied.
     *
     * Dialect filtering changes only this working copy. The version envelope
     * never enters the diff.
     */
    extractOrm() {
        this.#ormStructure = deepcopy(this.#sourceStructure);
        pop(this.#ormStructure, 'format_version', null);
    }

    /**
     * Remove from ormStructure what the target dialect cannot represent.
     *
     * This occurs before the diff: an attribute that the dialect cannot store
     * never appears on the DB side, so it would give a permanent false diff.
     * Each removal adds a warning to this.warnings.
     */
    applyCapabilities() {
        const caps = this.db.adapter.capabilities;
        const root = get(this.ormStructure, 'root');
        if (!truthy(root)) {
            return;
        }
        for (const entityKind of ['extensions', 'event_triggers']) {
            if (!caps.has(entityKind) && truthy(get(root, entityKind))) {
                // Python: ', '.join(root[entity_kind]) joins the dict keys.
                const names = Object.keys(root[entityKind]).join(', ');
                root[entityKind] = {};
                this.recordSkipped(entityKind, names, {action: 'ignored'});
            }
        }
        for (const [schemaName, schema] of Object.entries(get(root, 'schemas', {}))) {
            for (const [tableName, table] of Object.entries(get(schema, 'tables', {}))) {
                this.applyTableCapabilities(
                    caps, `${schemaName}.${tableName}`, table
                );
            }
        }
    }

    /** Remove unsupported attributes from one table of the ormStructure. */
    applyTableCapabilities(caps, tablepath, table) {
        const writer = this.db.adapter.writer;
        // Python reads the class attributes writer.TEXT_SIZE_STORED and writer.DEFAULT_NUMERIC_SIZE.
        for (const column of Object.values(get(table, 'columns', {}))) {
            const attributes = column['attributes'];
            if (!writer.constructor.TEXT_SIZE_STORED
                && ['A', 'C', 'P', 'T', 'X', 'Z'].includes(get(attributes, 'dtype'))) {
                // The dialect stores every text column as one type without length.
                attributes['dtype'] = 'T';
                pop(attributes, 'size', null);
            }
            if (writer.constructor.DEFAULT_NUMERIC_SIZE && get(attributes, 'dtype') === 'N' && !get(attributes, 'size')) {
                attributes['size'] = writer.constructor.DEFAULT_NUMERIC_SIZE;
            }
        }
        if (!caps.has('serial4')) {
            for (const [columnName, column] of Object.entries(get(table, 'columns', {}))) {
                if (get(column['attributes'], 'dtype') === 'serial4') {
                    throw new SqlMigrationError(
                        `serial4 is supported only by PostgreSQL: ${tablepath}.${columnName}`
                    );
                }
            }
        }
        if (!caps.has('foreign_keys') && truthy(get(table, 'relations'))) {
            const names = Object.keys(table['relations']).join(', ');
            table['relations'] = {};
            this.recordSkipped('foreign_keys', `relations on ${tablepath} (${names})`, {action: 'ignored'});
        }
        if (caps.has('inline_foreign_keys')) {
            for (const [name, relation] of Object.entries(get(table, 'relations', {}))) {
                if (relation['attributes']['related_schema'] !== relation['schema_name']) {
                    delete table['relations'][name];
                    this.recordSkipped(
                        'cross_schema_foreign_keys', `relation on ${tablepath} (${name})`, {action: 'ignored'}
                    );
                }
            }
        }
        if (!caps.has('table_constraints') && truthy(get(table, 'constraints'))) {
            const unsupportedNames = Object.entries(table['constraints'])
                .filter(([, constraint]) => !(caps.has('unique_constraints')
                    && constraint['attributes']['constraint_type'] === 'UNIQUE'))
                .map(([name]) => name);
            if (truthy(unsupportedNames)) {
                for (const name of unsupportedNames) {
                    delete table['constraints'][name];
                }
                const names = unsupportedNames.join(', ');
                this.recordSkipped('table_constraints', `constraints on ${tablepath} (${names})`, {action: 'ignored'});
            }
        }
        if (!caps.has('comments')) {
            if (pop(table['attributes'], 'comment', null)) {
                this.recordSkipped('comments', `comment on ${tablepath}`, {action: 'ignored'});
            }
            for (const [columnName, column] of Object.entries(get(table, 'columns', {}))) {
                if (pop(column['attributes'], 'comment', null)) {
                    this.recordSkipped('comments', `comment on ${tablepath}.${columnName}`, {action: 'ignored'});
                }
            }
        }
        if (!caps.has('fk_deferrable')) {
            for (const [relationName, relation] of Object.entries(get(table, 'relations', {}))) {
                for (const key of ['deferrable', 'initially_deferred']) {
                    if (pop(relation['attributes'], key, null)) {
                        this.recordSkipped(
                            'fk_deferrable', `'${key}' on ${tablepath} relation ${relationName}`, {action: 'ignored'}
                        );
                    }
                }
            }
        }
        const indexCapabilities = [
            ['index_where', 'where'], ['index_method', 'method'],
            ['index_tablespace', 'tablespace'],
            ['index_with_options', 'with_options'],
        ];
        for (const [capability, attribute] of indexCapabilities) {
            if (caps.has(capability)) {
                continue;
            }
            for (const [indexName, index] of Object.entries(get(table, 'indexes', {}))) {
                if (pop(index['attributes'], attribute, null)) {
                    this.recordSkipped(
                        capability, `'${attribute}' on ${tablepath} index ${indexName}`, {action: 'ignored'}
                    );
                }
            }
        }
    }

    /**
     * Read the JSON structure from the actual database.
     *
     * @param options.schemas List of schemas to read.
     */
    async extractSql({schemas = null} = {}) {
        const reader = this.db.adapter.reader;
        this.sqlStructure = await reader.getJsonStruct(this.db.getDbname(), {schemas: schemas});
        this.columnUniqueObjects = deepcopy(reader.columnUniqueObjects);
        this.matchExplicitUniqueIndexes(reader);
    }

    /**
     * Keep authored index declarations distinct from column unique=True.
     *
     * The legacy column rule must not discard the name, order or options of
     * explicit indexes. Restore those objects for the ordinary index diff.
     * Python: _match_explicit_unique_indexes. reader.columnUniqueIndexes and
     * this.columnUniqueObjects are dicts keyed by a tuple: Maps keyed by tupleKey.
     */
    matchExplicitUniqueIndexes(reader) {
        for (const [schemaName, schema] of Object.entries(get(get(this.ormStructure, 'root', {}), 'schemas', {}))) {
            for (const [tableName, table] of Object.entries(get(schema, 'tables', {}))) {
                for (const [indexKey, index] of Object.entries(get(table, 'indexes', {}))) {
                    const column = uniqueIndexColumn(index['attributes'], get(table['attributes'], 'pkeys'));
                    const key = tupleKey(schemaName, tableName, column);
                    const candidates = reader.columnUniqueIndexes.get(key) ?? [];
                    if (!truthy(candidates)) {
                        continue;
                    }
                    const desiredName = get(index['attributes'], 'index_name');
                    const existing = candidates.find(
                        candidate => candidate['attributes']['index_name'] === desiredName
                    ) ?? candidates[0];
                    const actual = this.sqlStructure['root']['schemas'][schemaName]['tables'][tableName];
                    actual['indexes'][indexKey] = deepcopy(existing);
                    const name = existing['attributes']['index_name'];
                    // Python: self.column_unique_objects[key].remove(('index', name)).
                    const objects = this.columnUniqueObjects.get(key);
                    const position = objects.findIndex(object => equal(object, ['index', name]));
                    if (position < 0) throw new Error('list.remove(x): x not in list');
                    objects.splice(position, 1);
                    if (!truthy(this.columnUniqueObjects.get(key))
                            && !get(table['columns'][column]['attributes'], 'unique')) {
                        pop(actual['columns'][column]['attributes'], 'unique', null);
                    }
                }
            }
        }
    }

    /** Reset the SQL structure read from the database. */
    clearSql() {
        this.sqlStructure = {};
    }

    /** Reset the ORM structure. */
    clearOrm() {
        this.ormStructure = {};
    }

    /** Reset the DB creation commands to force their regeneration. */
    clearCommands() {
        pop(this.commands, 'db', null);
    }
}
