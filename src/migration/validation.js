// Translation of asqueel_migration/validation.py (asqueel-migration v0.4.0).
// Validate a producer-built normalized JSON structure against the contract
// (format version 1.0): normalization of the containers, formal validation
// (not available in JavaScript) and semantic validation.

import {SqlValidationError} from './exceptions.js';
import {COL_JSON_KEYS, DTYPE_CODES, FORMAT_VERSION, hashedName} from './structures.js';
import {deepcopy, get, setdefault, str, truthy} from './python.js';

export const ROOT_CONTAINERS = ['schemas', 'extensions', 'event_triggers'];
export const TABLE_CONTAINERS = ['columns', 'relations', 'constraints', 'indexes'];

// Maps to isinstance(value, dict).
const isDict = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Set) && !(value instanceof Map);

/** Validate and normalize a normalized-JSON structure. */
export class StructureValidator {
    // Maps to the Python attribute self._current_root, read through the property current_root.
    #currentRoot;

    constructor({formatVersion = FORMAT_VERSION} = {}) {
        this.formatVersion = formatVersion;
        this.errors = [];
    }

    /**
     * Validate structure and return its normalized deep copy, without format_version.
     * Throws SqlValidationError with the full list of problems found.
     */
    validate(structure) {
        this.errors = [];
        if (!isDict(structure) || !Object.hasOwn(structure, 'root')) {
            throw new SqlValidationError(["structure must be a dict with a 'root' key"]);
        }

        const declaredVersion = get(structure, 'format_version');
        if (declaredVersion != null && declaredVersion !== this.formatVersion) {
            this.errors.push(
                `unsupported format_version '${str(declaredVersion)}' `
                + `(expected '${str(this.formatVersion)}')`,
            );
        }

        const normalized = {'root': deepcopy(structure['root'])};
        this.normalizeContainers(normalized['root']);
        if (truthy(this.errors)) {
            throw new SqlValidationError(this.errors);
        }
        this.checkFormalSchema(normalized);
        this.checkRoot(normalized['root']);
        if (truthy(this.errors)) {
            throw new SqlValidationError(this.errors);
        }
        return normalized;
    }

    /**
     * Fill absent containers and reject malformed ones before traversal.
     * Invalid values stay in the working copy for diagnostics.
     */
    normalizeContainers(root) {
        if (!isDict(root)) {
            this.errors.push('root: must be a dict');
            return;
        }
        for (const container of ROOT_CONTAINERS) {
            for (const [schemaPath, schemaItem] of this.normalizeCollection(root, container, 'root')) {
                if (container !== 'schemas') {
                    continue;
                }
                for (const [tablePath, tableItem] of this.normalizeCollection(schemaItem, 'tables', schemaPath)) {
                    setdefault(tableItem, 'attributes', {});
                    for (const tableContainer of TABLE_CONTAINERS) {
                        this.normalizeCollection(tableItem, tableContainer, tablePath);
                    }
                }
            }
        }
    }

    /** Return entity objects and collect errors at their full paths. */
    normalizeCollection(parent, key, path) {
        path = `${path}.${key}`;
        const collection = setdefault(parent, key, {});
        if (!isDict(collection)) {
            this.errors.push(`${path}: must be a dict`);
            return [];
        }
        const entities = [];
        for (const [name, item] of Object.entries(collection)) {
            const itemPath = `${path}.${name}`;
            if (!isDict(item)) {
                this.errors.push(`${itemPath}: must be a dict`);
                continue;
            }
            if (Object.hasOwn(item, 'attributes') && !isDict(item['attributes'])) {
                this.errors.push(`${itemPath}.attributes: must be a dict`);
            }
            entities.push([itemPath, item]);
        }
        return entities;
    }

    /** Validate against the packaged JSON Schema when available. */
    checkFormalSchema(normalized) {
        // Python branch "jsonschema is None": JavaScript has no jsonschema, so the check is skipped.
        return;
    }

    checkRoot(root) {
        this.#currentRoot = root;
        if (get(root, 'entity') !== 'db') {
            this.errors.push("root: entity must be 'db'");
        }
        if (!get(root, 'entity_name')) {
            this.errors.push('root: entity_name (database name) is required');
        }
        for (const [schemaName, schemaItem] of Object.entries(root['schemas'])) {
            this.checkSchema(schemaName, schemaItem);
        }
    }

    /** Root being validated (set by checkRoot). */
    get currentRoot() {
        return this.#currentRoot;
    }

    checkSchema(schemaName, schemaItem) {
        const where = `schemas.${schemaName}`;
        if (!isDict(schemaItem)) {
            this.errors.push(`${where}: must be a dict`);
            return;
        }
        if (get(schemaItem, 'entity_name') !== schemaName) {
            this.errors.push(`${where}: entity_name must equal its key`);
        }
        for (const [tableName, tableItem] of Object.entries(schemaItem['tables'])) {
            this.checkTable(schemaName, tableName, tableItem);
        }
    }

    checkTable(schemaName, tableName, tableItem) {
        const where = `schemas.${schemaName}.tables.${tableName}`;
        if (!isDict(tableItem)) {
            this.errors.push(`${where}: must be a dict`);
            return;
        }
        const columns = tableItem['columns'];
        const pkeys = get(tableItem['attributes'], 'pkeys');
        if (pkeys) {
            for (const pkeyColumn of pkeys.split(',')) {
                if (!Object.hasOwn(columns, pkeyColumn)) {
                    this.errors.push(
                        `${where}: pkey column '${pkeyColumn}' is not a table column`,
                    );
                }
            }
        }
        for (const [columnName, columnItem] of Object.entries(columns)) {
            this.checkColumn(where, columnName, columnItem);
        }
        for (const constraintItem of Object.values(tableItem['constraints'])) {
            this.checkConstraint(where, schemaName, tableName, columns, constraintItem);
        }
        for (const relationItem of Object.values(tableItem['relations'])) {
            this.checkRelation(where, schemaName, tableName, columns, relationItem);
        }
        for (const indexItem of Object.values(tableItem['indexes'])) {
            this.checkIndex(where, schemaName, tableName, columns, indexItem);
        }
    }

    checkColumn(tableWhere, columnName, columnItem) {
        const where = `${tableWhere}.columns.${columnName}`;
        const attributes = get(columnItem, 'attributes', {});
        for (const key of Object.keys(attributes)) {
            if (!COL_JSON_KEYS.includes(key)) {
                this.errors.push(`${where}: unknown attribute '${key}'`);
            }
        }
        const dtype = get(attributes, 'dtype');
        if (dtype === 'serial4' && (truthy(get(attributes, 'size')) || truthy(get(attributes, 'sqldefault')))) {
            this.errors.push(`${where}: serial4 defines its own size and sequence default`);
        }
        if (dtype != null && !DTYPE_CODES.includes(dtype)) {
            this.errors.push(`${where}: unknown dtype '${str(dtype)}'`);
        }
    }

    checkConstraint(tableWhere, schemaName, tableName, columns, constraintItem) {
        const entityName = get(constraintItem, 'entity_name', '?');
        const where = `${tableWhere}.constraints.${str(entityName)}`;
        const attributes = get(constraintItem, 'attributes', {});
        const constraintType = get(attributes, 'constraint_type');
        if (constraintType === 'CHECK') {
            if (!truthy(get(attributes, 'check_clause'))) {
                this.errors.push(`${where}: CHECK requires a check_clause`);
            }
            if (get(attributes, 'constraint_name') !== entityName) {
                this.errors.push(
                    `${where}: CHECK entity_name must equal its constraint_name`,
                );
            }
            return;
        }
        const constraintColumns = truthy(get(attributes, 'columns')) ? get(attributes, 'columns') : [];
        for (const columnName of constraintColumns) {
            if (!Object.hasOwn(columns, columnName)) {
                this.errors.push(
                    `${where}: column '${str(columnName)}' is not a table column`,
                );
            }
        }
        const expected = hashedName(schemaName, tableName, constraintColumns, {objType: 'cst'});
        if (entityName !== expected) {
            this.errors.push(
                `${where}: entity_name is not the structural hash `
                + `'${expected}' of its columns`,
            );
        }
    }

    checkRelation(tableWhere, schemaName, tableName, columns, relationItem) {
        const entityName = get(relationItem, 'entity_name', '?');
        const where = `${tableWhere}.relations.${str(entityName)}`;
        const attributes = get(relationItem, 'attributes', {});
        const relationColumns = truthy(get(attributes, 'columns')) ? get(attributes, 'columns') : [];
        for (const columnName of relationColumns) {
            if (!Object.hasOwn(columns, columnName)) {
                this.errors.push(
                    `${where}: column '${str(columnName)}' is not a table column`,
                );
            }
        }
        const expected = hashedName(schemaName, tableName, relationColumns, {objType: 'fk'});
        if (entityName !== expected) {
            this.errors.push(
                `${where}: entity_name is not the structural hash `
                + `'${expected}' of its columns`,
            );
        }
        this.checkRelationTarget(where, attributes);
    }

    checkRelationTarget(where, attributes) {
        const relatedSchema = get(attributes, 'related_schema');
        const relatedTable = get(attributes, 'related_table');
        const relatedColumns = truthy(get(attributes, 'related_columns')) ? get(attributes, 'related_columns') : [];
        const schemas = this.currentRoot['schemas'];
        const targetSchema = get(schemas, relatedSchema);
        if (targetSchema == null) {
            this.errors.push(
                `${where}: related_schema '${str(relatedSchema)}' not in structure`,
            );
            return;
        }
        const targetTable = get(targetSchema['tables'], relatedTable);
        if (targetTable == null) {
            this.errors.push(
                `${where}: related_table '${str(relatedSchema)}.${str(relatedTable)}' `
                + 'not in structure',
            );
            return;
        }
        for (const columnName of relatedColumns) {
            if (!Object.hasOwn(targetTable['columns'], columnName)) {
                this.errors.push(
                    `${where}: related column '${str(columnName)}' not in `
                    + `'${str(relatedSchema)}.${str(relatedTable)}'`,
                );
            }
        }
    }

    checkIndex(tableWhere, schemaName, tableName, columns, indexItem) {
        const entityName = get(indexItem, 'entity_name', '?');
        const where = `${tableWhere}.indexes.${str(entityName)}`;
        const attributes = get(indexItem, 'attributes', {});
        const columnsValue = get(attributes, 'columns');
        const indexColumns = Object.keys(truthy(columnsValue) ? columnsValue : {});
        for (const columnName of indexColumns) {
            if (!Object.hasOwn(columns, columnName)) {
                this.errors.push(
                    `${where}: column '${columnName}' is not a table column`,
                );
            }
        }
        const expected = hashedName(schemaName, tableName, indexColumns, {objType: 'idx'});
        if (entityName !== expected) {
            this.errors.push(
                `${where}: entity_name is not the structural hash `
                + `'${expected}' of its columns`,
            );
        }
    }
}
