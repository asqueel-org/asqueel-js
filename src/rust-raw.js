/** Protocol shared by Rust compiler bindings. */
import {applicationInputs} from './compiler-methods.js';
import {record} from './sql-expressions.js';
import {openCompiler, supportsOptimization} from '#compiler';
import {prepareParameters, preparePostgresParameters} from './sql-parameters.js';

function checkedValue(key, value) {
    if (typeof value === 'number' && (!Number.isFinite(value) ||
            (Number.isInteger(value) && !Number.isSafeInteger(value)))) {
        throw new RangeError(`Invalid or unsafe number in ${key}`);
    }
    if (value === undefined || typeof value === 'function' || typeof value === 'symbol' ||
        (value && typeof value === 'object' && !Array.isArray(value) &&
            ![Object.prototype, null].includes(Object.getPrototypeOf(value)))) {
        throw new TypeError(`Expected JSON data in ${key}`);
    }
    return value;
}

// The TYTX grammar permits a parameter map and individual var_* attributes.
// Normalize the model at the boundary, before Rust allocates scoped names.
function compilerSource(source) {
    if (!source.includes('"var_kwargs"') || !source.endsWith('::X')) return source;
    const bag = JSON.parse(source.slice(0, -3));
    for (const [, , tag, , attrs] of bag.rows) {
        if (tag !== 'formulaColumn' || !attrs || !Object.hasOwn(attrs, 'var_kwargs')) continue;
        const values = record(attrs.var_kwargs ?? {});
        delete attrs.var_kwargs;
        for (const [key, value] of Object.entries(values)) {
            if (!/^[a-zA-Z_]\w*$/.test(key)) throw new Error('Invalid formula parameter name');
            if (!Object.hasOwn(attrs, 'var_' + key)) attrs['var_' + key] = value;
        }
    }
    return JSON.stringify(bag) + '::X';
}

// SQLite lacks ILIKE. Only adapt standalone operators outside quoted data.
// An adapter may execute one statement per request.
function sqliteStatement(sql) {
    return sql.replace(/'(?:''|[^'])*(?:'|$)|"(?:""|[^"])*(?:"|$)|`(?:``|[^`])*(?:`|$)|\[[^\]]*(?:\]|$)|--[^\r\n]*|\/\*[\s\S]*?(?:\*\/|$)|;|(?<![:$@.])\bILIKE\b/gi, token => {
        if (token === ';') throw new Error('Expected a single statement');
        return token.toUpperCase() === 'ILIKE' ? 'LIKE' : token;
    });
}

export function rustRaw(source, dialect, inTransaction = false) {
    const optimize = supportsOptimization && dialect === 'postgres';
    const compile = openCompiler(compilerSource(source), optimize);
    let nativeCalls = 0;
    return {
        get nativeCalls() { return nativeCalls; },
        embeddingTask(args) {
            const raw = JSON.parse(compile(JSON.stringify({embedding_task: args}, checkedValue)));
            if (raw.error != null) throw new Error(raw.error);
            if (!Object.hasOwn(raw,'embedding_task')) throw new Error('Invalid embedding plan');
            nativeCalls++;
            return raw.embedding_task;
        },
        record(plan, environment) {
            const raw = JSON.parse(compile(JSON.stringify({record_plan: plan}, checkedValue)));
            if (raw.error != null) throw new Error(raw.error);
            if (raw.compiler !== 'asqueel-rust-record/1' || raw.dialect !== dialect)
                throw new Error('Unexpected Rust record compiler response');
            nativeCalls++;
            return (dialect === "postgres" ? preparePostgresParameters : prepareParameters)(raw.sql, raw.params, environment);
        },
        compose(query, options, count, environment, methods, describe_language) {
            const steps = [], ctes = new Map();
            function visit(q) {
                if (ctes.has(q)) return ctes.get(q);
                const src = q.source;
                const opts = q === query ? options : q.options;
                if ('environment' in opts)
                    throw new Error('Declare the composed environment on the session');
                if (!src) steps.push({kind: 'table', table: q.table, options: opts});
                else if (src.search) steps.push({kind: 'search', method: src.search, table:q.table, options:opts});
                else if (src.operation) steps.push({kind: 'set', op: src.operation,
                    left: visit(src.left), right: visit(src.right)});
                else if (Object.hasOwn(src, 'cte')) {
                    steps.push({kind: 'cte', name: src.name, materialized: src.materialized,
                        parent: visit(src.cte)});
                    ctes.set(q, steps.length - 1);
                } else steps.push({kind: 'derived', parent: visit(src), options: opts});
                return steps.length - 1;
            }
            visit(query);
            return this.compile({operation: count ? 'count' : 'select', steps, environment, ...(describe_language===undefined?{}:{describe_language})}, methods);
        },
        compile(request, methods) {
            const inputs = applicationInputs(methods, request);
            const payload = {...request, dialect};
            if (inputs) payload.application_inputs = inputs.data;
            let raw;
            do {
                const requestText = JSON.stringify(payload, checkedValue);
                raw = JSON.parse(optimize ? compile(requestText, true) : compile(requestText));
            } while (raw.missing_input && inputs?.supply(raw.missing_input));
            if (raw.error != null) throw new Error(raw.error);
            if (payload.describe_language!==undefined) {
                if (!raw.description) throw new Error('Missing native description');
                return raw.description;
            }
            if (raw.compiler !== 'asqueel-rust-raw/1' || raw.dialect !== dialect)
                throw new Error('Unexpected Rust compiler response');
            nativeCalls++;
            if (optimize && (typeof raw.optimization !== 'string' || !raw.optimization))
                throw new Error('Missing PostgreSQL optimization decision. Update @asqueel/asqueel-compiler');
            const prepare = dialect === 'postgres' ? preparePostgresParameters : prepareParameters;
            if (raw.for_update && !inTransaction) throw new Error('Locking reads require an explicit transactional cycle');
            const compiled = prepare(dialect === 'sqlite' ? sqliteStatement(raw.sql) : raw.sql, raw.params, request.environment);
            const columns = raw.columns.map(({name, dtype, source, ui}) => ({
                name, dtype, source, name_long: ui.name_long ?? null, name_short: ui.name_short ?? null
            }));
            if (optimize) Object.defineProperty(compiled, 'optimization', {value: raw.optimization});
            Object.defineProperty(compiled, 'bagColumns', {value:raw.evaluate_bag_columns});
            Object.defineProperty(compiled, 'projection', {value: raw.columns.map((field,i) => ({...field, origin: raw.origins?.[i] ?? null}))});
            return Object.defineProperty(compiled, 'resultColumns', {value: columns});
        }
    };
}
