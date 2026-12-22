import {substituteParameters} from '../src/parameter-tokens.js';

// Python fixtures predate Rust's reserved parameter namespace. Compare all
// SQL, keys and values after a one-to-one translation of generated bindings.
export function pythonPlan(plan, expected) {
    const names = new Map(), params = {};
    for (const [key, value] of Object.entries(plan.params)) {
        let legacy = key;
        if (!Object.hasOwn(expected.params, key) && /^__asq_(?:[fs]\d+_|p0_)/.test(key)) {
            legacy = key.replace(/^__asq_(?:p0_)?/, '');
            if (!Object.hasOwn(expected.params, legacy) && /^f\d+_/.test(legacy)) {
                const matches = Object.keys(expected.params).filter(k => /^_?f\d+_/.test(k) &&
                    k.replace(/^_?f\d+_/, '') === legacy.replace(/^f\d+_/, ''));
                if (matches.length === 1) legacy = matches[0];
            }
            while (Object.hasOwn(plan.params, legacy)) legacy = '_' + legacy;
            check(Object.hasOwn(expected.params, legacy), 'Unexpected native binding ' + key);
        }
        check(!Object.hasOwn(params, legacy), 'Duplicate binding ' + legacy);
        names.set(key, legacy);
        Object.defineProperty(params, legacy, {value, enumerable: true});
    }
    const sql = substituteParameters(plan.sql, m => {
        check(names.has(m.groups.parameter));
        return ':' + names.get(m.groups.parameter);
    });
    // A subquery's generated inner alias embeds the allocated parameter name.
    const normalized = sql.replace(/( AS "[^"\n]+)__asq_([sf]\d+_\w+)"/g, (text, prefix, key) =>
        names.has('__asq_' + key.slice(0, -1)) ? prefix + key + '"' : text);
    return {sql: normalized, params};
}

// Keep the historical Python 0.10.0 fixtures intact. Apply the public syntax
// and projection-name migrations to both positive and negative cases.
export function currentCorpus(legacy) {
    const data = structuredClone(legacy);
    for (const c of [...data.cases, ...data.errors]) {
        for (const key of ['columns','where','having','order_by']) {
            if (typeof c.request[key] === 'string') c.request[key] = c.request[key].replaceAll('.aggr(', '.aggregate(');
        }
        if (!c.compiled || !c.request.columns?.includes('.aggregate(')) continue;
        const rename = key => key.replace(/^_(invoices|lines)_/, '_at_$1_');
        c.compiled.sql = c.compiled.sql.replace(/AS "(_(?:invoices|lines)_\w+)"/g, (_, key) => 'AS "' + rename(key) + '"');
        c.rows = c.rows.map(row => Object.fromEntries(Object.entries(row).map(([key,v]) => [rename(key),v])));
    }
    return data;
}

function check(ok, message) {
    if (!ok) throw new Error(message ?? 'Unexpected binding or projection');
}

export function expectedPlan(c) {
    const expected = structuredClone(c.compiled);
    const ordinal = {formula_repeat: 2, dynamic_repeat: 2, repeated_formula_reuses_scope: 1, formula_distinct: 1}[c.name];
    if (ordinal) {
        const expression = expected.sql.split('ORDER BY ')[1].split(',')[0];
        const projected = expected.sql.split('\n')[ordinal - 1].replace(/^SELECT (DISTINCT )?/, '');
        check(projected.startsWith(expression + ' AS '));
        expected.sql = expected.sql.replace('ORDER BY ' + expression, 'ORDER BY ' + ordinal);
    }
    return expected;
}

// New Rust grammar permits both forms. Assert their values on a real
// database instead of requiring a syntax error from the old parser.
export const templateValues = new Map([
    ['nested_template', ['Ada', 'Bob', "O'Reilly", '', '']],
    ['macro_marker_in_literal', Array(5).fill('#tag')]
]);
