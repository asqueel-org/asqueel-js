// Translation of asqueel_migration/_sql.py (asqueel-migration v0.4.0).
// SQL identifier quoting shared by migration writers and readers.

/** Quote one ANSI identifier, not a path or an authored SQL expression. */
export function quoteIdentifier(name) {
    return '"' + name.replaceAll('"', '""') + '"';
}
