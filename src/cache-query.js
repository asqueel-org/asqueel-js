import {finishRows} from './computed.js';
export function visible(fields) {
    const hidden = new Set(fields.flatMap(field=>field.computed?.hidden ?? []));
    return fields.filter(field=>!hidden.has(field.name));
}
import {splitClauses} from './sqlite-conversion.js';

const aggregate = /\b(?:count|sum|avg|min|max|string_agg|array_agg|json_agg|bool_and|bool_or)\s*\(/i;

export function describe(compiled, expressions) {
    const fields = compiled.projection;
    const terms = splitClauses(expressions || '*');
    const names = new Set(['_rowidx', '_sortidx']);
    const columns = fields.map(({name,dtype,source,origin,ui,encrypted}, i) => {
        if (encrypted) throw new Error('Cannot materialize encrypted columns');
        if (!name || names.has(name)) throw new Error('Reserved or duplicate cached column');
        names.add(name);
        const kind = source ? 'column' :
            terms.length === fields.length && aggregate.test(terms[i]) ? 'aggregate' : 'expression';
        return {name,dtype,source,origin,ui,kind,...(fields[i].computed ? {computed:fields[i].computed} : {})};
    });
    columns.push({name:'_rowidx', dtype:'L', source:null, origin:null, ui:{}, kind:'technical'});
    return JSON.stringify({version:1, columns});
}

// The Rust compiler resolves joins from logical origins. Never infer a key from its alias.
export function restore(row, physical, db) {
    const data = row.projection ? JSON.parse(row.projection) : {
        version:1, columns:physical.map(({name,text}) => ({
            name, dtype:name === '_rowidx' ? 'L' : text ? 'T' : null,
            source:null, origin:null, ui:{}, kind:name === '_rowidx' ? 'technical' : 'expression'
        }))
    };
    if (data.version !== 1 || data.columns.length !== physical.length ||
        physical.some(({name},i) => data.columns[i].name !== name))
        throw new Error('Cached projection changed. Recreate the cached fetch');
    for (const field of data.columns) {
        const {source} = field.origin ?? {};
        const table = source && db.tables.get(source.slice(0,source.lastIndexOf('.')));
        const joiner = table?.relations.get(source.split('.').at(-1))?.joiner;
        const key = joiner?.one_relation;
        const relation = key && joiner.mode === 'O'
            ? {target:key.slice(0,key.lastIndexOf('.')),key,fields:[field.name]} : null;
        if (field.relation && field.relation.fields.length === 1 && field.relation.key !== relation?.key)
            throw new Error('Cached relation changed. Recreate the cached fetch');
        field.relation ??= relation;
    }
    return data.columns;
}

function readOptions(value) {
    const options = typeof value === 'string' ? {columns:value} : structuredClone(value);
    if (options.for_update || options.destinationName || options.operation)
        throw new Error('Cached selections are read-only');
    for (const [alias,name] of [['start','offset'],['count','limit']]) {
        if (alias in options && name in options) throw new Error('Conflicting cache window');
        if (alias in options) options[name] = options[alias];
        delete options[alias];
        const n = options[name];
        if (n != null && (!Number.isSafeInteger(n) || n < (name === 'limit' ? 1 : 0)))
            throw new Error('Invalid cache window');
    }
    return options;
}

const version = row => JSON.stringify([row.cache_version,row.sort_order_by,row.search_seed,row.projection]);

export class CachedQuery {
    #read;
    #layers;
    #revision;
    constructor(read, options, revision, layers = []) {
        this.#read = read;
        this.#layers = [...layers,readOptions(options)];
        this.#revision = layers.length ? revision : revision().then(version);
        // An unused query must never cause an unhandled rejection.
        this.#revision.catch(() => {});
    }
    query(options = {}) { return new CachedQuery(this.#read,options,this.#revision,this.#layers); }
    fetch(options = {}) {
        if (Object.keys(options).length) throw new Error('Cached selections are read-only');
        return this.#run(false);
    }
    count() { return this.#run(true); }
    get columns() { return this.#run(false,true); }
    #run(count, inspect = false) {
        return this.#read(async (adapter, db, row, fields) => {
            if (version(row) !== await this.#revision) throw new Error('Cached selection changed. Reopen the query');
            const steps = [{kind:'cached', table:row.tablename, physical:row.sqltable,
                sort:row.sort_sqltable, columns:fields}];
            for (const options of structuredClone(this.#layers)) {
                const last = steps.length === this.#layers.length;
                if (count && last) {
                    delete options.limit;
                    delete options.offset;
                    delete options.order_by;
                }
                if (steps.length === 1) {
                    const grouped = options.group_by || options.rollup || options.cube || options.grouping_sets ||
                        options.having || options.distinct ||
                        aggregate.test(options.columns);
                    if (!options.columns || options.columns.trim() === '*')
                        options.columns = visible(fields).map(f => '$'+f.name).join(', ');
                    if (!(count && last) && !grouped && !options.order_by) {
                        const index = row.sort_sqltable ? '_sortidx' : '_rowidx';
                        options.order_by = '$'+index;
                        if (!options.where) {
                            const start = options.offset ?? 0;
                            options.where = '$'+index+' >= '+start;
                            if (options.limit != null) options.where += ' AND $'+index+' < '+(BigInt(start)+BigInt(options.limit));
                            delete options.offset;
                            delete options.limit;
                        }
                    }
                }
                steps.push({kind:'derived',parent:steps.length-1,options});
            }
            const {environment,methods} = db.compilerScope();
            const plan = db.readCompiler.compile({operation:count?'count':'select',steps,environment},methods);
            if (inspect) return plan.resultColumns.filter(c=>!plan.projection?.[0]?.computed?.hidden.includes(c.name));
            const rows = await adapter.query(plan.sql,plan.params);
            return count ? Number(Object.values(rows[0])[0]) : finishRows(db,row.tablename,rows,plan.projection?.[0]?.computed);
        });
    }
}
