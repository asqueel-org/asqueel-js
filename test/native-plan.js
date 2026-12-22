import assert from 'node:assert/strict';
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
            assert.ok(Object.hasOwn(expected.params, legacy), 'Unexpected native binding ' + key);
        }
        assert.ok(!Object.hasOwn(params, legacy), 'Duplicate binding ' + legacy);
        names.set(key, legacy);
        Object.defineProperty(params, legacy, {value, enumerable: true});
    }
    const sql = substituteParameters(plan.sql, m => {
        assert.ok(names.has(m.groups.parameter));
        return ':' + names.get(m.groups.parameter);
    });
    return {sql, params};
}

// Keep the signed Python 0.10.0 fixtures intact. Apply the public syntax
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
