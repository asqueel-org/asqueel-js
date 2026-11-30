// Translation of asqueel_migration/structures.py (asqueel-migration v0.4.0).
// Core data structures of the migration system: constants of the object
// hierarchy, factory functions (new*Item) of the normalized JSON entities,
// and shared utility functions.

import {md5} from '@noble/hashes/legacy.js';
import {bytesToHex} from '@noble/hashes/utils.js';
import {defaultdict, equal, get, str, truthy} from './python.js';

// ---------------------------------------------------------------------------
// Constants
// ---------------------------------------------------------------------------

/** Version of the normalized JSON contract. */
export const FORMAT_VERSION = '1.0';

/** Closed set of normalized dtype codes accepted by the contract (Python tuple). */
export const DTYPE_CODES = [
    'A', 'B', 'C', 'D', 'DH', 'DHZ', 'DT', 'H', 'HZ', 'I', 'L', 'M',
    'N', 'O', 'P', 'R', 'T', 'TSV', 'VEC', 'X', 'Z', 'jsonb', 'serial', 'serial4',
];

/** Tree of the hierarchy of database objects. null is a leaf node. */
export const ENTITY_TREE = {
    'schemas': {
        'tables': {
            'columns': null,
            'relations': null,
            'constraints': null,
            'indexes': null,
        },
    },
};

/** Column attribute keys kept in the JSON structure (Python tuple). */
export const COL_JSON_KEYS = [
    'dtype', 'sql_type', 'notnull', 'sqldefault', 'size',
    'unique', 'extra_sql', 'generated_expression', 'comment',
];

// ---------------------------------------------------------------------------
// Factory functions for creating normalized JSON entities
// ---------------------------------------------------------------------------

/** Create the root structure of the migration JSON. */
export function newStructureRoot(dbname) {
    return {
        'root': {
            'entity': 'db',
            'entity_name': dbname,
            'schemas': {},
            'extensions': {},
            'event_triggers': {},
        },
    };
}

/** Create a JSON item for a database schema, with empty tables. */
export function newSchemaItem(schemaName) {
    return {
        'entity': 'schema',
        'entity_name': schemaName,
        'tables': {},
        'schema_name': schemaName,
    };
}

/** Create a JSON item for a PostgreSQL extension, with empty attributes. */
export function newExtensionItem(extensionName) {
    return {
        'entity': 'extension',
        'entity_name': extensionName,
        'attributes': {},
    };
}

/** Create a JSON item for a PostgreSQL event trigger, with empty attributes. */
export function newEventTriggerItem(eventTriggerName) {
    return {
        'entity': 'event_trigger',
        'entity_name': eventTriggerName,
        'attributes': {},
    };
}

/** Create a JSON item for a database table, with empty containers and pkeys set to null. */
export function newTableItem(schemaName, tableName) {
    return {
        'entity': 'table',
        'entity_name': tableName,
        'attributes': {'pkeys': null},
        'columns': {},
        'relations': {},
        'constraints': {},
        'indexes': {},
        'schema_name': schemaName,
        'table_name': tableName,
    };
}

/** Create a JSON item for a database column. cleanAttributes cleans the attributes. */
export function newColumnItem(schemaName, tableName, columnName, {attributes = null} = {}) {
    return {
        'entity': 'column',
        'entity_name': columnName,
        'attributes': cleanAttributes(attributes),
        'schema_name': schemaName,
        'table_name': tableName,
        'column_name': columnName,
    };
}

/**
 * Create a JSON item for a constraint (multi-column UNIQUE or CHECK).
 * UNIQUE gets a hashed name from its columns. CHECK is keyed by its
 * constraint name, which is therefore required.
 */
export function newConstraintItem(schemaName, tableName, columns, constraintType,
    {constraintName = null, checkClause = null} = {}) {
    if (constraintType === 'CHECK') {
        if (!constraintName) {
            // Python ValueError: JavaScript has no counterpart, Error is used.
            throw new Error('CHECK constraints require an explicit constraint_name');
        }
        return {
            'entity': 'constraint',
            'entity_name': constraintName,
            'attributes': {
                'constraint_name': constraintName,
                'constraint_type': 'CHECK',
                'check_clause': checkClause,
            },
            'schema_name': schemaName,
            'table_name': tableName,
        };
    }
    const hashedEntityName = hashedName(schemaName, tableName, columns, {objType: 'cst'});
    return {
        'entity': 'constraint',
        'entity_name': hashedEntityName,
        'attributes': {
            'columns': columns,
            'constraint_name': constraintName || hashedEntityName,
            'constraint_type': constraintType,
        },
        'schema_name': schemaName,
        'table_name': tableName,
    };
}

/** Create a JSON item for a relation (foreign key), with cleaned attributes and a hashed name. */
export function newRelationItem(schemaName, tableName, columns, {attributes = null, constraintName = null} = {}) {
    attributes = {...(truthy(attributes) ? attributes : {})};
    attributes['columns'] = columns;
    const hashedEntityName = hashedName(schemaName, tableName, columns, {objType: 'fk'});
    constraintName = constraintName || hashedEntityName;
    attributes['constraint_name'] = constraintName;
    return {
        'entity': 'relation',
        'entity_name': hashedEntityName,
        'attributes': cleanAttributes(attributes),
        'schema_name': schemaName,
        'table_name': tableName,
    };
}

/** Create a JSON item for a database index, with cleaned attributes and a hashed name. */
export function newIndexItem(schemaName, tableName, columns, {attributes = null, indexName = null} = {}) {
    attributes = {...(truthy(attributes) ? attributes : {})};
    const hashedEntityName = hashedName(schemaName, tableName, columns, {objType: 'idx'});
    attributes['index_name'] = indexName || hashedEntityName;
    return {
        'entity': 'index',
        'entity_name': hashedEntityName,
        'attributes': cleanAttributes(attributes),
        'schema_name': schemaName,
        'table_name': tableName,
    };
}

// ---------------------------------------------------------------------------
// Utility functions
// ---------------------------------------------------------------------------

/** Create a recursively nested defaultdict: a read of a missing key creates a level. */
export function nestedDefaultdict() {
    return defaultdict(nestedDefaultdict);
}

/** Convert a camelCase string to snake_case (onDeleteSql -> on_delete_sql). */
export function camelToSnake(camelStr) {
    const snakeStr = camelStr.replace(/(?<!^)([A-Z])/g, '_$1');
    return snakeStr.toLowerCase();
}

// Maps to json.dumps(value, sort_keys=True). A replacer array with all the
// keys in sorted order makes JSON.stringify write each object with sorted keys.
function jsonDumpsSortKeys(value) {
    const keys = new Set();
    const collect = node => {
        if (node == null || typeof node !== 'object') return;
        if (Array.isArray(node)) {
            node.forEach(collect);
            return;
        }
        for (const [key, child] of Object.entries(node)) {
            keys.add(key);
            collect(child);
        }
    };
    collect(value);
    return JSON.stringify(value, [...keys].sort());
}

/** Compare two JSON structures regardless of the order of the dictionary keys. */
export function jsonEqual(json1, json2) {
    const json1Str = jsonDumpsSortKeys(json1);
    const json2Str = jsonDumpsSortKeys(json2);
    return json1Str === json2Str;
}

/**
 * Legacy single-column UNIQUE indexes represent column uniqueness.
 * Partial, expression and multi-column indexes keep their own semantics.
 */
export function uniqueIndexColumn(attributes, pkeys) {
    // Maps to list(attributes.get('columns', {})): the keys of a dict, a copy of a list.
    const columnsValue = get(attributes, 'columns', {});
    const columns = Array.isArray(columnsValue) ? [...columnsValue] : Object.keys(columnsValue);
    if (truthy(get(attributes, 'unique')) && columns.length === 1
            && !truthy(get(attributes, 'where')) && !truthy(get(attributes, 'expressions'))
            && !equal(columns[0], pkeys)) {
        return columns[0];
    }
    return null;
}

/**
 * Remove attributes with empty, null, false or default values:
 * null, empty dict, false, empty list, empty string, "NO ACTION".
 */
export function cleanAttributes(attributes) {
    // Maps to `v not in (None, {}, False, [], '', "NO ACTION")`: Python `in` uses ==, so 0 == False.
    const emptyValues = [null, {}, false, [], '', 'NO ACTION'];
    return Object.fromEntries(Object.entries(attributes)
        .filter(([, v]) => !emptyValues.some(empty => equal(v, empty))));
}

/**
 * Generate a unique and deterministic name for constraints or indexes:
 * `{objType}_{hash8}`, where hash8 is the first 8 characters of an MD5 hash.
 */
export function hashedName(schema, table, columns, {objType = 'idx'} = {}) {
    const columnsStr = columns.join('_');
    const identifier = `${str(schema)}_${str(table)}_${columnsStr}_${str(objType)}`;
    const hashSuffix = bytesToHex(md5(new TextEncoder().encode(identifier))).slice(0, 8);
    return `${str(objType)}_${hashSuffix}`;
}

/**
 * Canonicalize varchar min:max sizes; databases keep only the maximum.
 * Legacy `:80` and `5:80` both describe varchar(80), inspected as `0:80`.
 */
export function normalizeColumnSize(dtype, size) {
    if (dtype === 'A' && typeof size === 'string' && size.includes(':')) {
        // Maps to size.split(':', 1)[1].
        return `0:${size.slice(size.indexOf(':') + 1)}`;
    }
    return size;
}
