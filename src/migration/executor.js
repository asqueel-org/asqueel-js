// Translation of asqueel-migration src/asqueel_migration/executor.py (tag v0.4.0).
//
// ExecutorMixin:
// 1. Assembles the SQL commands of the command builders into one SQL string,
//    in the correct order.
// 2. Runs the SQL commands on the database through the adapter.
// 3. Reports the backup columns that type conversions created.
//
// Command order:
//   1. CREATE DATABASE (if the DB does not exist)
//   2. CREATE EXTENSION (required extensions)
//   3. CREATE SCHEMA (new schemas)
//   4. For each table:
//      a. Pre-commands (column backups for type conversions)
//      b. ALTER TABLE (added/changed columns)
//      c. CREATE TABLE (new tables) or primary key rebuild
//      d. ADD CONSTRAINT (UNIQUE, CHECK constraints)
//      e. CREATE INDEX (indexes)
//   5. ALTER TABLE ADD FOREIGN KEY (FK relations, last)
//
// Non-inline foreign keys come last because they can refer to tables that
// the same migration creates. SQLite declares them inline in CREATE TABLE.
//
// Database creation is a separate manager operation: CREATE DATABASE cannot
// be part of the transaction of the target database. All other DDL runs as
// one unit. Atomic dialects roll back that unit at the first error;
// best-effort dialects can keep the statements done before the failure.
//
// A backup column <column>_bck exists only when a conversion lost values and
// backup was used. verifyConversionBackups() returns the backup columns of
// the last applied DDL.

import {MigrationExecutionError, SqlMigrationError} from './exceptions.js';
import {get, pop, truthy} from './python.js';
import {quoteIdentifier} from './sql.js';

/**
 * Mixin for assembly and execution of SQL commands.
 *
 * The host (SqlMigrator) must have: commands (nested defaultdict of the
 * builders), sqlCommands (object of assembled SQL), db (with db.adapter).
 *
 * Python: class ExecutorMixin, composed by multiple inheritance.
 */
export const ExecutorMixin = Base => class extends Base {
    /**
     * Assemble all SQL commands and return them as one string.
     *
     * Calls prepareMigrationCommands() if not already done, then assembles
     * DB creation, extensions, schemas and tables. Foreign keys come last.
     *
     * @returns {Promise<string>} All SQL commands joined with newlines.
     */
    async getChanges() {
        if (!Object.hasOwn(this.commands, 'db')) {
            await this.prepareMigrationCommands();
        }
        const commands = this.commands;
        const dbitem = commands['db'];
        const sqlCommand = get(dbitem, 'command');
        const schemas = get(dbitem, 'schemas', {});
        const extensionsSqlCommands = Object.values(dbitem['extensions']).map(
            extension => extension['command']
        );

        // Save the DB creation command if present
        if (sqlCommand) {
            this.sqlCommands['db_creation'] = sqlCommand;
        }
        if (truthy(extensionsSqlCommands)) {
            this.sqlCommands['extensions_commands'] = extensionsSqlCommands.join('\n');
        }

        const removals = get(dbitem, 'removals', {});
        // Foreign keys are dropped first: a removed index or table may need it gone.
        let commandList = [...get(removals, 'relations', [])];
        let relationCommandList = [];

        // Process each schema
        for (const [schemaName, schemaItem] of Object.entries(schemas)) {
            const schemaCommand = get(schemaItem, 'command');
            const tables = get(schemaItem, 'tables', {});

            if (schemaCommand) {
                commandList.push(schemaCommand);
            }

            // Process each table in the schema
            for (const [tableName, tblItem] of Object.entries(tables)) {
                const tableCommands = this.sqlCommandsForTable({
                    schemaName: schemaName,
                    tableName: tableName,
                    tblItem: tblItem,
                });
                commandList = commandList.concat(tableCommands['commands']);
                relationCommandList = relationCommandList.concat(tableCommands['relation_commands']);
            }
        }

        // FKs are added last to respect dependencies
        commandList = commandList.concat(relationCommandList);
        // Removed tables are dropped after every other change.
        commandList = commandList.concat(get(removals, 'table_commands', []));
        this.sqlCommands['build_commands'] = commandList.join('\n');

        const orderedPhases = [
            get(this.sqlCommands, 'db_creation'),
            get(this.sqlCommands, 'extensions_commands'),
            get(this.sqlCommands, 'build_commands'),
        ];
        return orderedPhases.filter(value => value).join('\n');
    }

    /**
     * Assemble the SQL commands of one table.
     *
     * Order: pre-commands, ALTER TABLE with added/changed columns, CREATE
     * TABLE or primary key rebuild, ADD CONSTRAINT, CREATE INDEX,
     * post-commands. Foreign keys come back apart in relation_commands.
     *
     * @returns {{commands: string[], relation_commands: string[]}}
     */
    sqlCommandsForTable({schemaName = null, tableName = null, tblItem = null} = {}) {
        const commandList = [];
        let relationCommandList = [];
        const alterTableCommand = `ALTER TABLE ${quoteIdentifier(schemaName)}.${quoteIdentifier(tableName)}`;

        // Pre-commands: column backups before type conversions
        const preCommands = get(tblItem, 'pre_commands', []);
        for (const preCmd of preCommands) {
            commandList.push(`${preCmd};`);
        }

        // Columns: fragment assembly is dialect-specific (PostgreSQL joins
        // all fragments into a single ALTER TABLE, see alter_table_commands)
        const colFragments = Object.values(tblItem['columns']).map(col => col['command']);
        const constraintCommands = Object.values(tblItem['constraints']).map(con => con['command']);

        // FK: each relation becomes a separate ALTER TABLE
        relationCommandList = relationCommandList.concat(
            Object.values(tblItem['relations']).map(rel => `${alterTableCommand}\n ${rel['command']};`)
        );

        const tableCommand = get(tblItem, 'command');
        // A key rebuild may reference columns added in this migration.
        // New tables inline their columns and have no separate fragments.
        if (truthy(colFragments)) {
            commandList.push(...this.db.adapter.structAlterTableCommands(schemaName, tableName, colFragments));
        }
        if (tableCommand) {
            commandList.push(tableCommand);
        }

        // Separate constraints: each constraint needs its own ALTER TABLE
        for (const constraintSql of constraintCommands) {
            commandList.push(`${alterTableCommand}\n${constraintSql};`);
        }

        // Indexes: standalone commands (CREATE INDEX doesn't use ALTER TABLE)
        commandList.push(...Object.values(tblItem['indexes']).map(idx => idx['command']));

        // Post-commands: standalone statements emitted last (e.g. COMMENT ON)
        for (const postCmd of get(tblItem, 'post_commands', [])) {
            commandList.push(`${postCmd};`);
        }

        return {
            'commands': commandList,
            'relation_commands': relationCommandList,
        };
    }

    /**
     * Run the SQL migration commands on the database.
     *
     * Calls getChanges(), then runs db_creation with manager=true (outside
     * the transaction of the target database) and the DDL unit (extensions
     * and structural DDL) in one transaction on dialects with transactional
     * DDL. Other dialects run the same unit best-effort and add a warning.
     * The first error stops the run and throws MigrationExecutionError.
     *
     * @returns {Promise<object>} Execution mode and completed phases.
     */
    async applyChanges() {
        await this.getChanges();

        // A conversion that would lose values is never applied without force or backup.
        // Python: getattr(self, 'skipped', ()).
        for (const change of (this.skipped ?? [])) {
            if (change['capability'] === 'lossless_column_conversion') {
                throw new SqlMigrationError(change['warning']);
            }
        }

        const adapter = this.db.adapter;
        // Third-party/legacy adapters without the capability flag remain
        // compatible and take the conservative best-effort path.
        // Python: bool(getattr(adapter, 'supports_atomic_ddl', False)), a class attribute.
        const atomic = Boolean(adapter.constructor.supportsAtomicDdl ?? false);
        const result = {
            'atomic': atomic,
            'best_effort': !atomic,
            'phases_applied': [],
        };
        if (!atomic) {
            this.warnings.push(
                'DDL atomicity is not supported by this dialect; migration '
                + 'is best-effort and a failure may leave a partial state'
            );
        }

        const dbCreation = pop(this.sqlCommands, 'db_creation', null);
        if (dbCreation) {
            try {
                await adapter.execute(dbCreation, {manager: true});
                result['phases_applied'].push('database_creation');
            } catch (error) {
                // Python: except Exception ... raise ... from error.
                throw new MigrationExecutionError(
                    'database_creation', error, {partialStatePossible: false}
                );
            }
        }

        const buildCommands = pop(this.sqlCommands, 'build_commands', null);
        const extensionsCommands = pop(this.sqlCommands, 'extensions_commands', null);
        const ddlCommands = [extensionsCommands, buildCommands].filter(command => command).join('\n');
        if (ddlCommands) {
            try {
                await adapter.execute(ddlCommands, {autoCommit: !atomic});
                result['phases_applied'].push('ddl');
                // Python: dict(getattr(self, '_planned_backups', {})).
                this.appliedBackups = {...(this.plannedBackups ?? {})};
            } catch (error) {
                // Python: except Exception ... raise ... from error.
                const databaseCreated = result['phases_applied'].includes('database_creation');
                throw new MigrationExecutionError(
                    'ddl', error, {
                        rolledBack: atomic,
                        partialStatePossible: !atomic || databaseCreated,
                    }
                );
            }
        }
        return result;
    }

    /**
     * Return the backup columns that the last applied DDL created.
     *
     * A backup column exists only when a conversion lost values. This
     * method reads no data.
     *
     * @returns {Promise<object>} Keys schema.table.column; values with
     *     lost_values, backup_column, conversion, message. Empty if no
     *     conversion lost values with backup.
     */
    async verifyConversionBackups() {
        // Python: dict(getattr(self, '_applied_backups', {})).
        return {...(this.appliedBackups ?? {})};
    }
};
