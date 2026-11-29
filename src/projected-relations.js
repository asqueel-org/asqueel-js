/** Prove a forward join from the columns actually exposed by every set operand. */
import {names} from './structures.js';
import {q, columnName} from './sql-expressions.js';

// An origin is {source, scope}: scope tells apart two instances of the same table reached by different joins.
export const originKey = origin => origin ? JSON.stringify([origin.source, origin.scope]) : 'null';

export const tableOf = (tables, path) => tables.get(path.split('.').slice(0, 2).join('.'));

const columnOf = (table, name) => table.columns.get(name) ?? table.virtual.get(name) ?? table.composites.get(name);

export function forwardEdge(tables, source) {
    const table = tableOf(tables, source);
    if (!table) return null;
    return [...table.relations.values()].find(relation => relation.kind !== 'virtual'
        && relation.joiner?.mode === 'O' && relation.joiner.many_relation === source) ?? null;
}

class ProjectedRelation {
    constructor(target, insensitive, tokens) {
        this.target = target; this.insensitive = insensitive; this.tokens = tokens;
    }
    common(other) {
        if (other == null || this.target !== other.target || this.insensitive !== other.insensitive
            || this.tokens.length !== other.tokens.length) return null;
        const parts = [];
        for (let i = 0; i < this.tokens.length; i++) {
            const left = this.tokens[i], right = other.tokens[i];
            if (left.slots && right.slots) {
                const slots = new Set([...left.slots].filter(slot => right.slots.has(slot)));
                if (!slots.size || left.dtype !== right.dtype || left.collation !== right.collation) return null;
                parts.push({...left, slots});
            } else if (typeof left === 'string' ? left === right : left.sqlname != null && left.sqlname === right.sqlname) {
                parts.push(left);
            } else return null;
        }
        return new ProjectedRelation(this.target, this.insensitive, parts);
    }
    sql(fields, outerAlias, targetAlias) {
        return this.tokens.map(token => {
            if (token.slots) return `${q(outerAlias)}.${q(fields[Math.min(...token.slots)].name)}`;
            if (token.sqlname != null) return `${q(targetAlias)}.${q(token.sqlname)}`;
            return token;
        }).join(' ');
    }
}

function relationAt(tables, origins, slot) {
    const anchor = origins[slot];
    if (anchor == null) return null;
    const table = tableOf(tables, anchor.source), name = anchor.source.split('.').at(-1);
    const edge = forwardEdge(tables, anchor.source);
    if (!edge) return null;
    const joiner = edge.joiner;
    // An empty object is false in Python, as in joiner.get('resolver_kwargs').
    const set = value => value != null && value !== false && value !== '' && !(typeof value === 'object' && !Object.keys(value).length);
    if (['external_relation', 'storefield', 'resolver_kwargs'].some(key => set(joiner[key]))) return null;
    // The base navigation of asqueel-js does not support custom join conditions.
    if (['join_on', 'cnd', 'between'].some(key => joiner[key])) throw new Error('Custom relation conditions are not supported');
    const target = tableOf(tables, joiner.one_relation);
    const local = field => {
        const column = field === name ? columnOf(table, field) : table.columns.get(field);
        if (!column) return null;
        let slots;
        // Repeated projections of one FK can represent different FKs in another operand.
        // The navigated slot is always its own key.
        if (field === name) slots = new Set([slot]);
        else {
            const wanted = originKey({source: `${table.key}.${field}`, scope: anchor.scope});
            slots = new Set(origins.flatMap((origin, i) => originKey(origin) === wanted ? [i] : []));
        }
        if (!slots.size) return null;
        return {slots, dtype: column.a.dtype ?? null, collation: column.a.collation ?? null};
    };
    const remoteName = joiner.one_relation.split('.').at(-1);
    const localColumns = names(table.composites.get(name)?.a.columns ?? name);
    const remoteColumns = names(target.composites.get(remoteName)?.a.columns ?? remoteName);
    if (localColumns.length !== remoteColumns.length) throw new Error('Incompatible relation keys');
    const parts = [];
    for (let i = 0; i < localColumns.length; i++) {
        const left = local(localColumns[i]), distant = target.columns.get(remoteColumns[i]);
        if (left == null || !distant) return null;
        const right = {sqlname: columnName(distant)};
        if (parts.length) parts.push('AND');
        if (joiner.case_insensitive === 'Y') parts.push('LOWER', '(', left, ')', '=', 'LOWER', '(', right, ')');
        else parts.push(left, '=', right);
    }
    if (!parts.length) return null;
    return new ProjectedRelation(joiner.one_relation, joiner.case_insensitive ?? null, parts);
}

export function commonRelation(tables, origins, slot) {
    let result = relationAt(tables, origins[0], slot);
    for (const branch of origins.slice(1)) {
        if (result == null) break;
        result = result.common(relationAt(tables, branch, slot));
    }
    return result;
}
