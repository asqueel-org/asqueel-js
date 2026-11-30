// Plan SQLite column type conversions as a table rebuild made of short statements.
//
// Translation of asqueel-migration src/asqueel_migration/sqlite_conversion.py (a0a9ffc).
// Keep the same functions, steps, names and SQL text.
//
// Planning reads the catalog of one table and counts the lost values of each
// converted column. A value is lost when the inverse conversion does not give
// back the original value. The rebuild keeps the stored CREATE TABLE text
// and changes only the declared type of the converted columns.
//
// Rebuild steps, all inside the transaction of applySQLite:
//
// 1. Create temp.__asq_verify. Each check inserts NULL into its NOT NULL
//    column when it fails, so a failed check aborts the transaction.
// 2. Check that foreign keys are off, that no temporary trigger watches the
//    table, and that the table catalog is the same as at planning time.
// 3. Copy the rows and the sqlite_sequence value to temporary tables.
// 4. Drop the table and create it again with the new declared types.
// 5. Insert the rows back. A lost value becomes NULL; with backup,
//    <column>_bck keeps the original value.
// 6. Check the row count, the count of lost values and the backup copies.
// 7. Restore sqlite_sequence, the indexes and the triggers.

// Maps to asqueel_migration._sql.quote_identifier.
const quoteIdentifier = name => '"' + name.replaceAll('"', '""') + '"';

export const AFFINITIES = {I: 'INTEGER', L: 'INTEGER', R: 'REAL', N: 'NUMERIC',
    T: 'TEXT', A: 'TEXT', C: 'TEXT'};

export const BACKUP_DEFAULT = 'NULL /* asqueel:conversion-backup */';

const VERIFY_TABLE = '"__asq_verify"';

// Storage classes that a value of each affinity can have after the cast.
const STORAGE_CLASSES = {TEXT: "'text'", INTEGER: "'integer'", REAL: "'real'",
    NUMERIC: "'integer','real'"};

const ROWID_ALIASES = ['rowid', '_rowid_', 'oid'];

const SPACES = ' \t\r\n';

// Maps to Python str.strip(SPACES) and str.lstrip(SPACES).
const strip = text => lstrip(text).replace(/[ \t\r\n]+$/, '');
const lstrip = text => text.replace(/^[ \t\r\n]+/, '');

// First column of the first row, as Python fetchone()[0].
const first = rows => Object.values(rows[0])[0];

/** Return the SQL condition: value converts to affinity and back unchanged. */
export function exactCondition(value, affinity) {
    const cast = `CAST(${value} AS ${affinity})`;
    return (
        `(${value} IS NULL OR (typeof(${cast}) IN (${STORAGE_CLASSES[affinity]}) AND CASE typeof(${value})`
        + ` WHEN 'text' THEN (+${value} COLLATE BINARY) IS (CAST(${cast} AS TEXT) COLLATE BINARY)`
        + ` WHEN 'integer' THEN CASE WHEN typeof(${cast}) = 'text'`
        + ` THEN +${value} IS CAST(${cast} AS INTEGER) ELSE +${value} IS +${cast} END`
        + ` WHEN 'real' THEN CASE WHEN typeof(${cast}) = 'text'`
        + ` THEN +${value} IS CAST(${cast} AS REAL) ELSE +${value} IS +${cast} END`
        + ' ELSE 0 END))'
    );
}

/**
 * Split the text inside CREATE TABLE (...) at its top-level commas.
 *
 * Commas inside parentheses and inside quoted text or identifiers stay in
 * their clause.
 */
export function splitClauses(body) {
    const clauses = [];
    let start = 0, depth = 0, quote = null;
    const closing = {'"': '"', "'": "'", '`': '`', '[': ']'};
    for (let position = 0; position < body.length; position++) {
        const character = body[position];
        if (quote) {
            if (character === quote) quote = null;
        } else if (Object.hasOwn(closing, character)) {
            quote = closing[character];
        } else if (character === '(') {
            depth += 1;
        } else if (character === ')') {
            depth -= 1;
        } else if (character === ',' && depth === 0) {
            clauses.push(strip(body.slice(start, position)));
            start = position + 1;
        }
    }
    clauses.push(strip(body.slice(start)));
    return clauses;
}

/** Return clause with the declared type of column name changed, or null. */
export function retypeClause(clause, name, oldType, newType) {
    const spellings = [quoteIdentifier(name), name, `[${name}]`, '`' + name.replaceAll('`', '``') + '`'];
    for (const spelling of spellings) {
        if (clause.slice(0, spelling.length).toLowerCase() !== spelling.toLowerCase()) continue;
        let rest = clause.slice(spelling.length);
        if (!rest || !SPACES.includes(rest[0])) continue;
        rest = lstrip(rest);
        if (rest.slice(0, oldType.length).toLowerCase() !== oldType.toLowerCase()) continue;
        const tail = rest.slice(oldType.length);
        if (tail && !SPACES.includes(tail[0])) continue;
        return `${spelling} ${newType}${tail}`;
    }
    return null;
}

function sqlLiteral(text) {
    return "'" + text.replaceAll("'", "''") + "'";
}

/**
 * Return [statements, losses, problem]: the rebuild statements, the lost-value
 * count per column (a Map) and a blocking reason.
 *
 * columns holds one object per converted column with name, the new declared
 * type and the target affinity. Without force or backup, a lost value blocks
 * the plan. With force, each lost value becomes NULL. With backup, each column
 * with lost values also keeps its original values in <column>_bck.
 */
export async function conversionPlan(db, schema, table, columns, desiredNames, {force = false, backup = false} = {}) {
    const qSchema = quoteIdentifier(schema);
    const dest = `${qSchema}.${quoteIdentifier(table)}`;
    const catalog = `${qSchema}.sqlite_schema`;
    const info = (await db.query(
        'SELECT name, type, "notnull", pk, hidden FROM pragma_table_xinfo(?, ?) ORDER BY cid',
        [table, schema])).map(row => [row.name, row.type, row.notnull, row.pk, row.hidden]);
    const objects = (await db.query(
        `SELECT name, type, sql FROM ${catalog} WHERE tbl_name = ? AND sql IS NOT NULL ORDER BY rowid`,
        [table])).map(row => [row.name, row.type, row.sql]);
    const tableList = (await db.query(
        'SELECT type, wr FROM pragma_table_list WHERE schema = ? AND name = ?', [schema, table]))
        .map(row => [row.type, row.wr])[0] ?? null;
    const tempTrigger = (await db.query(
        "SELECT 1 FROM sqlite_temp_schema WHERE type = 'trigger' AND tbl_name = ? COLLATE NOCASE",
        [table]))[0] ?? null;
    const hasSequence = (await db.query(
        `SELECT 1 FROM ${catalog} WHERE name = 'sqlite_sequence'`)).length > 0;

    const byName = new Map(info.map(row => [row[0], row]));
    const tableSql = objects.find(([, kind]) => kind === 'table')?.[2] ?? null;
    const namesLower = new Set(info.map(row => row[0].toLowerCase()));
    const rowid = ROWID_ALIASES.find(alias => !namesLower.has(alias)) ?? null;
    const unsupported = (
        tableSql === null || table.includes('(') || rowid === null
        || tableSql.includes('--') || tableSql.replaceAll('/* asqueel:conversion-backup */', '').includes('/*')
        || tableList === null || tableList[0] !== 'table' || Boolean(tableList[1])
        || info.some(row => row[4])
        || columns.some(column => !byName.has(column.name) || byName.get(column.name)[3])
        || tempTrigger !== null
        || objects.some(([, kind]) => kind !== 'table' && !['index', 'trigger'].includes(kind))
    );
    if (unsupported) return [[], new Map(), 'unsupported table definition for lossless conversion'];

    const affinity = new Map(columns.map(column => [column.name, column.affinity]));
    const q = new Map(info.map(row => [row[0], quoteIdentifier(row[0])]));

    // Count the lost values; without force or backup, one lost value blocks.
    const losses = new Map();
    for (const column of columns) {
        const name = column.name;
        const condition = exactCondition(q.get(name), affinity.get(name));
        if (force || backup) {
            const count = Number(first(await db.query(`SELECT count(*) FROM ${dest} WHERE NOT ${condition}`)));
            if (count) losses.set(name, count);
        } else if (first(await db.query(`SELECT EXISTS(SELECT 1 FROM ${dest} WHERE NOT ${condition})`))) {
            return [[], new Map(), 'conversion would lose values'];
        }
    }

    const used = new Set([...namesLower, ...desiredNames.map(name => name.toLowerCase())]);
    for (const name of losses.keys()) {
        if (byName.get(name)[2]) return [[], new Map(), `${name}: NOT NULL prevents replacing incompatible values`];
        if (backup && used.has(`${name}_bck`.toLowerCase())) return [[], new Map(), `${name}: backup column name already in use`];
    }
    const kept = [...losses.keys()].filter(() => backup);

    // Change the declared types in the stored CREATE TABLE text.
    const opening = tableSql.indexOf('(');
    const closing = tableSql.lastIndexOf(')');
    const clauses = splitClauses(tableSql.slice(opening + 1, closing));
    let edited = 0;
    for (const [position, clause] of clauses.entries()) {
        for (const column of columns) {
            const name = column.name;
            let replacement = retypeClause(clause, name, byName.get(name)[1], column.type);
            if (replacement === null) continue;
            if (kept.includes(name)) {
                replacement += `, ${quoteIdentifier(name + '_bck')} ${byName.get(name)[1]} DEFAULT (${BACKUP_DEFAULT})`;
            }
            clauses[position] = replacement;
            edited += 1;
            break;
        }
    }
    if (edited !== columns.length) return [[], new Map(), 'unsupported table definition for lossless conversion'];
    const createSql = `CREATE TABLE ${dest} (${clauses.join(', ')})${tableSql.slice(closing + 1)}`;

    const plain = info.map(row => row[0]);
    const snapshot = objects.map(([name, kind, sql]) => `${name}|${kind}|${sql}`).join(',');
    const rows = 'temp."__asq_rows"';
    const sequence = 'temp."__asq_sequence"';
    const statements = [
        `CREATE TEMP TABLE ${VERIFY_TABLE} (ok INTEGER CONSTRAINT lossless_conversion NOT NULL)`,
        `INSERT INTO temp.${VERIFY_TABLE} SELECT nullif((SELECT foreign_keys FROM pragma_foreign_keys) = 0`
        + ` AND NOT EXISTS(SELECT 1 FROM sqlite_temp_schema WHERE type = 'trigger'`
        + ` AND tbl_name = ${sqlLiteral(table)} COLLATE NOCASE), 0)`,
        `INSERT INTO temp.${VERIFY_TABLE} SELECT nullif((SELECT group_concat(name || '|' || type || '|' || sql)`
        + ` FROM (SELECT name, type, sql FROM ${catalog} WHERE tbl_name = ${sqlLiteral(table)}`
        + ` AND sql IS NOT NULL ORDER BY rowid)) IS ${sqlLiteral(snapshot)}, 0)`,
        `CREATE TEMP TABLE "__asq_rows" AS SELECT +${rowid} AS "__asq_rid", `
        + plain.map(name => `+${q.get(name)} AS ${q.get(name)}`).join(', ') + ` FROM ${dest}`,
        'CREATE TEMP TABLE "__asq_sequence" (seq)',
    ];
    if (hasSequence) {
        statements.push(`INSERT INTO ${sequence} SELECT seq FROM ${qSchema}.sqlite_sequence`
            + ` WHERE name = ${sqlLiteral(table)}`);
    }
    statements.push(`DROP TABLE ${dest}`, createSql);

    const targets = [rowid], values = ['o."__asq_rid"'];
    for (const name of plain) {
        targets.push(q.get(name));
        if (affinity.has(name)) {
            const old = `o.${q.get(name)}`;
            values.push(`CASE WHEN ${exactCondition(old, affinity.get(name))} THEN CAST(${old} AS ${affinity.get(name)}) END`);
            if (kept.includes(name)) {
                targets.push(quoteIdentifier(`${name}_bck`));
                values.push(old);
            }
        } else {
            values.push(`o.${q.get(name)}`);
        }
    }
    statements.push(`INSERT OR ABORT INTO ${dest} (${targets.join(', ')}) SELECT ${values.join(', ')} FROM ${rows} AS o`);

    const joined = `${rows} AS o JOIN ${dest} AS n ON n.${rowid} = o."__asq_rid"`;
    statements.push(`INSERT INTO temp.${VERIFY_TABLE} SELECT nullif((SELECT count(*) FROM ${rows})`
        + ` = (SELECT count(*) FROM ${dest}), 0)`);
    for (const name of affinity.keys()) {
        statements.push(
            `INSERT INTO temp.${VERIFY_TABLE} SELECT nullif((SELECT count(*) FROM ${joined}`
            + ` WHERE o.${q.get(name)} IS NOT NULL AND n.${q.get(name)} IS NULL) = ${losses.get(name) ?? 0}, 0)`);
        if (kept.includes(name)) {
            const backupColumn = quoteIdentifier(`${name}_bck`);
            statements.push(
                `INSERT INTO temp.${VERIFY_TABLE} SELECT nullif(NOT EXISTS(SELECT 1 FROM ${joined}`
                + ` WHERE typeof(n.${backupColumn}) IS NOT typeof(o.${q.get(name)})`
                + ` OR (+n.${backupColumn} COLLATE BINARY) IS NOT (+o.${q.get(name)} COLLATE BINARY)), 0)`);
        }
    }

    if (hasSequence) {
        statements.push(
            `DELETE FROM ${qSchema}.sqlite_sequence WHERE name = ${sqlLiteral(table)}`
            + ` AND EXISTS(SELECT 1 FROM ${sequence})`,
            `INSERT INTO ${qSchema}.sqlite_sequence (name, seq) SELECT ${sqlLiteral(table)}, seq FROM ${sequence}`,
        );
    }
    for (const [, kind, sql] of objects) {
        if (kind === 'table') continue;
        // Qualify the new object with the schema: "CREATE [UNIQUE] INDEX name" / "CREATE TRIGGER name".
        const prefix = sql.toUpperCase().startsWith('CREATE UNIQUE INDEX ') ? 'CREATE UNIQUE INDEX '.length : (
            kind === 'index' ? 'CREATE INDEX '.length : 'CREATE TRIGGER '.length);
        statements.push(`${sql.slice(0, prefix)}${qSchema}.${sql.slice(prefix)}`);
    }
    statements.push(`DROP TABLE ${sequence}`, `DROP TABLE ${rows}`, `DROP TABLE temp.${VERIFY_TABLE}`);
    return [statements, losses, null];
}
