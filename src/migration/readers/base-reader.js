// Translation of asqueel_migration/readers/base_reader.py (asqueel-migration tag v0.4.0).
//
// Single home of database introspection. The concrete template method
// getJsonStruct drives a per-dialect fetch phase and a dialect-agnostic
// process phase. Both produce the normalized JSON structure of structures.js.
// Concrete readers implement only the per-dialect connect/close, fetch* and
// isEmptyColumn hooks.

import {quoteIdentifier} from '../sql.js';
import {NonExistingDbException} from '../exceptions.js';
import {
    COL_JSON_KEYS,
    cleanAttributes,
    nestedDefaultdict,
    newColumnItem,
    newConstraintItem,
    newEventTriggerItem,
    newExtensionItem,
    newIndexItem,
    newRelationItem,
    newSchemaItem,
    newStructureRoot,
    newTableItem,
    uniqueIndexColumn,
} from '../structures.js';
import {get, pop, truthy, tupleKey} from '../python.js';

// Python ABC and @abstractmethod: each abstract method throws an Error, as in database.js.
// JavaScript does not refuse to create an instance of the class.

/** Maps to the body of a Python @abstractmethod: the subclass must override it. */
function abstract(instance, name) {
    return new Error(`${instance.constructor.name}.${name} is abstract`);
}

/** Base interface for database introspection readers (Python ABC). */
export class BaseReader {
    static colJsonKeys = COL_JSON_KEYS;
    /** True when fetchBaseStructure reads generated_expression; such a reader also implements sameGeneratedExpression. */
    static readsGeneratedExpressions = false;

    /** Maps to quote_identifier = staticmethod(quote_identifier). */
    static quoteIdentifier(name) {
        return quoteIdentifier(name);
    }

    // Instance getters: Python reads these class attributes through self.X.
    get colJsonKeys() { return this.constructor.colJsonKeys; }
    get readsGeneratedExpressions() { return this.constructor.readsGeneratedExpressions; }
    get quoteIdentifier() { return this.constructor.quoteIdentifier; }

    constructor({connectionParams = null} = {}) {
        this.connectionParams = connectionParams;
        // Maps to dicts keyed by (schema_name, table_name, column_name) tuples: Map keyed by tupleKey.
        this.columnUniqueObjects = new Map();
        this.columnUniqueIndexes = new Map();
    }

    /**
     * Read the database structure and return the normalized JSON.
     * Return {} if the database does not exist. A SqlConnectionException propagates to the caller.
     */
    async getJsonStruct(dbname, {schemas = null} = {}) {
        this.jsonStructure = newStructureRoot(dbname);
        this.columnUniqueObjects = new Map();
        this.columnUniqueIndexes = new Map();
        this.jsonMeta = nestedDefaultdict();
        this.jsonSchemas = this.jsonStructure['root']['schemas'];
        const fetched = {};
        try {
            await this.connect();
            if (truthy(schemas)) {
                fetched['base_structure'] = await this.fetchBaseStructure(schemas);
                fetched['constraints'] = await this.fetchConstraints(schemas);
                fetched['indexes'] = await this.fetchIndexes(schemas);
                fetched['extensions'] = await this.fetchExtensions();
                fetched['event_triggers'] = await this.fetchEventTriggers();
            }
        } catch (error) {
            if (!(error instanceof NonExistingDbException)) throw error;
            return {};
        } finally {
            await this.close();
        }
        for (const [key, data] of Object.entries(fetched)) {
            // Maps to getattr(self, f'process_{key}'): the method name is the camelCase of process_{key}.
            const methodName = `process_${key}`.replace(/_([a-z])/g, (match, letter) => letter.toUpperCase());
            this[methodName](data, {schemas});
        }
        return this.jsonStructure;
    }

    // -- Per-dialect hooks ----------------------------------------------------

    /** Open the database connection used for introspection. */
    async connect() {
        throw abstract(this, 'connect');
    }

    /** Close the database connection if open. */
    async close() {
        throw abstract(this, 'close');
    }

    /** Return schema/table/column rows in the format that processBaseStructure reads. */
    async fetchBaseStructure(schemas) {
        throw abstract(this, 'fetchBaseStructure');
    }

    /** Return constraint rows in the format that processConstraints reads. */
    async fetchConstraints(schemas) {
        throw abstract(this, 'fetchConstraints');
    }

    /** Return index rows in the format that processIndexes reads. */
    async fetchIndexes(schemas) {
        throw abstract(this, 'fetchIndexes');
    }

    /** Return extension rows in the format that processExtensions reads. */
    async fetchExtensions() {
        throw abstract(this, 'fetchExtensions');
    }

    /** Return event-trigger rows in the format that processEventTriggers reads. */
    async fetchEventTriggers() {
        throw abstract(this, 'fetchEventTriggers');
    }

    /** Return True if the column contains no non-NULL values. */
    async isEmptyColumn(schemaName, tableName, columnName) {
        throw abstract(this, 'isEmptyColumn');
    }

    // -- Shared processing ----------------------------------------------------

    /**
     * Process base information: schemas, tables and columns.
     * Schemas present in schemas but empty in the DB are removed.
     */
    processBaseStructure(baseStructure, {schemas = null} = {}) {
        // Pre-initialize all schemas to None to track empty ones
        for (const schemaName of schemas) this.jsonSchemas[schemaName] = null;

        for (const c of baseStructure) {
            const schemaName = pop(c, '_pg_schema_name');
            const tableName = pop(c, '_pg_table_name');
            const isNullable = pop(c, '_pg_is_nullable');
            const columnName = pop(c, 'name');
            const tableComment = pop(c, '_pg_table_comment', null);
            const colattr = Object.fromEntries(Object.entries(c)
                .filter(([k, v]) => this.colJsonKeys.includes(k) && v !== null));
            if (!truthy(this.jsonSchemas[schemaName])) this.jsonSchemas[schemaName] = newSchemaItem(schemaName);
            if (tableName && !Object.hasOwn(this.jsonSchemas[schemaName]['tables'], tableName)) {
                this.jsonSchemas[schemaName]['tables'][tableName] = (
                    newTableItem(schemaName, tableName)
                );
            }
            if (tableName && tableComment) {
                this.jsonSchemas[schemaName]['tables'][tableName][
                    'attributes']['comment'] = tableComment;
            }
            if (columnName) {
                if (isNullable === 'NO') colattr['notnull'] = true;
                const colItem = newColumnItem(
                    schemaName, tableName, columnName, {attributes: colattr},
                );
                this.jsonSchemas[schemaName]['tables'][tableName]['columns'][columnName] = colItem;
            }
        }

        // Remove schemas that exist in the list but are empty in the DB
        for (const schemaName of schemas) {
            if (!truthy(this.jsonSchemas[schemaName])) pop(this.jsonSchemas, schemaName);
        }
    }

    /**
     * Process all constraints extracted from the database.
     * PRIMARY KEY sets pkeys; single-column UNIQUE becomes a column attribute,
     * multi-column UNIQUE stays a constraint; FOREIGN KEY goes to processTableRelations;
     * CHECK becomes a named constraint.
     */
    processConstraints(constraintsDict, {schemas = null} = {}) {
        // Maps to a dict keyed by (schema_name, table_name): Map keyed by tupleKey.
        for (const [tablepath, constraintsByType] of constraintsDict) {
            const [schemaName, tableName] = JSON.parse(tablepath);
            const d = {...constraintsByType};
            const tableJson = this.jsonSchemas[schemaName]['tables'][tableName];

            // PRIMARY KEY: set pkeys and mark columns as auto-notnull
            const primaryKeyConst = pop(d, 'PRIMARY KEY', {});
            if (truthy(primaryKeyConst)) {
                const pkeys = primaryKeyConst['columns'];
                tableJson['attributes']['pkeys'] = pkeys.join(',');
                for (const col of pkeys) tableJson['columns'][col]['attributes']['notnull'] = '_auto_';
            }

            // UNIQUE: single column -> attribute, multi-column -> constraint
            const unique = pop(d, 'UNIQUE', {});
            const multipleUnique = {...unique};
            for (const [k, v] of Object.entries(unique)) {
                const columns = v['columns'];
                if (columns.length === 1) {
                    // UNIQUE on single column that coincides with pkey -> ignored
                    if (columns[0] === tableJson['attributes']['pkeys']) continue;
                    // UNIQUE on single column -> column attribute
                    pop(multipleUnique, k);
                    this.markColumnUnique(tableJson, columns[0], 'constraint', k);
                }
            }

            // FOREIGN KEY -> delegate to processTableRelations
            this.processTableRelations(
                schemaName, tableName, pop(d, 'FOREIGN KEY', {}),
            );

            // CHECK: name-keyed, clause-based constraints
            for (const [checkName, checkConst] of Object.entries(pop(d, 'CHECK', {}))) {
                const constItem = newConstraintItem(
                    schemaName, tableName, null, 'CHECK',
                    {constraintName: checkName, checkClause: get(checkConst, 'check_clause')},
                );
                tableJson['constraints'][constItem['entity_name']] = constItem;
            }

            // Multi-column UNIQUE -> separate constraint
            for (const multipleUniqueConst of Object.values(multipleUnique)) {
                const constItem = newConstraintItem(
                    schemaName, tableName,
                    multipleUniqueConst['columns'], 'UNIQUE',
                    {constraintName: multipleUniqueConst['constraint_name']},
                );
                tableJson['constraints'][constItem['entity_name']] = constItem;
            }
        }
    }

    /** Process the foreign keys of a table: one relation item with hashed name for each FK. */
    processTableRelations(schemaName, tableName, foreignKeysDict) {
        const relations = this.jsonSchemas[schemaName]['tables'][tableName]['relations'];
        for (const entityAttributes of Object.values(foreignKeysDict)) {
            const constraintName = pop(entityAttributes, 'constraint_name', null);
            const relationItem = newRelationItem(
                schemaName, tableName, entityAttributes['columns'],
                {attributes: entityAttributes, constraintName},
            );
            relations[relationItem['entity_name']] = relationItem;
        }
    }

    /**
     * Process indexes extracted from the database.
     * Indexes with a constraint_type (created by PK or UNIQUE) are skipped.
     * Plain single-column UNIQUE indexes use the column uniqueness rule of constraints.
     */
    processIndexes(indexesDict, {schemas = null} = {}) {
        // Maps to a dict keyed by (schema_name, table_name): Map keyed by tupleKey.
        for (const [tablepath, indexDict] of indexesDict) {
            const [schemaName, tableName] = JSON.parse(tablepath);
            const d = {...indexDict};
            const tableJson = this.jsonSchemas[schemaName]['tables'][tableName];
            for (let [indexName, indexAttributes] of Object.entries(d)) {
                // Skip indexes automatically created by constraints (PK, UNIQUE)
                if (get(indexAttributes, 'constraint_type')) continue;
                const column = uniqueIndexColumn(indexAttributes, get(tableJson['attributes'], 'pkeys'));
                indexAttributes = {...indexAttributes};
                pop(indexAttributes, 'expressions', null);
                const indexedColumns = Object.keys(indexAttributes['columns']);
                const indexItem = newIndexItem(
                    schemaName, tableName, indexedColumns,
                    {attributes: indexAttributes, indexName},
                );
                if (column !== null) {
                    this.markColumnUnique(tableJson, column, 'index', indexName);
                    const key = tupleKey(schemaName, tableName, column);
                    // Maps to self.column_unique_indexes.setdefault(key, []).append(...).
                    if (!this.columnUniqueIndexes.has(key)) this.columnUniqueIndexes.set(key, []);
                    this.columnUniqueIndexes.get(key).push(indexItem);
                    continue;
                }
                tableJson['indexes'][indexItem['entity_name']] = indexItem;
            }
        }
    }

    /** Keep real catalog names separately from the semantic JSON diff. */
    markColumnUnique(tableJson, columnName, kind, objectName) {
        tableJson['columns'][columnName]['attributes']['unique'] = true;
        const key = tupleKey(tableJson['schema_name'], tableJson['table_name'], columnName);
        // Maps to self.column_unique_objects.setdefault(key, []).append((kind, object_name)).
        if (!this.columnUniqueObjects.has(key)) this.columnUniqueObjects.set(key, []);
        this.columnUniqueObjects.get(key).push([kind, objectName]);
    }

    /** Process installed PostgreSQL extensions; extensions in pg_catalog are skipped. */
    processExtensions(extensions, {...kwargs} = {}) {
        for (let [extensionName, extensionDict] of Object.entries(extensions)) {
            if (get(extensionDict, 'schema_name') === 'pg_catalog') continue;
            extensionDict = cleanAttributes(extensionDict);
            const extensionItem = newExtensionItem(extensionName);
            this.jsonMeta['root']['extension'] = extensionDict;
            this.jsonStructure['root']['extensions'][extensionName] = extensionItem;
        }
    }

    /** Process DDL event triggers of the database. */
    processEventTriggers(eventTriggers, {...kwargs} = {}) {
        for (const [eventTriggerName, eventTriggerDict] of Object.entries(eventTriggers)) {
            const eventTriggerItem = newEventTriggerItem(eventTriggerName);
            Object.assign(eventTriggerItem['attributes'], eventTriggerDict);
            this.jsonStructure['root']['event_triggers'][eventTriggerName] = eventTriggerItem;
        }
    }
}
