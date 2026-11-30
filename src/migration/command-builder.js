// Translation of asqueel_migration/command_builder.py (asqueel-migration tag v0.4.0).
//
// CommandBuilderMixin translates the change events (added, changed, removed)
// into SQL commands. The handlers follow the name pattern {event}{Entity}
// (addedTable, changedColumn, removedIndex ...). prepareMigrationCommands
// calls them through dynamic dispatch. Each handler writes a SQL fragment
// into this.commands, a nested defaultdict:
//
//     commands.db
//     +-- command: CREATE DATABASE SQL
//     +-- extensions: {ext_name: {command}}
//     +-- schemas: {schema_name: {command, tables: {table_name: {
//             command, pre_commands, post_commands, columns, indexes,
//             relations, constraints, sqlite_conversions}}}}
//     +-- removals: {relations, tables, table_commands}

import {SqlMigrationError} from './exceptions.js';
import {hashedName} from './structures.js';
import {AFFINITIES, BACKUP_DEFAULT} from '../sqlite-conversion.js';
import {equal, get, repr, setdefault, str, truthy, tupleKey} from './python.js';

/** Marks a PostgreSQL backup column; automatic column removal keeps it. */
export const BACKUP_COMMENT = 'asqueel:conversion-backup';

/**
 * Mixin that provides the handlers that make the SQL migration commands.
 *
 * The host supplies: db (with db.adapter), commands, force, backup,
 * ignoreConstraintName, removeDisabled, warnings, skipped, sqlStructure,
 * ormStructure, columnUniqueObjects, plannedBackups.
 */
export const CommandBuilderMixin = Base => class extends Base {
    /** Fallback handler for events without a specific handler. Returns a message with the kwargs. */
    async missingHandlerCb({...kwargs} = {}) {
        return `missing ${repr(kwargs)}`;
    }

    /** Keep machine-readable omissions alongside the legacy warning text. */
    recordSkipped(capability, context, {action = 'skipped'} = {}) {
        const warning = `unsupported '${capability}': ${action} ${context}`;
        this.skipped.push({capability: capability, context: context, warning: warning});
        this.warnings.push(warning);
    }

    /** Record a warning and return true if the dialect lacks capability. */
    unsupported(capability, context) {
        if (this.db.adapter.capabilities.has(capability)) return false;
        this.recordSkipped(capability, context);
        return true;
    }

    // -------------------------------------------------------------------
    // Helpers for navigating the command structure
    // -------------------------------------------------------------------

    /** Return the tables dictionary of a schema in the commands. */
    schemaTables(schemaName) {
        return this.commands.db.schemas[schemaName].tables;
    }

    // -------------------------------------------------------------------
    // ADDED handlers: creation of new entities
    // -------------------------------------------------------------------

    /** Make the CREATE DATABASE command and create the schemas. */
    async addedDb({item = null, ...kwargs} = {}) {
        // Connection settings own the physical destination. The producer's
        // root name can be a logical model label, including on first creation.
        this.commands.db.command = this.db.adapter.createDbSql(this.db.getDbname(), {encoding: 'UNICODE'});
        for (const schema of Object.values(item.schemas)) {
            await this.addedSchema({item: schema});
        }
    }

    /** Make the CREATE SCHEMA command and create the tables. */
    async addedSchema({item = null, ...kwargs} = {}) {
        const schemaName = item.entity_name;
        this.commands.db.schemas[schemaName].command = this.db.adapter.createSchemaSql(schemaName);
        for (const table of Object.values(item.tables)) {
            await this.addedTable({item: table});
        }
    }

    /**
     * Make the complete CREATE TABLE command with columns, PK and constraints.
     * Indexes and relations follow the CREATE TABLE. A table without columns is skipped.
     */
    async addedTable({item = null, ...kwargs} = {}) {
        const sqltablename = this.tableSqlName({item: item});
        const substatements = [];
        if (!truthy(item.columns)) {
            // Table cannot be created without columns
            return;
        }
        for (const col of Object.values(item.columns)) {
            substatements.push(this.columnSql(col).trim());
        }
        if (truthy(item.attributes.pkeys)) {
            substatements.push('PRIMARY KEY (' + item.attributes.pkeys.split(',').map(
                col => this.db.adapter.adaptSqlName(col)
            ).join(',') + ')');
        }

        // Inline constraints in CREATE TABLE (e.g. multi-column UNIQUE)
        for (const constItem of Object.values(item.constraints)) {
            const constattr = constItem.attributes;
            const constSql = this.db.adapter.structConstraintSql(
                constItem.entity_name, constattr.constraint_type,
                {columns: get(constattr, 'columns'), checkClause: get(constattr, 'check_clause')}
            );
            substatements.push(constSql);
        }

        const inlineFks = this.db.adapter.capabilities.has('inline_foreign_keys');
        if (inlineFks) {
            substatements.push(...Object.values(item.relations).map(rel => this.foreignKeySql(rel)));
        }

        const joinedSubstatements = substatements.join(',\n ');
        const sql = `CREATE TABLE ${sqltablename}(\n ${joinedSubstatements}\n);`;
        this.schemaTables(item.schema_name)[item.table_name].command = sql;

        // Comments are standalone statements emitted after the table commands
        if (get(item.attributes, 'comment')) {
            this.addPostCommand(
                item.schema_name, item.table_name,
                this.db.adapter.structCommentOnTableSql(
                    item.schema_name, item.table_name, item.attributes.comment
                )
            );
        }
        for (const col of Object.values(item.columns)) {
            if (get(col.attributes, 'comment')) {
                this.addPostCommand(
                    item.schema_name, item.table_name,
                    this.db.adapter.structCommentOnColumnSql(
                        item.schema_name, item.table_name, col.entity_name, col.attributes.comment
                    )
                );
            }
        }

        // Indexes and relations are created after CREATE TABLE
        for (const indexItem of Object.values(item.indexes)) {
            await this.addedIndex({item: indexItem});
        }
        if (!inlineFks) {
            for (const relItem of Object.values(item.relations)) {
                await this.addedRelation({item: relItem});
            }
        }
    }

    /** Queue a standalone statement (e.g. COMMENT ON) to run after the table's commands. */
    addPostCommand(schemaName, tableName, sql) {
        const tableDict = this.schemaTables(schemaName)[tableName];
        if (!Object.hasOwn(tableDict, 'post_commands')) {
            tableDict.post_commands = [];
        }
        tableDict.post_commands.push(sql);
    }

    /** Make the ADD COLUMN command. A column comment becomes a post command. */
    async addedColumn({item = null, ...kwargs} = {}) {
        const sql = this.db.adapter.structAddColumnSql(this.columnSql(item));
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const columnsDict = tableDict.columns;
        columnsDict[item.entity_name].command = sql;
        if (get(item.attributes, 'comment')) {
            this.addPostCommand(
                item.schema_name, item.table_name,
                this.db.adapter.structCommentOnColumnSql(
                    item.schema_name, item.table_name, item.entity_name, item.attributes.comment
                )
            );
        }
    }

    /** Make the CREATE INDEX command. */
    async addedIndex({item = null, ...kwargs} = {}) {
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const indexesDict = tableDict.indexes;
        indexesDict[item.entity_name].command = this.createIndexSql(item);
    }

    /** Make the ADD CONSTRAINT ... FOREIGN KEY command. */
    async addedRelation({item = null, ...kwargs} = {}) {
        if (this.db.adapter.capabilities.has('inline_foreign_keys') && this.unsupported(
            'add_constraint', `foreign key on ${item.schema_name}.${item.table_name}`
        )) {
            return;
        }
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        tableDict.relations[item.entity_name] = {
            command: `ADD ${this.foreignKeySql(item)}`,
        };
    }

    /** Make a foreign key clause usable inline or after ADD. */
    foreignKeySql(item) {
        const relattr = item.attributes;
        return this.db.adapter.structForeignKeySql(
            item.entity_name,
            relattr.columns,
            relattr.related_table,
            relattr.related_schema,
            relattr.related_columns,
            {
                onDelete: get(relattr, 'on_delete'),
                onUpdate: get(relattr, 'on_update'),
                deferrable: get(relattr, 'deferrable'),
                initiallyDeferred: get(relattr, 'initially_deferred'),
            }
        );
    }

    /** Make the ADD CONSTRAINT command (multi-column UNIQUE or CHECK). */
    async addedConstraint({item = null, ...kwargs} = {}) {
        if (this.unsupported(
            'add_constraint',
            `constraint ${item.attributes.constraint_name} on ` +
            `${item.schema_name}.${item.table_name}`
        )) {
            return;
        }
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const constraintsDict = tableDict.constraints;
        const sql = this.db.adapter.structConstraintSql(
            item.attributes.constraint_name,
            item.attributes.constraint_type,
            {
                schemaName: item.schema_name,
                tableName: item.table_name,
                columns: get(item.attributes, 'columns'),
                checkClause: get(item.attributes, 'check_clause'),
            }
        );
        constraintsDict[item.entity_name] = {
            command: `ADD ${sql}`,
        };
    }

    /** Make the CREATE EXTENSION command. */
    async addedExtension({item = null, ...kwargs} = {}) {
        this.commands.db.extensions[item.entity_name].command = (
            this.db.adapter.structCreateExtensionSql(item.entity_name)
        );
    }

    /** Handler for added event triggers. Currently no-op. */
    async addedEventTrigger({item = null, ...kwargs} = {}) {
    }

    // -------------------------------------------------------------------
    // CHANGED handlers: modification of existing entities
    // -------------------------------------------------------------------

    /** Handle changes in table attributes: primary key (DROP + ADD) and comment. */
    async changedTable({item = null, changedAttribute = null, oldvalue = null, newvalue = null, ...kwargs} = {}) {
        const schemaName = item.schema_name;
        const tableName = item.table_name;
        if (changedAttribute === 'pkeys') {
            const dropPkSql = this.db.adapter.structDropTablePkeySql(schemaName, tableName);
            const addPkSql = this.db.adapter.structAddTablePkeySql(schemaName, tableName, newvalue);
            this.schemaTables(schemaName)[tableName].command = `${dropPkSql}\n${addPkSql}`;
        } else if (changedAttribute === 'comment') {
            // COMMENT ON is an idempotent replace; None clears the comment
            this.addPostCommand(
                schemaName, tableName,
                this.db.adapter.structCommentOnTableSql(schemaName, tableName, newvalue)
            );
        }
    }

    /** Return true if a database column contains no non-NULL values. */
    async isEmptyColumn(item) {
        return await this.db.adapter.structIsEmptyColumn(
            item.schema_name, item.table_name, item.column_name
        );
    }

    /**
     * Handle changes in column attributes: size, dtype, notnull, unique,
     * comment, generated_expression, extra_sql (ignored).
     */
    async changedColumn({item = null, changedAttribute = null, oldvalue = null, newvalue = null, ...kwargs} = {}) {
        if (['size', 'dtype'].includes(changedAttribute)
                && this.db.adapter.capabilities.has('lossless_column_conversion')) {
            const [schema, table, column] = [item.schema_name, item.table_name, item.entity_name];
            const actual = this.sqlStructure.root.schemas[schema].tables[table];
            const before = actual.columns[column].attributes.dtype;
            const after = item.attributes.dtype;
            const pkeys = (get(actual.attributes, 'pkeys') || '').split(',');
            if (Object.hasOwn(AFFINITIES, before) && Object.hasOwn(AFFINITIES, after) && !pkeys.includes(column)) {
                const changes = setdefault(this.schemaTables(schema)[table], 'sqlite_conversions', {});
                changes[column] = {
                    name: column,
                    type: this.db.adapter.columnSqlType(after, {size: get(item.attributes, 'size')}),
                    affinity: AFFINITIES[after],
                };
                return;
            }
        }
        if (['size', 'dtype'].includes(changedAttribute) && this.unsupported(
            'alter_column_type',
            `${changedAttribute} change on ${item.schema_name}.` +
            `${item.table_name}.${item.entity_name}`
        )) {
            return;
        }
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const columnsDict = tableDict.columns;
        const columnName = item.entity_name;

        if (changedAttribute === 'size' && !get(item, '_rebuilt')) {
            // A dtype change writes the new size too and can block the conversion.
            const before = this.sqlStructure.root.schemas[item.schema_name].tables[
                item.table_name].columns[columnName].attributes.dtype;
            const after = item.attributes.dtype;
            // getattr(adapter, 'TYPE_COMPATIBILITY', ()): a Set of tupleKey strings.
            const compatibility = this.db.adapter.constructor.TYPE_COMPATIBILITY ?? new Set();
            if (before === after || compatibility.has(tupleKey(before, after))) {
                if (this.db.adapter.capabilities.has('conversion_loss_rule')) {
                    // A shorter length or a smaller scale can lose values too.
                    await this.applyTypeConversion(item, tableDict, columnsDict, columnName, before, after);
                } else if (this.constructor.sizeWidens(oldvalue, newvalue) || await this.isEmptyColumn(item)) {
                    this.handleSizeChange(item, columnsDict, columnName);
                } else {
                    this.recordSkipped(
                        'alter_column_type',
                        `${item.schema_name}.${item.table_name}.${columnName}: ` +
                        `size ${str(oldvalue)} -> ${str(newvalue)} on a populated column needs an explicit migration`);
                }
            }
        } else if (changedAttribute === 'dtype') {
            await this.handleDtypeChange(
                item, tableDict, columnsDict, columnName,
                oldvalue, newvalue
            );
        } else if (changedAttribute === 'notnull') {
            if (newvalue) {
                columnsDict[columnName].command = this.db.adapter.structAddNotNullSql(
                    columnName, {schemaName: item.schema_name, tableName: item.table_name}
                );
            } else {
                columnsDict[columnName].command = this.db.adapter.structDropNotNullSql(
                    columnName, {schemaName: item.schema_name, tableName: item.table_name}
                );
            }
        } else if (changedAttribute === 'unique') {
            if (newvalue) {
                if (this.unsupported(
                    'add_constraint',
                    `unique on ${item.schema_name}.` +
                    `${item.table_name}.${columnName}`
                )) {
                    return;
                }
                this.addColumnUniqueConstraint(item);
            } else {
                if (this.unsupported(
                    'drop_constraint',
                    `unique removal on ${item.schema_name}.` +
                    `${item.table_name}.${columnName}`
                )) {
                    return;
                }
                this.dropColumnUniqueness(item, tableDict);
            }
        } else if (changedAttribute === 'comment') {
            // COMMENT ON is an idempotent replace; None clears the comment
            this.addPostCommand(
                item.schema_name, item.table_name,
                this.db.adapter.structCommentOnColumnSql(
                    item.schema_name, item.table_name, columnName, newvalue
                )
            );
        } else if (changedAttribute === 'generated_expression') {
            this.changedGeneratedExpression(item, oldvalue, newvalue);
        } else if (changedAttribute === 'extra_sql') {
            // Not automatically migratable
            return;
        }
    }

    /**
     * Record a generated expression change as skipped. Texts that the reader
     * judges equal are no change. A reader that does not read generated
     * expressions records nothing.
     */
    changedGeneratedExpression(item, oldvalue, newvalue) {
        const reader = this.db.adapter.reader;
        // Python reads the class attribute reads_generated_expressions through the instance.
        if (!reader.constructor.readsGeneratedExpressions) {
            return;
        }
        const [schemaName, tableName] = [item.schema_name, item.table_name];
        if (oldvalue && newvalue && reader.sameGeneratedExpression(
            schemaName, tableName, newvalue, oldvalue)) {
            return;
        }
        this.recordSkipped(
            'alter_generated_expression',
            `${schemaName}.${tableName}.${item.entity_name}; explicit migration required`
        );
    }

    /** Legacy #1425: drop every actual object enforcing column uniqueness. */
    dropColumnUniqueness(item, tableDict) {
        const [schema, table] = [item.schema_name, item.table_name];
        // Python dict keyed by the tuple (schema, table, column): a Map keyed by tupleKey.
        const key = tupleKey(schema, table, item.entity_name);
        for (const [kind, name] of (this.columnUniqueObjects.get(key) ?? [])) {
            if (kind === 'constraint') {
                const sql = this.db.adapter.structDropConstraintSql(
                    name, {schemaName: schema, tableName: table});
                tableDict.constraints[`drop_${name}`] = {command: sql};
            } else {
                const sql = this.db.adapter.structDropIndexSql(schema, table, name);
                tableDict.indexes[`drop_${name}`] = {command: sql};
            }
        }
    }

    /**
     * Return true if every value of the old size fits the new size.
     * Sizes are n or min:max (length) and precision,scale (numeric). No size means no limit.
     */
    static sizeWidens(oldsize, newsize) {
        const limits = size => {
            if (size == null || size === '') {
                return null;
            }
            const text = str(size);
            if (text.includes(',')) {
                const [precision, scale] = text.split(',').map(part => Number.parseInt(part, 10));
                return [precision - scale, scale];
            }
            return [Number.parseInt(text.split(':').at(-1), 10)];
        };

        const [before, after] = [limits(oldsize), limits(newsize)];
        if (after === null) {
            return true;
        }
        if (before === null || before.length !== after.length) {
            return false;
        }
        return before.every((old, i) => after[i] >= old);
    }

    /**
     * Handle a column size change. If a command with USING exists (from a
     * dtype conversion), update only its SQL type; else make a new ALTER TYPE.
     */
    handleSizeChange(item, columnsDict, columnName) {
        let existingCommand = get(columnsDict[columnName], 'command', '');
        if (!existingCommand.includes('USING')) {
            const newSqlType = this.db.adapter.columnSqlType(
                item.attributes.dtype, {size: get(item.attributes, 'size')}
            );
            columnsDict[columnName].command = this.db.adapter.structAlterColumnSql(
                columnName, newSqlType, {schemaName: item.schema_name, tableName: item.table_name}
            );
        } else {
            // Update the SQL type in the existing USING command
            const newSqlType = this.db.adapter.columnSqlType(
                item.attributes.dtype, {size: get(item.attributes, 'size')}
            );
            existingCommand = columnsDict[columnName].command;
            // re.sub replaces every match; the function keeps newSqlType literal.
            columnsDict[columnName].command = existingCommand.replace(
                /TYPE\s+\S+(\s+USING)/g,
                (match, using) => `TYPE ${newSqlType}${using}`
            );
        }
    }

    /**
     * Handle a column dtype change: text always works, TYPE_CONVERSIONS has
     * its strategies, an unsupported conversion rebuilds an empty column or is skipped.
     */
    async handleDtypeChange(item, tableDict, columnsDict, columnName, oldvalue, newvalue) {
        // getattr(adapter, 'TYPE_COMPATIBILITY', ()): a Set of tupleKey strings.
        if ((this.db.adapter.constructor.TYPE_COMPATIBILITY ?? new Set()).has(tupleKey(oldvalue, newvalue))) {
            return;
        }
        if ([oldvalue, newvalue].includes('serial4')) {
            throw new SqlMigrationError(
                'Changing to or from serial4 requires an explicit migration; ' +
                'automatic conversion is not supported'
            );
        }
        const TEXT_TYPES = ['T', 'A', 'C', 'X', 'Z', 'P'];

        // Generic rule: any type -> text is always possible. The base procedure
        // of the loss rule checks it too: a short text column can lose values.
        const baseProcedure = (this.db.adapter.capabilities.has('conversion_loss_rule')
                               && !this.db.adapter.writer.constructor.ALTER_USING
                               && this.db.adapter.constructor.TYPE_CONVERSIONS.has(tupleKey(oldvalue, newvalue)));
        if (TEXT_TYPES.includes(newvalue) && !TEXT_TYPES.includes(oldvalue) && !baseProcedure) {
            const newSqlType = this.db.adapter.columnSqlType(
                item.attributes.dtype, {size: get(item.attributes, 'size')}
            );
            if (oldvalue === 'O') {
                // Bytea requires special encoding
                const conversionExpression = `encode(${this.db.adapter.adaptSqlName(columnName)}, 'hex')`;
                columnsDict[columnName].command = this.db.adapter.structAlterColumnWithConversionSql(
                    columnName, newSqlType, conversionExpression,
                    {schemaName: item.schema_name, tableName: item.table_name}
                );
            } else {
                // Simple conversion (PostgreSQL does implicit cast)
                columnsDict[columnName].command = this.db.adapter.structAlterColumnSql(
                    columnName, newSqlType, {schemaName: item.schema_name, tableName: item.table_name}
                );
            }
            return;
        }

        const conversionKey = tupleKey(oldvalue, newvalue);
        if (this.db.adapter.constructor.TYPE_CONVERSIONS.has(conversionKey)) {
            await this.applyTypeConversion(
                item, tableDict, columnsDict, columnName,
                oldvalue, newvalue
            );
        } else {
            // Unsupported conversion
            if (await this.isEmptyColumn(item)) {
                // Empty column: DROP + ADD (complete rebuild)
                const entityName = item.entity_name;
                tableDict.columns[`rem_${entityName}`].command = (
                    `DROP COLUMN ${this.db.adapter.adaptSqlName(entityName)}`
                );
                await this.addedColumn({item: item});
                item._rebuilt = true;
            } else {
                this.recordSkipped(
                    'alter_column_type',
                    `${item.schema_name}.${item.table_name}.${item.entity_name}: ` +
                    `${str(oldvalue)} -> ${str(newvalue)} on a populated column needs an explicit migration`);
            }
        }
    }

    /**
     * Apply a type conversion of TYPE_CONVERSIONS, or a size-only change.
     * Planning counts the lost values (the inverse conversion does not give
     * back the original value). No lost value: the conversion runs. Lost
     * values: skipped by default; NULL with force; NULL plus <column>_bck with backup.
     * A NOT NULL column or a used backup name blocks a lossy conversion.
     */
    async applyTypeConversion(item, tableDict, columnsDict, columnName, oldvalue, newvalue) {
        const adapter = this.db.adapter;
        const actualSize = get(this.sqlStructure.root.schemas[item.schema_name].tables[
            item.table_name].columns[columnName].attributes, 'size');
        // A longer text column needs no dependency check: SQL Server widens an indexed nvarchar.
        const textWidening = (oldvalue === newvalue && ['A', 'C', 'T'].includes(newvalue)
                              && this.constructor.sizeWidens(actualSize, get(item.attributes, 'size')));
        const refusal = textWidening ? null : await adapter.conversionRefusal(
            item.schema_name, item.table_name, columnName);
        if (refusal) {
            this.recordSkipped(
                'alter_column_type', `${item.schema_name}.${item.table_name}.${columnName}: ${refusal}`);
            return;
        }
        // A size-only change has no entry: it is a plain cast to the new type.
        const conversionDef = adapter.constructor.TYPE_CONVERSIONS.get(tupleKey(oldvalue, newvalue)) ?? null;
        const schemaName = item.schema_name;
        const tableName = item.table_name;
        const fullTable = `${adapter.adaptSqlName(schemaName)}.${adapter.adaptSqlName(tableName)}`;
        const column = adapter.adaptSqlName(columnName);
        const newSqlType = adapter.columnSqlType(
            item.attributes.dtype, {size: get(item.attributes, 'size')}
        );
        const actualTable = this.sqlStructure.root.schemas[schemaName].tables[tableName];
        const actual = actualTable.columns[columnName].attributes;
        const oldSqlType = adapter.columnSqlType(actual.dtype, {size: get(actual, 'size')});
        const writer = adapter.writer;
        const [newDtype, newSize] = [item.attributes.dtype, get(item.attributes, 'size')];
        let converted;
        let exact;
        if (!writer.constructor.ALTER_USING) {
            converted = writer.conversionCastSql(column, newDtype, {size: newSize});
            exact = writer.exactConversionSql(
                column, converted, actual.dtype, get(actual, 'size'), newDtype, newSize);
        } else if (typeof conversionDef === 'string') {
            // Maps to str.format(column_name=..., new_sql_type=...): {{ and }} are literal braces.
            const fields = {column_name: column, new_sql_type: newSqlType};
            converted = conversionDef.replace(
                /\{\{|\}\}|\{(\w+)\}/g,
                (match, name) => (name === undefined ? match[0] : fields[name])
            );
            exact = `(${converted})::${oldSqlType} IS NOT DISTINCT FROM ${column}`;
        } else {
            converted = `${column}::${newSqlType}`;
            exact = `(${converted})::${oldSqlType} IS NOT DISTINCT FROM ${column}`;
        }

        const row = (await this.db.execute(
            `SELECT count(CASE WHEN NOT (${exact}) THEN 1 END), ` +
            `count(CASE WHEN ${column} IS NULL THEN 1 END) FROM ${fullTable}`
        )).fetchone();
        // End the read transaction before the DDL runs on another connection.
        await this.db.commit();
        // count() can come back as BigInt: Python gets an int.
        const [lost, nulls] = row.map(Number);

        const changeType = writer.constructor.ALTER_USING || writer.changeColumnTypeSql(
            columnName, newDtype, {
                size: newSize,
                notnull: get(item.attributes, 'notnull', false),
                default: get(item.attributes, 'sqldefault'),
            });
        if (!lost) {
            if (!writer.constructor.ALTER_USING) {
                columnsDict[columnName].command = changeType;
            } else if (typeof conversionDef === 'string') {
                columnsDict[columnName].command = adapter.structAlterColumnWithConversionSql(
                    columnName, newSqlType, converted,
                    {schemaName: schemaName, tableName: tableName});
            } else {
                columnsDict[columnName].command = adapter.structAlterColumnSql(
                    columnName, newSqlType,
                    {schemaName: schemaName, tableName: tableName});
            }
            return;
        }

        const context = `${schemaName}.${tableName} (${columnName})`;
        const backupColumnName = `${columnName}_bck`;
        const desiredColumns = this.ormStructure.root.schemas[schemaName].tables[tableName].columns;
        const usedNames = new Set(
            [...Object.keys(actualTable.columns), ...Object.keys(desiredColumns)].map(name => name.toLowerCase()));
        let problem;
        if (get(actual, 'notnull') || get(item.attributes, 'notnull')) {
            problem = `${columnName}: NOT NULL prevents replacing incompatible values`;
        } else if (!this.force) {
            problem = 'conversion would lose values';
        } else if (this.backup && usedNames.has(backupColumnName.toLowerCase())) {
            problem = `${columnName}: backup column name already in use`;
        } else {
            problem = null;
        }
        if (problem) {
            this.recordSkipped('lossless_column_conversion', `${context}: ${problem}`);
            return;
        }

        const preCommands = setdefault(tableDict, 'pre_commands', []);
        let check;
        let expected;
        if (this.backup) {
            const backup = adapter.adaptSqlName(backupColumnName);
            preCommands.push(...[
                `ALTER TABLE ${fullTable} ${adapter.structAddColumnSql(`${backup} ${oldSqlType}`)}`,
                `UPDATE ${fullTable} SET ${backup} = ${column}`,
            ]);
            if (adapter.capabilities.has('comments')) {
                preCommands.push(adapter.structCommentOnColumnSql(
                    schemaName, tableName, backupColumnName, BACKUP_COMMENT));
            }
            check = `SELECT count(*) FROM ${fullTable} WHERE ${backup} IS NOT NULL AND ${column} IS NULL`;
            expected = lost;
            this.plannedBackups[`${schemaName}.${tableName}.${columnName}`] = {
                conversion: (oldvalue !== newvalue ? `${str(oldvalue)} -> ${str(newvalue)}`
                    : `${oldSqlType} -> ${newSqlType}`),
                lost_values: lost, backup_column: backupColumnName,
                message: `${lost} value(s) preserved in ${backupColumnName}`,
            };
        } else {
            check = `SELECT count(*) FROM ${fullTable} WHERE ${column} IS NULL`;
            expected = lost + nulls;
        }
        const message = `lost value count changed for ${context}`;
        if (!writer.constructor.ALTER_USING) {
            // Base procedure: check the lost values before they become NULL.
            // A dialect without transactional DDL stops before any value changes.
            preCommands.push(writer.countCheckSql(
                `SELECT count(*) FROM ${fullTable} WHERE NOT (${exact})`, lost, message));
            preCommands.push(...writer.setLostValuesNullSql(fullTable, column, exact));
            columnsDict[columnName].command = changeType;
            // getattr(adapter, 'supports_atomic_ddl', False): a class attribute.
            if (!(adapter.constructor.supportsAtomicDdl ?? false)) {
                this.warnings.push(
                    `${context}: this dialect commits each DDL statement. The lost value check runs ` +
                    'before any value changes; a failure after it is not rolled back');
            }
            return;
        }
        this.addPostCommand(
            schemaName, tableName,
            writer.countCheckSql(check, expected, message));
        columnsDict[columnName].command = adapter.structAlterColumnWithConversionSql(
            columnName, newSqlType, `CASE WHEN ${exact} THEN ${converted} END`,
            {schemaName: schemaName, tableName: tableName});
    }

    /**
     * Handle changes in an index. With ignoreConstraintName the old name is kept.
     * Same attributes: rename. Other attributes: DROP + CREATE.
     */
    async changedIndex({item = null, changedAttribute = null, oldvalue = null, newvalue = null, ...kwargs} = {}) {
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const indexesDict = tableDict.indexes;
        const entityName = item.entity_name;
        const previous = this.sqlStructure.root.schemas[item.schema_name]
            .tables[item.table_name].indexes[entityName];
        const oldName = get(previous.attributes, 'index_name') || entityName;
        let newName = get(item.attributes, 'index_name') || entityName;
        const [schema, table] = [item.schema_name, item.table_name];
        if (this.ignoreConstraintName) {
            newName = oldName;
            if (changedAttribute === 'index_name') {
                return;
            }
        }
        // Decide once from the complete old/new definitions: multiple diff
        // events for one index must not overwrite a rebuild with a mere rename.
        const oldAttrs = Object.fromEntries(Object.entries(previous.attributes).filter(([k]) => k !== 'index_name'));
        const newAttrs = Object.fromEntries(Object.entries(item.attributes).filter(([k]) => k !== 'index_name'));
        let sql;
        if (equal(oldAttrs, newAttrs)) {
            sql = this.db.adapter.structRenameIndexSql(schema, table, oldName, newName);
        } else {
            sql = null;
        }
        // Python: sql is None.
        if (sql == null) {
            const replacement = {...item, attributes: {...item.attributes, index_name: newName}};
            sql = (this.db.adapter.structDropIndexSql(schema, table, oldName)
                   + '\n' + this.createIndexSql(replacement));
        }
        indexesDict[entityName].command = sql;
    }

    /**
     * Handle changes in a relation (foreign key). A name change is ignored
     * with ignoreConstraintName, else renamed. Other changes: DROP + ADD.
     */
    async changedRelation({item = null, changedAttribute = null, oldvalue = null, newvalue = null, ...kwargs} = {}) {
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const relationsDict = tableDict.relations;
        const entityName = item.entity_name;
        const relattr = item.attributes;
        if (changedAttribute === 'constraint_name') {
            if (this.ignoreConstraintName) {
                relattr.constraint_name = oldvalue;
            } else if (!this.unsupported(
                'drop_constraint', `foreign key rename on ${item.schema_name}.${item.table_name}`
            )) {
                relationsDict[`rem_${entityName}`].command = (
                    `RENAME CONSTRAINT ${this.db.adapter.adaptSqlName(oldvalue)} ` +
                    `TO ${this.db.adapter.adaptSqlName(newvalue)};`
                );
            }
            return;
        }

        // Rebuild: DROP old FK + ADD new FK
        if (this.unsupported(
            'drop_constraint',
            `foreign key rebuild on ${item.schema_name}.` +
            `${item.table_name} (${entityName})`
        )) {
            return;
        }
        const addSql = this.db.adapter.structForeignKeySql(
            relattr.constraint_name,
            relattr.columns,
            relattr.related_table,
            relattr.related_schema,
            relattr.related_columns,
            {
                onDelete: get(relattr, 'on_delete'),
                onUpdate: get(relattr, 'on_update'),
                deferrable: get(relattr, 'deferrable'),
                initiallyDeferred: get(relattr, 'initially_deferred'),
            }
        );
        relationsDict[`rem_${entityName}`].command = this.db.adapter.structDropConstraintSql(
            relattr.constraint_name, {schemaName: item.schema_name, tableName: item.table_name}
        );
        relationsDict[`add_${entityName}`].command = `ADD ${addSql}`;
    }

    /**
     * Handle changes in a constraint. A name change is ignored with
     * ignoreConstraintName, else renamed. Other changes: DROP + ADD.
     */
    async changedConstraint({item = null, changedAttribute = null, oldvalue = null, newvalue = null,
        ...kwargs} = {}) {
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const constraintsDict = tableDict.constraints;
        const entityName = item.entity_name;
        const constraintAttr = item.attributes;

        if (changedAttribute === 'constraint_name') {
            if (this.ignoreConstraintName) {
                constraintAttr.constraint_name = oldvalue;
            } else if (!this.unsupported(
                'drop_constraint', `constraint rename on ${item.schema_name}.${item.table_name}`
            )) {
                constraintsDict[`rem_${entityName}`].command = (
                    `RENAME CONSTRAINT ${this.db.adapter.adaptSqlName(oldvalue)} ` +
                    `TO ${this.db.adapter.adaptSqlName(newvalue)};`
                );
            }
            return;
        }

        if (this.unsupported(
            'drop_constraint',
            `constraint rebuild on ${item.schema_name}.` +
            `${item.table_name} (${entityName})`
        )) {
            return;
        }
        const addSql = this.db.adapter.structConstraintSql(
            constraintAttr.constraint_name,
            item.attributes.constraint_type,
            {
                schemaName: item.schema_name,
                tableName: item.table_name,
                columns: get(item.attributes, 'columns'),
                checkClause: get(item.attributes, 'check_clause'),
            }
        );
        constraintsDict[`drop_${entityName}`].command = (
            `DROP CONSTRAINT ${this.db.adapter.adaptSqlName(constraintAttr.constraint_name)}`
        );
        constraintsDict[`add_${entityName}`].command = `ADD ${addSql}`;
    }

    // -------------------------------------------------------------------
    // REMOVED handlers: entity removal
    // -------------------------------------------------------------------
    // Removal handlers run only when removeDisabled is false (allow_removals).
    // Tables, columns, indexes and foreign keys are removed; constraints,
    // extensions and event triggers are not. Order of the removal statements:
    //   1. foreign keys (removals.relations), before everything else;
    //   2. columns and indexes, with the table commands;
    //   3. tables (removals.table_commands), last.

    /** Return the removal commands of the database. */
    removals() {
        return this.commands.db.removals;
    }

    /** Queue a removed table; planTableRemovals orders the DROP TABLE commands. */
    async removedTable({item = null, ...kwargs} = {}) {
        // Python dict keyed by the tuple (schema_name, table_name): a Map keyed by tupleKey.
        setdefault(this.removals(), 'tables', new Map()).set(tupleKey(item.schema_name, item.table_name), item);
    }

    /**
     * Order the DROP TABLE commands of the removed tables. A table is dropped
     * after every removed table that references it. When the dialect cannot
     * drop a foreign key, a removed table that a kept table references is
     * skipped as drop_constraint.
     */
    async planTableRemovals() {
        const removals = this.removals();
        const pending = new Map(get(removals, 'tables', new Map()));
        if (!truthy(pending)) {
            return;
        }
        const adapter = this.db.adapter;
        if (!adapter.capabilities.has('drop_constraint')) {
            const schemas = this.sqlStructure.root.schemas;
            for (const [schemaName, schema] of Object.entries(schemas)) {
                for (const [tableName, table] of Object.entries(get(schema, 'tables', {}))) {
                    if (pending.has(tupleKey(schemaName, tableName))) {
                        continue;
                    }
                    for (const relation of Object.values(get(table, 'relations', {}))) {
                        const target = [relation.attributes.related_schema,
                            relation.attributes.related_table];
                        if (pending.has(tupleKey(...target))) {
                            pending.delete(tupleKey(...target));
                            this.recordSkipped(
                                'drop_constraint',
                                `table removal ${target[0]}.${target[1]}: ` +
                                `a foreign key of ${schemaName}.${tableName} references it`);
                        }
                    }
                }
            }
        }
        const commands = setdefault(removals, 'table_commands', []);
        while (truthy(pending)) {
            const referenced = new Set();
            for (const [key, item] of pending) {
                for (const relation of Object.values(get(item, 'relations', {}))) {
                    const target = tupleKey(relation.attributes.related_schema, relation.attributes.related_table);
                    if (target !== key) {
                        referenced.add(target);
                    }
                }
            }
            let ready = [...pending.keys()].filter(key => !referenced.has(key));
            if (!truthy(ready)) {
                // Removed tables that reference each other: drop their foreign keys first.
                if (adapter.capabilities.has('drop_constraint')) {
                    for (const item of pending.values()) {
                        for (const relation of Object.values(get(item, 'relations', {}))) {
                            await this.removedRelation({item: relation});
                        }
                    }
                }
                ready = [...pending.keys()];
            }
            for (const key of ready) {
                // pending.pop(key)
                const item = pending.get(key);
                pending.delete(key);
                commands.push(`DROP TABLE ${this.tableSqlName({item: item})};`);
                for (const column of Object.values(item.columns)) {
                    if (this.serialSequence(column)) {
                        commands.push(adapter.writer.dropSerialSequenceSql(
                            item.schema_name, item.table_name, column.entity_name) + ';');
                    }
                }
            }
        }
    }

    /** Make the DROP COLUMN command for a removed column. A conversion backup column is kept. */
    async removedColumn({item = null, ...kwargs} = {}) {
        if (item.entity_name.endsWith('_bck') && (
            get(item.attributes, 'sqldefault') === BACKUP_DEFAULT
                || get(item.attributes, 'comment') === BACKUP_COMMENT
                || this.backupWithoutMarker(item))) {
            return;
        }
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        const entityName = item.entity_name;
        tableDict.columns[entityName].command = `DROP COLUMN ${this.db.adapter.adaptSqlName(entityName)}`;
        if (this.serialSequence(item)) {
            this.addPostCommand(
                item.schema_name, item.table_name,
                this.db.adapter.writer.dropSerialSequenceSql(
                    item.schema_name, item.table_name, entityName));
        }
    }

    /**
     * Return true for a <column>_bck column on a dialect that stores no backup
     * marker (MySQL, SQL Server). It is kept while the table has its original column.
     */
    backupWithoutMarker(item) {
        if (this.db.adapter.capabilities.has('comments')
                || this.db.adapter.capabilities.has('lossless_column_conversion')) {
            return false;
        }
        const table = this.sqlStructure.root.schemas[item.schema_name].tables[item.table_name];
        // str.removesuffix('_bck')
        const name = item.entity_name;
        const original = name.endsWith('_bck') ? name.slice(0, -'_bck'.length) : name;
        return Object.hasOwn(table.columns, original);
    }

    /** Make the DROP INDEX command. An index of a constraint is removed with the constraint. */
    async removedIndex({item = null, ...kwargs} = {}) {
        if (get(item.attributes, 'constraint_type')) {
            return;
        }
        const name = get(item.attributes, 'index_name') || item.entity_name;
        const tableDict = this.schemaTables(item.schema_name)[item.table_name];
        tableDict.indexes[item.entity_name].command = this.db.adapter.structDropIndexSql(
            item.schema_name, item.table_name, name);
    }

    /** Make the DROP of a removed foreign key, or skip it as drop_constraint. */
    async removedRelation({item = null, ...kwargs} = {}) {
        const context = `foreign key removal on ${item.schema_name}.${item.table_name} (${item.entity_name})`;
        if (this.unsupported('drop_constraint', context)) {
            return;
        }
        const adapter = this.db.adapter;
        const [schemaName, tableName] = [item.schema_name, item.table_name];
        const constraintName = get(item.attributes, 'constraint_name') || item.entity_name;
        const dropSql = adapter.structDropConstraintSql(
            constraintName, {schemaName: schemaName, tableName: tableName});
        const commands = setdefault(this.removals(), 'relations', []);
        commands.push(`ALTER TABLE ${this.tableSqlName({item: item})}\n ${dropSql};`);
        const indexName = await adapter.foreignKeyIndex(schemaName, tableName, constraintName);
        if (indexName) {
            commands.push(adapter.structDropIndexSql(schemaName, tableName, indexName));
        }
    }

    /** Handler for removed constraints. No-op for safety. */
    async removedConstraint({item = null, ...kwargs} = {}) {
    }

    /** Handler for removed extensions. No-op for safety. */
    async removedExtension({item = null, ...kwargs} = {}) {
    }

    /** Handler for removed event triggers. No-op for safety. */
    async removedEventTrigger({item = null, ...kwargs} = {}) {
    }

    // -------------------------------------------------------------------
    // SQL generation helpers
    // -------------------------------------------------------------------

    /** Make the ADD CONSTRAINT UNIQUE command for a column, with a hashed name. */
    addColumnUniqueConstraint(col) {
        const tableDict = this.schemaTables(col.schema_name)[col.table_name];
        const columns = [col.entity_name];
        const constraintName = hashedName(
            col.schema_name, col.table_name, columns, {objType: 'cst'}
        );
        const sql = this.db.adapter.structConstraintSql(
            constraintName,
            'UNIQUE',
            {
                columns: columns,
                schemaName: col.schema_name,
                tableName: col.table_name,
            }
        );
        const constraintsDict = tableDict.constraints;
        constraintsDict[constraintName] = {
            command: `ADD ${sql}`,
        };
    }

    /** Return true when the migration manages the sequence of this serial column. */
    serialSequence(col) {
        return (get(col.attributes, 'dtype') === 'serial'
                && this.db.adapter.capabilities.has('serial_sequence'));
    }

    /**
     * Make the SQL definition of a column for a CREATE TABLE. A UNIQUE column
     * also gets its separate constraint (addColumnUniqueConstraint).
     */
    columnSql(col) {
        const colattr = col.attributes;
        if (get(colattr, 'unique')) {
            this.addColumnUniqueConstraint(col);
        }
        let defaultValue = get(colattr, 'sqldefault');
        if (this.serialSequence(col)) {
            const writer = this.db.adapter.writer;
            const tableDict = this.schemaTables(col.schema_name)[col.table_name];
            setdefault(tableDict, 'pre_commands', []).push(writer.createSerialSequenceSql(
                col.schema_name, col.table_name, col.entity_name));
            defaultValue = writer.serialDefault(col.schema_name, col.table_name, col.entity_name);
        }
        return this.db.adapter.columnSqlDefinition(
            col.entity_name,
            colattr.dtype,
            {
                size: get(colattr, 'size'),
                notnull: get(colattr, 'notnull', false),
                default: defaultValue,
                extraSql: get(colattr, 'extra_sql'),
                generatedExpression: get(colattr, 'generated_expression'),
            }
        );
    }

    /** Make the CREATE INDEX command; the adapter makes the database-specific SQL. */
    createIndexSql(indexItem) {
        const attributes = get(indexItem, 'attributes', {});
        return this.db.adapter.structCreateIndexSql(
            indexItem.schema_name,
            indexItem.table_name,
            get(attributes, 'columns'),
            {
                indexName: get(attributes, 'index_name') || indexItem.entity_name,
                method: get(attributes, 'method'),
                withOptions: get(attributes, 'with_options'),
                tablespace: get(attributes, 'tablespace'),
                unique: get(attributes, 'unique'),
                where: get(attributes, 'where'),
            }
        );
    }

    /** Make the qualified SQL name of a table (schema.table), quoted by adaptSqlName. */
    tableSqlName({item = null} = {}) {
        const schemaName = item.schema_name;
        const tableName = item.table_name;
        return (
            `${this.db.adapter.adaptSqlName(schemaName)}` +
            `.${this.db.adapter.adaptSqlName(tableName)}`
        );
    }
};
