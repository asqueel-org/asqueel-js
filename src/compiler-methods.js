import {record} from './sql-expressions.js';
import {UnsupportedFeatureError} from './query-errors.js';

export function validateCompilerMethods(tables, methods) {
    for (const [table, handlers] of Object.entries(record(methods))) {
        if (!tables.has(table)) throw new Error(`Unknown callback table: ${table}`);
        for (const [name, method] of Object.entries(record(handlers)))
            if (!/^(sql_formula_|subquery_|env_|formulaColumn_).+/.test(name) || typeof method !== 'function')
                throw new TypeError(`Invalid compiler callback: ${table}.${name}`);
    }
}

/** Synchronous SqlTable compiler methods; functions never enter the model JSON. */
export class CompilerMethods {
    constructor(tables, methods, environment, cache = new Map()) {
        this.tables = tables; this.methods = methods; this.environment = environment;
        this.cache = cache; this.owners = new Map();
    }
    owner(table) {
        if (!this.owners.has(table.key)) {
            const owner = {fullname: table.key, name: table.a.name, db: {
                currentEnv: this.environment,
                table: name => {
                    const target = this.tables.get(name) ?? this.tables.get(`${table.namespace}.${name}`);
                    if (!target) throw new Error(`Unknown callback table: ${name}`);
                    return this.owner(target);
                },
            }};
            for (const name of Object.keys(this.methods[table.key] ?? {}))
                owner[name] = (...args) => this.call(table, name, ...args);
            this.owners.set(table.key, owner);
        }
        return this.owners.get(table.key);
    }
    call(table, name, ...args) {
        const method = this.methods[table.key]?.[name];
        if (typeof method !== 'function') throw new UnsupportedFeatureError(
            `${table.key}: ${name.startsWith('env_') ? `#ENV(${name.slice(4)}) ` : ''}missing callback ${name}`);
        const value = method.apply(this.owner(table), args);
        if (value != null && typeof value.then === 'function') {
            // An async handler is invalid even if it would resolve immediately.
            Promise.resolve(value).catch(() => {});
            throw new TypeError(`${table.key}.${name}: compilation requires synchronous callbacks`);
        }
        return value;
    }
    columns(table) {
        const names = Object.keys(this.methods[table.key] ?? {}).filter(n => n.startsWith('formulaColumn_')).sort();
        if (!names.length) return new Map();
        const key = '_virtual_columns_' + table.key.replaceAll('.', '_');
        if (!this.cache.has(key)) {
            const declarations = {};
            for (const method of names) {
                const result = this.call(table, method);
                for (const declaration of Array.isArray(result) ? result : [result]) {
                    const {name, ...attrs} = structuredClone(record(declaration));
                    if (typeof name !== 'string' || !name) throw new TypeError(`${method}: missing column name`);
                    if (table.columns.has(name) || table.virtual.has(name) || table.composites.has(name))
                        throw new Error(`${table.key}.${name}: ${method} redefines a declared column`);
                    Object.defineProperty(declarations, name, {value: attrs, enumerable: true, configurable: true});
                }
            }
            this.cache.set(key, declarations);
        }
        const declarations = structuredClone(this.cache.get(key));
        this.environment[key] = declarations;
        return new Map(Object.entries(declarations).map(([name, attrs]) => [name.toLowerCase(),
            {tag: 'formulaColumn', label: name, a: attrs, children: []}]));
    }
}

/** One trusted model snapshot per compilation. Only Rust decides which
 * formula, environment or subquery method is required. Never copy method
 * definitions or a previous tenant's values into user options. */
export function applicationInputs(host, request) {
    if (!host || !Object.keys(host.methods).length) return null;
    const columns = Object.create(null), methods = Object.create(null);
    const loaded = new Map();
    function load(table) {
        if (!table || loaded.has(table.key)) return;
        const dynamic = host.columns(table);
        loaded.set(table.key, dynamic);
        if (dynamic.size) columns[table.key] = [...dynamic.values()].map(({label, a}) => ({...a, name: label}));
    }
    for (const step of request.steps ?? [request]) {
        if (!step.table) continue;
        const table = host.tables.get(step.table);
        load(table);
        const opts = step.options ?? step;
        for (const key of ['columns','where','group_by','having','order_by']) {
            if (typeof opts[key] !== 'string') continue;
            for (const [, relation] of opts[key].matchAll(/@(\w+)\./g)) {
                const join = table?.relations.get(relation)?.joiner;
                if (join?.mode === 'O') load(host.tables.get(join.one_relation.split('.').slice(0, 2).join('.')));
            }
        }
    }
    return {
        data: {columns, methods},
        supply({table, method}) {
            const owner = host.tables.get(table);
            if (!owner || !Object.hasOwn(host.methods[table] ?? {}, method)) return false;
            const supplied = methods[table] ??= Object.create(null);
            if (Object.hasOwn(supplied, method)) return false;
            if (method.startsWith('sql_formula_')) {
                load(owner);
                const name = method.slice('sql_formula_'.length);
                const column = owner.virtual.get(name) ?? loaded.get(table).get(name.toLowerCase());
                if (!column || column.a.sql_formula !== true) return false;
                const attrs = structuredClone(column.a);
                attrs.sql_formula = host.call(owner, method, attrs);
                supplied[method] = attrs;
            } else if (method.startsWith('subquery_')) {
                const mapping = record(host.call(owner, method));
                supplied[method] = mapping;
                load(host.tables.get(mapping.table));
            } else if (method.startsWith('env_')) {
                supplied[method] = host.call(owner, method);
            } else return false;
            return true;
        }
    };
}
