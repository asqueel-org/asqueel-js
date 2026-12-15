/** Compile a tree of SELECT scopes: a query on a query and the set operations. */
import {q, split} from './sql-expressions.js';
import {substituteParameters} from './parameter-tokens.js';
import {prepareParameters} from './sql-parameters.js';
import {UnsupportedFeatureError} from './query-errors.js';
import {commonRelation, forwardEdge, originKey, tableOf} from './projected-relations.js';

// The FROM of a derived scope until the inner SQL replaces it.
const FROM = '\u0000from\u0000';

// The column at the end of a model path, as Python Table.column(path) resolves it.
function columnAt(tables, table, path) {
    const parts = path.replace(/^\$/, '').split('.');
    for (const head of parts.slice(0, -1)) {
        const relation = table.relations.get(head.replace(/^@/, ''));
        if (!relation?.joiner) return null;
        const joiner = relation.joiner;
        table = tableOf(tables, joiner.mode === 'O' ? joiner.one_relation : joiner.many_relation);
    }
    return table.model.column(parts.at(-1));
}

function resultColumn(column, name) {
    const attrs = column?.attributes;
    return {name, dtype: column?.dtype ?? null, source: column?.fullname ?? null,
        name_long: attrs?.name_long ?? null, name_short: attrs?.name_short ?? null};
}

/** A scope that selects from the rows of an inner query. */
export function derivedContext(Base) {
    return class DerivedContext extends Base {
        setProjection(rows) {
            this.innerRows = rows;
            this.exposed = new Map(rows.fields.map(field => [field.name, field]));
            this.slots = new Map(rows.fields.map((field, i) => [field.name, i]));
            this.relationPlans = new Map();
        }
        get modelSource() { return false; }
        fromSQL() { return `${FROM} AS ${q(this.baseAlias)}`; }
        embeddable(value) {
            if (value.startsWith('$')) return this.exposed.has(value.slice(1));
            if (!value.startsWith('@')) return false;
            const slot = this.slots.get(value.split('.')[0].slice(1));
            return slot != null && this.innerRows.origins.some(row => commonRelation(this.tables, [row], slot));
        }
        policies(request, where) { return where ?? ''; }
        expandColumns(columns, bagFields) {
            if (Array.isArray(columns)) columns = columns.join(',');
            if (typeof columns !== 'string' || !columns.trim()) throw new Error('SELECT requires columns');
            columns = columns.replaceAll('  ', ' ').replaceAll('\n', '').replaceAll(' as ', ' AS ').replaceAll(' ,', ',');
            return split(columns).flatMap(raw => {
                if (raw === '*') return [...this.exposed.keys()].map(name => new RegExp(`^\\w+$`).test(name)
                    ? '$' + name : `${q(this.baseAlias)}.${q(name)} AS ${q(name)}`);
                if (raw.startsWith('*')) throw new Error('Advanced wildcard not supported');
                return [raw];
            }).join(',');
        }
        relation(field) {
            if (!this.slots.has(field)) throw new Error(`Column ${field} is not exposed by the inner query`);
            if (!this.relationPlans.has(field))
                this.relationPlans.set(field, commonRelation(this.tables, this.innerRows.origins, this.slots.get(field)));
            const relation = this.relationPlans.get(field);
            if (relation == null) throw new Error(`No unambiguous projected relation for @${field}: each branch must `
                + 'expose the same target key, join predicate and its source columns');
            return relation;
        }
        field(table, alias, name) {
            if (table !== this.table || alias !== this.baseAlias || this.manyColumns.has(name)) return super.field(table, alias, name);
            if (!this.exposed.has(name)) throw new Error(`Column ${name} is not exposed by the inner query`);
            return `${q(alias)}.${q(name)}`;
        }
        related(path, table, alias, returnTarget = false) {
            if (table !== this.table || alias !== this.baseAlias) return super.related(path, table, alias, returnTarget);
            const [head, ...rest] = path.split('.'), name = head.replace(/^@/, '');
            const relation = this.relation(name), target = tableOf(this.tables, relation.target);
            const key = `projected.${this.slots.get(name)}`;
            if (!this.joins.has(key)) {
                const targetAlias = `${this.aliasPrefix}${this.joins.size + 1}`;
                const condition = relation.sql(this.innerRows.fields, this.baseAlias, targetAlias);
                this.joins.set(key, {table: target, alias: targetAlias, condition});
            }
            const joined = this.joins.get(key).alias;
            if (!rest.length) {
                if (returnTarget) return {table: target, alias: joined};
                throw new Error(`Column ${path} requires a target field`);
            }
            return super.related(rest.join('.'), target, joined, returnTarget);
        }
        resultColumn(path, name) {
            if (this.exposed.has(path)) return {...this.exposed.get(path), name};
            const [head, ...tail] = path.split('.');
            const target = tableOf(this.tables, this.relation(head.slice(1)).target);
            return resultColumn(columnAt(this.tables, target, tail.join('.')), name);
        }
        expandMany(expression, table = this.table, projection = false) {
            if (expression && /@\w+\.(?:aggr|order_by)\s*\(/.test(expression))
                throw new UnsupportedFeatureError('A derived query exposes columns; aggregate the relation in its base query');
            return super.expandMany(expression, table, projection);
        }
    };
}

export function projectionFields(context) {
    return context.projectedFields.map(field => field.path == null ? resultColumn(null, field.name)
        : context.modelSource ? resultColumn(columnAt(context.tables, context.table, field.path), field.name)
            : context.resultColumn(field.path, field.name));
}

// Keep the serialized compiler contract (SQL and bindings) unchanged.
export function withFields(compiled, fields) {
    return Object.defineProperty(compiled, 'resultColumns', {value: fields});
}

function fieldsOf(context, compiler) {
    const fields = projectionFields(context);
    const names = fields.map(field => field.name), limit = compiler.maxNameLength;
    if (context.expandedCount !== names.length || names.length !== new Set(names).size)
        throw new Error('Composed query requires unique column names');
    if (limit != null && names.some(name => new TextEncoder().encode(name).length > limit))
        throw new Error(`Composed query requires column names of at most ${limit} bytes`);
    return fields;
}

// Trace a direct model field, and keep distinct instances reached by different joins.
function origin(tables, table, path, scope) {
    while (path) {
        path = path.replace(/^\$/, '');
        const dot = path.indexOf('.');
        if (dot >= 0) {
            const head = path.slice(0, dot), relation = table.relations.get(head.replace(/^@/, ''));
            if (!relation?.joiner) return null;
            const joiner = relation.joiner;
            table = tableOf(tables, joiner.mode === 'O' ? joiner.one_relation : joiner.many_relation);
            path = path.slice(dot + 1); scope = [...scope, head];
        } else if (table.columns.has(path) || table.composites.has(path)) {
            return {source: `${table.key}.${path}`, scope};
        } else {
            const column = table.virtual.get(path);
            if (!column || column.tag !== 'aliasColumn') return null;
            // A model alias can select a different relationship for the same scalar value.
            // Its declared forward edge applies.
            if (forwardEdge(tables, `${table.key}.${path}`)) return {source: `${table.key}.${path}`, scope};
            path = column.a.relation_path;
        }
    }
    return null;
}

const unique = branches => [...new Map(branches.map(branch => [JSON.stringify(branch.map(originKey)), branch])).values()];

function originsOf(context, inner, scope) {
    const paths = context.projectedFields.map(field => field.path);
    if (inner == null) return [paths.map(path => origin(context.tables, context.table, path, [scope]))];
    const added = paths.map(path => {
        if (!path?.startsWith('@')) return null;
        const [head, ...tail] = path.split('.');
        const table = tableOf(context.tables, context.relation(head.slice(1)).target);
        return origin(context.tables, table, tail.join('.'), [scope, head]);
    });
    return unique(inner.origins.map(branch => paths.map((path, i) => context.slots.has(path) ? branch[context.slots.get(path)] : added[i])));
}

function typeFamily(dtype) {
    if (['I', 'L', 'F', 'N', 'R', 'serial', 'serial4'].includes(dtype)) return 'numeric';
    if (['A', 'T', 'C'].includes(dtype)) return 'text';
    if (['D', 'DH', 'DHZ', 'DT'].includes(dtype)) return 'datetime';
    if (['H', 'HZ'].includes(dtype)) return 'time';
    return {B: 'boolean', jsonb: 'jsonb'}[dtype] ?? null;
}

function setFields(left, right) {
    if (left.length !== right.length) throw new Error('Set operation branches must expose the same number of columns');
    return left.map((a, i) => {
        const b = right[i], leftType = typeFamily(a.dtype), rightType = typeFamily(b.dtype);
        if (leftType && rightType && leftType !== rightType)
            throw new Error(`Incompatible types for set column ${a.name}: ${a.dtype} and ${b.dtype}`);
        if (a.source && a.source === b.source && a.dtype === b.dtype) return a;
        return {...resultColumn(null, a.name), dtype: a.dtype === b.dtype ? a.dtype : null};
    });
}

class Scopes {
    constructor(compiler) {
        this.compiler = compiler;
        this.params = {};
        this.serial = 0;
    }
    /** Render one scope. A part is a set operand or the inner query of a query on a query. */
    render(query, overrides = null, {part = false} = {}) {
        const source = query.source, options = structuredClone(overrides ?? query.options);
        if (part && !options.limit && !options.offset) {
            // The order of a part does not reach the result: render it without
            // ORDER BY, also without the table order. Limit and offset keep it.
            options.order_by = '';
        }
        if (options.for_update) throw new UnsupportedFeatureError('FOR UPDATE is not supported in composed reads');
        if (source?.operation) {
            const left = this.render(source.left, null, {part: true}), right = this.render(source.right, null, {part: true});
            const fields = setFields(left.fields, right.fields), setOperand = sql => this.compiler.setOperand(sql);
            return {sql: `${setOperand(left.sql)} ${source.operation} ${setOperand(right.sql)}`, fields,
                origins: unique([...left.origins, ...right.origins])};
        }
        for (const name of Object.keys(options))
            if (!this.compiler.readOptions.includes(name)) throw new Error(`Unsupported query option: ${name}`);
        const table = query.db.resolveTable(query.table, false), compiler = this.compiler;
        const args = [compiler.tables, table, options.sqlparams, compiler.environment, null, 't', null, compiler.methods];
        let context, inner = null;
        if (source == null) context = new compiler.contextClass(...args);
        else {
            if (options.addPkeyColumn || ['exclude_draft', 'exclude_logical_deleted', 'ignore_partition'].some(key => Object.hasOwn(options, key)))
                throw new UnsupportedFeatureError('Set row policies and pkey options on the base-table query');
            inner = this.render(source, null, {part: true});
            context = new compiler.derivedContextClass(...args);
            context.setProjection(inner);
        }
        context.compiler = compiler;
        const plan = compiler.selectPlan(context, {...options, operation: 'select', environment: compiler.environment});
        const prefix = `read${++this.serial}_`;
        let sql = substituteParameters(context.restore(plan.sql), match => {
            const name = match.groups.parameter;
            // An environment parameter stays shared by every scope, unless the query binds it.
            if (name.startsWith('env_') && !Object.hasOwn(context.params, name)) return match[0];
            this.params[prefix + name] = context.params[name] ?? null;
            return ':' + prefix + name;
        });
        const fields = fieldsOf(context, compiler);
        if (inner) sql = sql.replace(FROM, () => `(${inner.sql})`);
        return {sql, fields, origins: originsOf(context, inner, this.serial)};
    }
}

/** The compiler supplies the SQL that differs: set operands, output names and contexts. */
export function compileComposition(compiler, query, options, {count = false} = {}) {
    const scopes = new Scopes(compiler);
    let {sql, fields} = scopes.render(query, options);
    if (count) sql = `SELECT COUNT(*) AS gnr_row_count FROM (${sql}) AS counted`;
    const compiled = prepareParameters(sql, scopes.params, compiler.environment);
    return count ? compiled : withFields(compiled, fields);
}

