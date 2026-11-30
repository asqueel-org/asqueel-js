// Translation of asqueel_migration/exceptions.py (asqueel-migration v0.4.0).
// Exception classes shared by validation, database readers, command
// generation and migration execution.

import {str} from './python.js';

// Maps to str(original_error) in an f-string: an exception renders as its message.
const errorText = value => value instanceof Error ? value.message : str(value);

/** Base exception for the SQL migration system. */
export class SqlMigrationError extends Error {
    constructor(message) {
        super(message);
        this.name = new.target.name;
    }
}

/** Raised when the target database does not exist yet. */
export class NonExistingDbException extends SqlMigrationError {}

/**
 * Raised when a normalized JSON structure violates the contract.
 * Carries the full list of problems found.
 */
export class SqlValidationError extends SqlMigrationError {
    constructor(errors) {
        // Python sets self.errors before super().__init__; JavaScript must call super first.
        super([...errors].join('\n'));
        this.errors = [...errors];
    }
}

/**
 * Raised when the database server is unreachable or the connection fails
 * for reasons other than a non-existing database.
 */
export class SqlConnectionException extends SqlMigrationError {
    constructor(dbname, {originalError = null} = {}) {
        // Python does not call super().__init__: the text comes from __str__.
        super();
        this.dbname = dbname;
        this.originalError = originalError;
    }

    /** Maps to __str__. */
    get message() {
        return `Cannot connect to database '${str(this.dbname)}': ${errorText(this.originalError)}`;
    }
}

/** A migration phase failed, with explicit recovery semantics. */
export class MigrationExecutionError extends SqlMigrationError {
    constructor(phase, originalError, {rolledBack = false, partialStatePossible = false} = {}) {
        let outcome;
        if (rolledBack && partialStatePossible) {
            outcome = 'DDL rolled back; separately created database remains';
        } else if (rolledBack) {
            outcome = 'DDL rolled back';
        } else if (partialStatePossible) {
            outcome = 'migration may be partially applied';
        } else {
            outcome = 'no migration DDL applied';
        }
        // Python sets the attributes before super().__init__; JavaScript must call super first.
        super(`migration phase '${str(phase)}' failed (${outcome}): ${errorText(originalError)}`);
        this.phase = phase;
        this.originalError = originalError;
        this.rolledBack = rolledBack;
        this.partialStatePossible = partialStatePossible;
    }
}
