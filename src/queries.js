import {handleBagColumns} from './bag-column.js';
import {defer, pending, drain, beforeCommit} from './deferred.js';
import {finishRows} from './computed.js';
import {deferredRecord} from "./record-bag.js";
import {openCursor, serverFetch} from './query-cursor.js';
import {parameterMatches} from './parameter-tokens.js';
import {writeRows} from './table-io.js';
import {Bag} from '@genrojs/bag';
import {materialize, CachedSelection, cleanupCachedTables} from './cached-fetch.js';
import {sqlInsert, adaptImportRecord} from './import-runtime.js';
import {CompilerMethods, validateCompilerMethods} from './compiler-methods.js';
import {projectApplication} from './application.js';
import {own, record} from './sql-expressions.js';
import {rustRaw} from './rust-raw.js';
import {recordPlan} from './record-input.js';
import {lockTable} from './table-behaviors.js';
import {writeRecord, checkPkey, pkeyValue, newPkeyValue} from './write-runtime.js';
import {driverParameters} from './sql-parameters.js';
import {RecordNotFoundError, RecordMultipleRowsError, TransactionStateError, UnsupportedFeatureError} from './query-errors.js';

const GROUPING = ['group_by', 'rollup', 'cube', 'grouping_sets'];
const READ_OPTIONS = ['columns', 'where', 'sqlparams', 'order_by', 'limit', 'offset', 'distinct', ...GROUPING,
    'having', 'bagFields', 'addPkeyColumn', 'for_update', 'exclude_draft', 'exclude_logical_deleted', 'ignore_partition',
    'excludeLogicalDeleted', 'excludeDraft', 'ignorePartition'];

function checkedEnvironment(environment) {
    record(environment);
    // Match Python's reserved legacy keys, even when their value is empty or false.
    for (const key of Object.keys(environment)) {
        if (['sql_comment', 'sql_details'].includes(key) || /^env_[\p{L}\p{N}_]+_condition_[\p{L}\p{N}_]+$/u.test(key))
            throw new UnsupportedFeatureError(`environment key '${key}' is not available in this release`);
    }
    return environment;
}

const queues = new WeakMap();
function adapterState(adapter) {
    if (!queues.has(adapter)) queues.set(adapter, {tail: Promise.resolve(), transaction: null});
    return queues.get(adapter);
}
function enqueue(state, action) {
    const result = state.tail.then(action);
    state.tail = result.catch(() => {});
    return result;
}
/** Data-only source for worker-side compilation; no user code crosses the worker. */
export function querySource(builder) {
    return builder.toSource();
}
export function modelFromQuerySource(source, Builder) {
    const model = new Builder();
    const visit = (parent, nodes) => {
        for (const node of nodes) {
            if (!own(model.schema, node.tag)) throw new Error('Unknown model element');
            const child = parent[node.tag](node.attributes);
            visit(child, node.children);
        }
    };
    visit(model.root, source);
    return model;
}


export class ModelQueries {
    constructor(builder, adapter = null, scope = null, runtime = {}) {
        const application = projectApplication(builder, builder.constructor, {withModel: true});
        this.model = application.model;
        this.model.toMigration();
        this.dialect = this.model.implementation.split(':')[0];
        if (!['sqlite', 'postgres'].includes(this.dialect)) {
            throw new UnsupportedFeatureError(`Unsupported query dialect: ${this.dialect}`);
        }
        if (adapter?.dialect && adapter.dialect !== this.dialect) {
            throw new Error(`The ${adapter.dialect} adapter cannot execute a ${this.dialect} model`);
        }
        this.tables = application.tables;
        this.adapter = adapter;
        this.scope = scope;
        this.runtime = runtime;
        if ('readCompiler' in runtime) throw new TypeError('The Rust compiler cannot be replaced');
        Object.defineProperty(this, 'readCompiler', {
            value: Object.freeze(rustRaw(this.model.builder.toTytx(), this.dialect, !!scope))
        });
        this.compilerEnvironments = new WeakMap();
        this.defaultEnvironment = {};
        if (!scope) {
            record(runtime);
            for (const key of Object.keys(runtime)) if (!['environment', 'hooks', 'clock', 'uuid', 'methods', 'computed'].includes(key))
                throw new Error(`Unknown runtime option: ${key}`);
            validateCompilerMethods(this.tables, runtime.methods ?? {});
            for (const key of ['clock', 'uuid']) if (runtime[key] != null && typeof runtime[key] !== 'function')
                throw new TypeError(`${key} must be a function`);
            for (const [table, hooks] of Object.entries(record(runtime.hooks ?? {}))) {
                if (!this.tables.has(table)) throw new Error(`Unknown hook table: ${table}`);
                for (const [name, fn] of Object.entries(record(hooks))) {
                    if (!(name.startsWith('trigger_') || ['protect_update', 'protect_delete', 'protect_validate', 'protect_draft', 'newPkeyValue', 'adaptRecord', 'onFetch'].includes(name))
                        || typeof fn !== 'function') throw new TypeError(`Invalid hook: ${table}.${name}`);
                }
            }
        }
    }
    get currentTrigger() { return this.scope?.trigger ?? null; }
    get currentUser() { return this.environment().user ?? null; }
    environment() {
        return structuredClone(checkedEnvironment(this.scope?.environment ?? (typeof this.runtime.environment === 'function'
            ? this.runtime.environment() : this.runtime.environment ?? {})));
    }
    resolveTable(name, write) {
        let table = this.tables.get(name);
        if (!table) {
            const matches = [...this.tables.values()].filter(t => t.a.name === name);
            if (matches.length === 1) table = matches[0];
        }
        if (!table) throw new Error(`Unknown or ambiguous table: ${name}`);
        if (write && [...table.options.values()].some(o => o.spec.enabled !== false)) {
            throw new Error(`${name}: application hooks and options are not implemented for SQL-level writes`);
        }
        for (const c of table.columns.values()) {
            if (write && (c.children.some(n => n.tag !== 'relation') ||
                ['default', 'default_from', 'readOnly', 'unmodifiable',
                    'onInserting','onUpdating','onDeleting','onInserted','onUpdated','onDeleted','trigger_table']
                    .some(k => c.a[k] != null && c.a[k] !== false))) throw new Error(`${name}: write behavior not implemented at the SQL level`);
        }
        if (write && [...table.columns.values()].some(c => c.children.some(n =>
            ['onDelete', 'onUpdate'].some(k => n.a[k] != null) || Object.keys(n.a).some(k => k.startsWith('x_app_'))))) throw new Error('Relation hooks not implemented at the SQL level');
        return table;
    }
    // The environment of one compilation and the compiler methods that read it.
    compilerScope(requested) {
        const environment = checkedEnvironment(requested ?? this.scope?.environment ??
            (typeof this.runtime.environment === 'function' ? this.runtime.environment() : this.runtime.environment) ?? this.defaultEnvironment);
        if (!this.compilerEnvironments.has(environment)) this.compilerEnvironments.set(environment, new Map());
        const copy = structuredClone(environment);
        const methods = new CompilerMethods(this.tables, this.runtime.methods ?? {},
            structuredClone(copy), this.compilerEnvironments.get(environment));
        return {environment: copy, methods};
    }
    compile(request) {
        record(request);
        const {environment, methods} = this.compilerScope(request.environment);
        request = {...request, environment};
        const read = ['select', 'count'].includes(request.operation);
        if (!read && !['insert', 'update', 'delete'].includes(request.operation)) throw new Error('Unsupported query operation');
        const allowed = read ? ['operation', 'table', ...READ_OPTIONS, 'environment']
            : ['operation', 'table', 'values', 'pkey', 'old_record', 'ignore_partition', 'environment'];
        for (const name of Object.keys(request)) if (!allowed.includes(name)) throw new Error(`Unsupported query option: ${name}`);
        if (read && request.for_update && !this.scope) throw new UnsupportedFeatureError('Locking reads require an explicit transactional cycle');
        if (!read && this.dialect === 'postgres' && this.adapter?.readOnly !== false) throw new UnsupportedFeatureError('PostgreSQL queries are read-only');
        const table = this.resolveTable(request.table, !read && request.operation === 'insert');
        if (!read) return recordPlan(this, table, request.operation, request.values, {...request, methods});
        return this.readCompiler.compile({...request, table: table.key}, methods);
    }
    composeSelect(query, options, count = false) {
        const {environment, methods} = this.compilerScope();
        return this.readCompiler.compose(query, options, count, environment, methods);
    }
    async execute(request) {
        const compiled = this.compile(request);
        return this._executeCompiled(compiled, !['select', 'count'].includes(request.operation));
    }
    async _executeCompiled(compiled, write = false) {
        if (!this.adapter) throw new Error('No adapter bound');
        const state = adapterState(this.adapter);
        const params = this.dialect === 'postgres' ? compiled.params : driverParameters(compiled);
        if (this.scope) {
            return this._inScope(() => this.adapter.query(compiled.sql, params));
        }
        if (state.transaction) throw new TransactionStateError('Use the tx context for operations during a transaction');
        return enqueue(state, async () => {
            if (!write) return this.adapter.query(compiled.sql, params);
            await this.adapter.execute(this.dialect === 'postgres' ? 'BEGIN' : 'BEGIN IMMEDIATE');
            try {
                const rows = await this.adapter.query(compiled.sql, params);
                await this.adapter.execute('COMMIT');
                return rows;
            } catch (error) { await this.adapter.execute('ROLLBACK'); throw error; }
        });
    }
    _inScope(action) {
        const root = this.scope.root ?? this.scope;
        if (!this.scope.active || !root.active) return Promise.reject(new TransactionStateError('The transaction has ended'));
        return enqueue(this.scope, async () => {
            if (root.error) throw root.error;
            try { return await action(); }
            catch (error) { root.error = error; throw error; }
        });
    }
    async _writeRecord(name, operation, values, options = {}) {
        if (this.dialect === 'postgres' && this.adapter?.readOnly !== false) throw new UnsupportedFeatureError('PostgreSQL queries are read-only');
        record(options);
        for (const key of Object.keys(options)) if (!['pkey', 'old_record', 'ignore_partition', 'environment'].includes(key))
            throw new Error(`Unsupported write option: ${key}`);
        if (!this.scope) return this.transaction(tx => tx._writeRecord(name, operation, values, options));
        return this._inScope(async () => {
            const child = {active: true, tail: Promise.resolve(), root: this.scope.root ?? this.scope,
                environment: structuredClone(options.environment ?? this.environment()), trigger: this.scope.trigger};
            const db = new ModelQueries(this.model, this.adapter, child, this.runtime);
            try {
                const result = await writeRecord(db, db.resolveTable(name, false), operation, values, options);
                child.active = false;
                await child.tail;
                if (child.root.error) throw child.root.error;
                return result;
            } finally { child.active = false; await child.tail; }
        });
    }
    async _sqlInsert(name, source, options = {}) {
        if (this.dialect === 'postgres' && this.adapter?.readOnly !== false) throw new UnsupportedFeatureError('PostgreSQL queries are read-only');
        if (!this.scope) return this.transaction(tx => tx._sqlInsert(name, source, options));
        return this._inScope(async () => {
            const child = {active: true, tail: Promise.resolve(), root: this.scope.root ?? this.scope,
                environment: this.environment(), trigger: this.scope.trigger};
            const db = new ModelQueries(this.model, this.adapter, child, this.runtime);
            try {
                const result = await sqlInsert(db, db.resolveTable(name, false), source, options);
                await child.tail;
                if (child.root.error) throw child.root.error;
                return result;
            } finally {child.active = false; await child.tail;}
        });
    }
    deferToCommit(callback, ...args) {return defer(this.scope, 'before', callback, args);}
    deferAfterCommit(callback, ...args) {return defer(this.scope, 'after', callback, args);}
    deferredRaise(error) {pending(this.scope, error);}
    async transaction(callback) {
        if (typeof callback !== 'function') throw new TypeError('transaction requires a function');
        if (!this.adapter) throw new Error('No adapter bound');
        const state = adapterState(this.adapter);
        if (this.scope || state.transaction) throw new TransactionStateError('Nested transactions are not supported');
        const after = new Map();
        const value = await enqueue(state, async () => {
            const scope = {before: new Map(), after, pending: [], active: true, tail: Promise.resolve(), environment: this.environment()};
            const tx = new ModelQueries(this.model, this.adapter, scope, this.runtime);
            await this.adapter.execute(this.dialect === 'postgres' ? (this.adapter.readOnly === false ? 'BEGIN' : 'BEGIN READ ONLY') : 'BEGIN IMMEDIATE');
            state.transaction = scope;
            try {
                const result = await callback(tx);
                await beforeCommit(scope);
                scope.active = false;
                await this.adapter.execute('COMMIT');
                return result;
            } catch (error) {
                scope.active = false;
                await scope.tail;
                await this.adapter.execute('ROLLBACK');
                throw error;
            } finally { scope.active = false; state.transaction = null; }
        });
        // Release the adapter queue before a callback opens a new transaction.
        await drain(after);
        return value;
    }
    cleanupCachedTables(owner, cacheAdapter) {return cleanupCachedTables(cacheAdapter,owner);}
    table(name) {
        this.resolveTable(name, false);
        const query = (options = {}) => new SqliteQuery(this, name, options);
        return {
            tsQuery: (querystring = null, options = {}) =>
                new SqliteQuery(this, name, {...options, querystring}, {search:'tsQuery'}),
            vectorQuery: (field, vector, options = {}) =>
                new SqliteQuery(this, name, {...options, field, vector}, {search:'vectorQuery'}),
            hybridQuery: (querystring, options = {}) =>
                new SqliteQuery(this, name, {...options, querystring}, {search:'hybridQuery'}),
            embeddingJobs: async (field, {limit=100, after=null}={}) => {
                const task=this.readCompiler.embeddingTask({table:name, field, limit, after});
                const rows=await query(task.options).fetch();
                return rows.map(row=>({...task.profile,table:name,field,pkey:row[task.pk],text:row[field],
                    source_hash:row[field+'_hash'],previous:row[field+'_emb_hash']}));
            },
            storeEmbedding: async (job,vector) => {
                if (!this.scope) return this.transaction(tx=>tx.table(name).storeEmbedding(job,vector));
                if (this.adapter.readOnly !== false) throw new UnsupportedFeatureError('PostgreSQL queries are read-only');
                const task=this.readCompiler.embeddingTask({table:name,field:job.field,job,vector});
                if (!task || !(await query(task.options).fetch()).length) return false;
                const plan=this.readCompiler.record(task.write,this.environment());
                return (await this._executeCompiled(plan,true)).length===1;
            },
            cached: (key, cacheAdapter) => new CachedSelection(cacheAdapter,name,key,this),
            sql_update: async (values, options = {}) => {
                await this.execute({...options, operation: 'update', table: name, values});
            },
            sql_delete: async (values, options = {}) => {
                await this.execute({...options, operation: 'delete', table: name, values});
            },
            sql_insert: (source, options) => this._sqlInsert(name, source, options),
            lock: options => lockTable(this, this.resolveTable(name, false), options),
            checkPkey: values => checkPkey(this, this.resolveTable(name, false), values),
            newPkeyValue: values => newPkeyValue(this, this.resolveTable(name, false), values),
            pkeyValue: values => pkeyValue(this, this.resolveTable(name, false), values),
            adaptRecord: values => adaptImportRecord(this, this.resolveTable(name, false), values),
            record: (pkey, options) => deferredRecord(this,name,pkey,options),
            insertOrUpdate: values => this._writeRecord(name, 'insertOrUpdate', values),
            insert: (values, options) => this._writeRecord(name, 'insert', values, options),
            update: (values, options) => this._writeRecord(name, 'update', values, options),
            delete: (values, options) => this._writeRecord(name, 'delete', values, options),
            query,
        };
    }
}

/**
 * The rows of one table query, of a query on a query or of a set operation.
 * JavaScript has no operator overloading: union, unionAll, intersect and except
 * are the Python operators +, |, & and -.
 */
class SqliteQuery {
    #compiledQuery;
    constructor(db, table, options = {}, source = null) {
        if (typeof options === 'string') options = {columns: options};
        if (!source || source instanceof SqliteQuery) {
            const params = new Set();
            for (const k of READ_OPTIONS) if (typeof options[k] === 'string') {
                for (const match of parameterMatches(options[k])) params.add(match.groups.parameter);
            }
            options = {...options};
            for (const key of Object.keys(options)) if (!READ_OPTIONS.includes(key) && params.has(key)) {
                if (own(options.sqlparams ?? {},key)) throw new Error('Duplicate parameter '+key);
                options.sqlparams={...options.sqlparams,[key]:options[key]};
                delete options[key];
            }
        }
        const groups = GROUPING.filter(k => options[k] != null);
        if (groups.length > 1) throw new Error('Use only one of group_by, rollup, cube and grouping_sets');
        if (groups.length && options.for_update)
            throw new UnsupportedFeatureError('for_update is incompatible with grouping');
        this.db = db; this.table = table; this.options = structuredClone(options); this.source = source;
        this.#compiledQuery = source ? null : db.compile(this.request());
    }
    request(extra = {}, count = false) {
        const operation = count ? 'count' : 'select';
        return structuredClone({...this.options, ...extra, operation, table: this.table});
    }
    /** The compiled query, built on first access for a composed query. */
    #plan() {
        this.#compiledQuery ??= this.compile();
        return this.#compiledQuery;
    }
    get compiled() {
        const plan = this.#plan();
        // The native path reuses its plan for fetch(). Keep inspection side-effect free.
        const copy = structuredClone(plan);
        if (plan.optimization) Object.defineProperty(copy, 'optimization', {value: plan.optimization});
        return Object.defineProperty(copy, 'resultColumns',
            {value: structuredClone(plan.resultColumns)});
    }
    /** Ordered result descriptors, available without executing the SELECT. */
    get columns() {
        const plan = this.#plan();
        const hidden = plan.projection?.[0]?.computed?.hidden ?? [];
        return plan.resultColumns.filter(c=>!hidden.includes(c.name)).map(field => ({...field}));
    }
    compile(extra = {}, count = false) {
        if (!this.source) return this.db.compile(this.request(extra, count));
        return this.db.composeSelect(this, {...this.options, ...extra}, count);
    }
    rawPlan(extra = {}, count = false) {
        if (!this.db.scope && this.db.runtime.environment == null &&
            !count && !Object.keys(extra).length) return this.#plan();
        return this.compile(extra,count);
    }
    async rows(extra = {}, count = false) {
        const plan = this.rawPlan(extra,count);
        const rows = await this.db._executeCompiled(plan);
        return count ? rows : this.afterRead(rows, plan);
    }
    afterRead(rows, plan) {
        handleBagColumns(rows, plan.bagColumns);
        return finishRows(this.db,this.table,rows,plan.projection?.[0]?.computed);
    }
    /** Select from the exposed rows of this query. */
    query(options = {}) { return new SqliteQuery(this.db, this.table, options, this); }
    #grouped(key, dimensions) {
        if (this.source && !(this.source instanceof SqliteQuery))
            throw new Error('Call query() before ' + key);
        if (this.options[key] != null) throw new Error('Use only one of group_by, rollup, cube and grouping_sets');
        return new SqliteQuery(this.db, this.table, {...this.options, [key]: dimensions}, this.source);
    }
    rollup(dimensions) { return this.#grouped('rollup', dimensions); }
    cube(dimensions) { return this.#grouped('cube', dimensions); }
    grouping_sets(sets) { return this.#grouped('grouping_sets', sets); }
    cte(name, {materialized = null} = {}) {
        return new SqliteQuery(this.db, this.table, {}, {cte: this, name, materialized});
    }
    combine(other, operation) {
        if (!(other instanceof SqliteQuery)) throw new TypeError('A set operation requires a query');
        if (this.db !== other.db) throw new Error('Set operations require queries on the same session');
        return new SqliteQuery(this.db, this.table, {}, {operation, left: this, right: other});
    }
    union(other) { return this.combine(other, 'UNION'); }
    unionAll(other) { return this.combine(other, 'UNION ALL'); }
    intersect(other) { return this.combine(other, 'INTERSECT'); }
    except(other) { return this.combine(other, 'EXCEPT'); }
    #bindings({sqlparams,...bindings}={}) {
        if (sqlparams != null && (typeof sqlparams !== 'object' || Array.isArray(sqlparams)))
            throw new TypeError('Query parameters must be mappings');
        const duplicates = Object.keys(bindings).filter(key => own(sqlparams ?? {}, key));
        if (duplicates.length) throw new Error('Duplicate parameter declarations: ' + duplicates.sort().join(', '));
        return sqlparams || Object.keys(bindings).length ?
            {sqlparams:{...this.options.sqlparams,...sqlparams,...bindings}} : {};
    }
    cursor(options = {}) {return openCursor(this, false, this.#bindings(options));}
    servercursor(options = {}) {return openCursor(this, true, this.#bindings(options));}
    serverfetch(arraysize = 30, options = {}) {return serverFetch(this, arraysize, this.#bindings(options));}
    async *iterfetch(arraysize = 30, options = {}) {
        const [,chunks] = await this.serverfetch(arraysize, options);
        yield* chunks;
    }
    fetch(options = {}) {
        const {destinationName, cacheAdapter, destination, format, row_factory, sqlparams, ...bindings} = options;
        if (destination !== undefined && destinationName !== undefined) throw new Error('Conflicting destinations');
        if (format && destination === undefined) throw new Error('format requires a destination');
        const extra = this.#bindings({sqlparams,...bindings});
        if (destinationName !== undefined)
            return materialize(cacheAdapter,this.table,this.compile(extra),destinationName,this.options.columns,this.db.dialect);
        if (destination !== undefined) return writeRows(destination, this.iterfetch(1000,extra),format);
        const rows=this.rows(extra);
        if (!row_factory || row_factory === Object) return rows;
        return rows.then(data=>data.map(row=>row_factory===Array ? Object.values(row) : row_factory(row)));
    }
    #pkeyField(rows) {
        const key = this.db.resolveTable(this.table, false).a.pkey;
        if (!rows.length) return key;
        if (own(rows[0], 'pkey')) return 'pkey';
        if (!own(rows[0], key)) throw new Error('Select the primary key or use addPkeyColumn');
        return key;
    }
    async fetchPkeys(options = {}) {
        const rows = await this.rows(this.#bindings(options)), key = this.#pkeyField(rows);
        return rows.map(row => row[key]);
    }
    async fetchAsJson(options = {}) {
        return JSON.stringify(await this.rows(this.#bindings(options)), (_, v) => typeof v === 'bigint' ? String(v) : v);
    }
    async fetchAsDict(key = null, {pkeyOnly = false,...options} = {}) {
        const rows = await this.rows(this.#bindings(options));
        const pk = !key || pkeyOnly ? this.#pkeyField(rows) : null;
        return new Map(rows.map(row => {
            if (!own(row, key ?? pk)) throw new Error('Missing result field: ' + key);
            return [row[key ?? pk], pkeyOnly ? row[pk] : row];
        }));
    }
    async fetchAsBag(key = null,options = {}) {
        const rows = await this.rows(this.#bindings(options)), result = new Bag();
        key ??= this.#pkeyField(rows);
        rows.sort((a,b) => a[key] < b[key] ? -1 : a[key] > b[key] ? 1 : 0);
        for (const row of rows) {
            if (!own(row, key)) throw new Error('Missing result field: ' + key);
            result.setItem(String(row[key]), null, {...row});
        }
        return result;
    }
    async fetchGrouped(key = null, {asBag = false,...options} = {}) {
        const rows = await this.rows(this.#bindings(options)), groups = new Map();
        key ??= this.#pkeyField(rows);
        for (const row of rows) {
            if (!own(row, key)) throw new Error('Missing result field: ' + key);
            if (!groups.has(row[key])) groups.set(row[key], []);
            groups.get(row[key]).push(row);
        }
        if (!asBag) return groups;
        const result = new Bag();
        for (const [k,v] of groups) result.setItem(String(k), v);
        return result;
    }
    sql_update(values, options = {}) {return this.#directWrite('update',record(values),options);}
    sql_delete(options = {}) {return this.#directWrite('delete',{},options);}
    async #directWrite(operation,values,{ignore_partition=false,sqlparams={},...bindings}={}) {
        if (this.source || GROUPING.some(k => this.options[k] != null) || this.options.having) throw new UnsupportedFeatureError('Composed or grouped queries are read-only');
        if (this.db.dialect === 'postgres' && this.db.adapter?.readOnly !== false)
            throw new UnsupportedFeatureError('PostgreSQL queries are read-only');
        const table=this.db.resolveTable(this.table,false);
        const {environment,methods}=this.db.compilerScope();
        const selection=this.request({environment,sqlparams:{...this.options.sqlparams,...sqlparams,...bindings}});
        const compiled=recordPlan(this.db,table,operation,values,{selection,environment,ignore_partition,methods});
        return (await this.db._executeCompiled(compiled,true)).length;
    }
    async update(updater) { return this.#writeSelection('update', updater); }
    async delete() { return this.#writeSelection('delete'); }
    async #writeSelection(operation, updater) {
        if (this.source || GROUPING.some(k => this.options[k] != null) || this.options.having)
            throw new UnsupportedFeatureError('Composed or grouped queries are read-only');
        if (this.db.dialect !== 'sqlite' && this.db.adapter?.readOnly !== false) throw new UnsupportedFeatureError('PostgreSQL queries are read-only');
        const run = async tx => {
            const table = tx.table(this.table), model = tx.resolveTable(this.table, false);
            const columns = [...model.columns.keys()].map(k => '$' + k).join(',');
            const rows = await table.query({...this.options, columns, bagFields:true, for_update:true}).fetch();
            const keys = [];
            for (const old of rows) {
                if (operation === 'delete') {
                    await table.delete(old[model.a.pkey] ?? old);
                    continue;
                }
                const row = structuredClone(old);
                if (typeof updater === 'function') await updater(row);
                else Object.assign(row, record(updater));
                await table.update(row, {old_record:old});
                keys.push(row[model.a.pkey]);
            }
            return operation === 'delete' ? rows : keys;
        };
        if (!this.db.scope) return this.db.transaction(run);
        try { return await run(this.db); }
        catch (error) { (this.db.scope.root ?? this.db.scope).error = error; throw error; }
    }
    async fetchRecord(ignoreMissing = false, options = {}) {
        if (typeof ignoreMissing === 'object') ({ignoreMissing=false,...options}=ignoreMissing);
        const rows = await this.rows({...this.#bindings(options),...(this.options.order_by ? {limit:1} : {})});
        if (!rows.length) { if (ignoreMissing) return null; throw new RecordNotFoundError(); }
        if (rows.length > 1) throw new RecordMultipleRowsError();
        return rows[0];
    }
    async count(options = {}) {
        const rows = await this.rows(this.#bindings(options), true);
        return rows.length === 1 && own(rows[0], 'gnr_row_count') ? Number(rows[0].gnr_row_count) : rows.length;
    }
    describe(language = 'en') {
        if(typeof language!=='string') throw new TypeError('Expected a language');
        const {environment,methods}=this.db.compilerScope();
        return this.db.readCompiler.compose(this,this.options,false,environment,methods,language);
    }
    async exists(options = {}) {
        const extra=this.#bindings(options);
        if (!this.source && this.options.limit==null) extra.limit=1;
        return (await this.rows(extra)).length>0;
    }
}
