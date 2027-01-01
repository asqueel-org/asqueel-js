import {storedValue} from './bag-column.js';
import {names} from './structures.js';
import {record, columnName, own} from './sql-expressions.js';

// Resolve lifecycle data and model attributes. Rust owns statement generation.
export function keyColumns(table) {
    if (!table.a.pkey) throw new Error(`${table.key} has no primary key`);
    return names(table.composites.get(table.a.pkey)?.a.columns ?? table.a.pkey);
}
export function keyValues(table, pkey) {
    const keys = keyColumns(table);
    if (keys.length === 1 && !table.composites.has(table.a.pkey)) return [pkey];
    if (typeof pkey !== 'string') throw new Error('A composite key must be a serialized JSON string');
    const values = JSON.parse(pkey);
    if (!Array.isArray(values) || values.length !== keys.length) throw new Error('Invalid number of primary key components');
    return values.map((value, i) => {
        if (typeof value === 'string' && /::(?:D|DH|DHZ|N|H|HZ)$/.test(value)) throw new Error('Temporal or decimal codecs in a composite key are not supported');
        return table.columns.get(keys[i]).a.dtype === 'B' && typeof value === 'number' ? Boolean(value) : value;
    });
}
function required(data, name) {
    if (!own(data, name)) throw new Error(`Missing key component: ${name}`);
    return data[name];
}
export function prepareRecord(table, values, methods = null) {
    // Python virtual_columns: the declared ones plus the formulaColumn_<x>() objects.
    const dynamic = methods ? methods.columns(table) : new Map();
    const data = Object.create(null);
    for (const [name, value] of Object.entries(record(values))) {
        const column = table.columns.get(name);
        if (column && own(column.a, 'sql_generatedExpression')) throw new Error(`Generated column cannot be assigned: ${table.key}.${name}`);
        if (name.startsWith('@') || name === 'pkey' || table.virtual.has(name) || dynamic.has(name.toLowerCase())
            || table.composites.has(name)) continue;
        data[name] = storedValue(value, column?.a.dtype);
    }
    for (const [name, column] of table.columns) if (own(column.a, 'sql_value') && !own(data, name)) data[name] = null;
    return data;
}
export function partition(table, snapshot, ignore) {
    if (typeof ignore !== 'boolean') throw new Error('ignore_partition must be a boolean');
    if (ignore) return null;
    const attribute = Object.keys(table.a).find(k => k.startsWith('partition_'));
    if (!attribute) return null;
    const field = attribute.slice(10), path = table.a[attribute];
    const current = snapshot[`current_${path}`], allowed = snapshot[`allowed_${path}`];
    if (current == null && allowed == null) return null;
    if (!table.columns.has(field)) throw new Error('A write partition requires a physical column');
    return {field, current, allowed};
}
export function guardPartition(table, data, policy, insert) {
    if (!policy) return;
    const {field, current, allowed} = policy;
    if (insert && !own(data, field) && current != null) data[field] = current;
    if (insert && !own(data, field)) throw new Error(`The write requires the partition ${field}`);
    if (!own(data, field)) return;
    const normalize = value => ['A', 'C'].includes(table.columns.get(field).a.dtype) && typeof value === 'string' ? value.trimEnd() : value;
    const valid = current != null ? normalize(data[field]) === normalize(current)
        : Array.isArray(allowed) && allowed.length && (data[field] == null || allowed.map(normalize).includes(normalize(data[field])));
    if (!valid) throw new Error(`${table.key}.${field}: value outside the active partition`);
}

export function recordPlan(db, table, operation, values, {
    pkey, old_record, environment = {}, ignore_partition = false, returningRows = true, methods = null, selection = null
} = {}) {
    const policy = partition(table, environment, ignore_partition);
    const insert = operation === 'insert';
    const data = operation === 'delete' ? Object.create(null) : prepareRecord(table, values, methods);
    if (operation !== 'delete') guardPartition(table, data, policy, insert);
    const keys = [];
    if (!insert && !selection) {
        const names = keyColumns(table);
        const collisions = names.map((_, i) => '__pkey__' + i).filter(key => own(data, key));
        if (collisions.length) throw new Error(table.key + ': record keys named as key parameters: ' + collisions.join(', '));
        const parts = operation === 'delete' ? names.map(n => required(record(values), n))
            : old_record && Object.keys(old_record).length ? names.map(n => required(old_record, n))
            : pkey != null ? keyValues(table, pkey) : names.map(n => required(data, n));
        for (const [i, name] of names.entries()) keys.push([columnName(table.columns.get(name)), parts[i]]);
    }
    const fields = [...table.columns].map(([name, column]) => {
        const {a} = column;
        return {name, physical: columnName(column), expression: a.sql_value ?? null,
            returning: (!insert || returningRows) && (a.sql_value != null || own(a, 'sql_generatedExpression') ||
                (insert && data[name] == null && (own(a, 'sql_default') || ['serial', 'serial4'].includes(a.dtype))))};
    });
    const guard = policy && {column: columnName(table.columns.get(policy.field)),
        current: policy.current ?? null, allowed: policy.allowed ?? null};
    return db.readCompiler.record({operation, schema: table.sqlschema, table: table.sqlname,
        fields, data, keys, partition: guard, ...(selection ? {selection} : {})}, environment);
}
