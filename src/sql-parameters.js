import {scalar} from './sql-expressions.js';
import {parameterMatches, substituteParameters} from './parameter-tokens.js';

/** Keep collection slots separate from caller bindings, as in the Python adapter. */
export function prepareParameters(sql, values = {}, environment = {}) {
    const params = Object.assign(Object.create(null), structuredClone(values));
    sql = sql.replaceAll('\\:', '\x01');
    for (const match of parameterMatches(sql)) {
        const name = match.groups.parameter;
        if (!Object.hasOwn(params, name)) params[name] = name.startsWith('env_') ? environment[name.slice(4)] ?? null : null;
    }
    let serial = 0;
    for (const [name, value] of Object.entries(params)) {
        if (Array.isArray(value)) {
            if (!/^[A-Za-z_]\w*$/.test(name)) throw new Error('Invalid collection parameter name');
            let names;
            do {
                serial++;
                names = value.map((_, i) => `__asq_l${serial}_${i}`);
            } while (names.some(key => Object.hasOwn(params, key)));
            delete params[name];
            names.forEach((key, i) => { params[key] = scalar(value[i]); });
            const expanded = names.length ? `(${names.map(key => ':' + key).join(',')})` : '(SELECT NULL WHERE 1=0)';
            sql = substituteParameters(sql, match => match.groups.parameter === name ? expanded : match[0]);
        } else params[name] = scalar(typeof value === 'string' && /^\\[$@]/.test(value) ? value.slice(1) : value);
    }
    sql = sql.replace(/(\(*)(["\w]["\w.]*) +IS +(NOT +)?(TRUE|FALSE)/gi,
        (_, prefix, expression, not, truth) => `${prefix}(${expression} IS ${not ? '' : 'NOT '}NULL ${not ? 'OR' : 'AND'} ${expression} ${not ? '!=' : '='}${truth.toUpperCase() === 'TRUE' ? 1 : 0})`);
    return {sql: sql.replaceAll('\x01', ':'), params: structuredClone(params)};
}

/** Bind PostgreSQL parameters in order of appearance, including repeated names. */
export function preparePostgresParameters(sql, values = {}, environment = {}) {
    const params = [];
    const slots = new Map();
    let statement = '', position = 0;
    for (const match of parameterMatches(sql)) {
        statement += sql.slice(position, match.index);
        position = match.index + match[0].length;
        const name = match.groups.parameter;
        const value = Object.hasOwn(values, name) ? values[name] :
            name.startsWith('env_') ? environment[name.slice(4)] ?? null : null;
        if (!slots.has(name)) {
            const bound = Array.isArray(value) ? value.map(scalar) :
                scalar(typeof value === 'string' && /^\\[$@]/.test(value) ? value.slice(1) : value);
            params.push(bound);
            slots.set(name, `$${params.length}`);
        }
        const placeholder = slots.get(name);
        // PostgreSQL infers the array's element type from the left operand. This
        // preserves IN and NOT IN for empty arrays, including integer identifiers.
        const membership = Array.isArray(value) && /\b(NOT\s+)?IN\s*(\(\s*)?$/i.exec(statement);
        if (membership) {
            if (membership[2]) {
                const close = /^\s*\)/.exec(sql.slice(position));
                if (!close) throw new Error('A collection must be the only parameter in its IN list');
                position += close[0].length;
            }
            const operator = membership[1] ? '<> ALL' : '= ANY';
            statement = statement.slice(0, membership.index) + `${operator}(${placeholder})`;
        } else {
            statement += placeholder;
        }
    }
    return {sql: statement + sql.slice(position), params};
}

/** Drivers only receive live placeholders; Python permits extra, unused kwargs. */
export function driverParameters({sql, params}) {
    const used = new Set([...parameterMatches(sql)].map(m => m.groups.parameter));
    return Object.fromEntries([...used].map(name => [`:${name}`, typeof params[name] === 'boolean' ? Number(params[name]) : params[name]]));
}
