// Python semantics that the translated asqueel-migration modules need.
//
// The modules under src/migration/ translate asqueel-migration 0.4.0 one
// function at a time. Python builtins with no JavaScript counterpart map to
// the functions of this file. Each function names the Python construct it
// maps to.

const DEFAULTDICT_FACTORY = new WeakMap();

// Property names that JavaScript itself reads on any object. A read of these
// names must not create a key, or JSON.stringify and await add entries.
const RESERVED_NAMES = new Set(['toJSON', 'then', 'constructor', 'valueOf', 'toString',
    'hasOwnProperty', 'isPrototypeOf', 'propertyIsEnumerable', 'toLocaleString', '__proto__']);

/** Maps to collections.defaultdict: a read of a missing string key stores factory(). */
export function defaultdict(factory, initial = {}) {
    const proxy = new Proxy({...initial}, {
        get(target, key, receiver) {
            if (typeof key !== 'string' || RESERVED_NAMES.has(key) || Object.hasOwn(target, key))
                return Reflect.get(target, key, receiver);
            const value = factory();
            target[key] = value;
            return value;
        },
    });
    DEFAULTDICT_FACTORY.set(proxy, factory);
    return proxy;
}

/** Return the factory of a defaultdict, or undefined for another value. */
export const defaultdictFactory = value => DEFAULTDICT_FACTORY.get(value);

/** Maps to dict.get(key, default): it never creates the key of a defaultdict. */
export const get = (object, key, fallback = null) =>
    object != null && Object.hasOwn(object, key) ? object[key] : fallback;

/** Maps to dict.setdefault(key, default). */
export function setdefault(object, key, value) {
    if (!Object.hasOwn(object, key)) object[key] = value;
    return object[key];
}

/** Maps to dict.pop(key, default). */
export function pop(object, key, fallback = null) {
    if (!Object.hasOwn(object, key)) return fallback;
    const value = object[key];
    delete object[key];
    return value;
}

/** Maps to bool(value): empty arrays, objects, Maps and Sets are false, as in Python. */
export function truthy(value) {
    if (value == null) return false;
    if (Array.isArray(value) || typeof value === 'string') return value.length > 0;
    if (value instanceof Map || value instanceof Set) return value.size > 0;
    if (typeof value === 'object') return Object.keys(value).length > 0;
    return Boolean(value);
}

/** Maps to the Python == operator on JSON-like values, Maps and Sets. */
export function equal(a, b) {
    if (a === b) return true;
    if (a == null || b == null) return a == null && b == null;
    // Python: True == 1 and False == 0.
    const numeric = v => typeof v === 'boolean' || typeof v === 'number';
    if (numeric(a) && numeric(b)) return Number(a) === Number(b);
    if (typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) !== Array.isArray(b)) return false;
    if (Array.isArray(a)) return a.length === b.length && a.every((value, i) => equal(value, b[i]));
    if (a instanceof Set || b instanceof Set) {
        if (!(a instanceof Set && b instanceof Set) || a.size !== b.size) return false;
        return [...a].every(value => [...b].some(other => equal(value, other)));
    }
    if (a instanceof Map || b instanceof Map) {
        if (!(a instanceof Map && b instanceof Map) || a.size !== b.size) return false;
        return [...a].every(([key, value]) => b.has(key) && equal(value, b.get(key)));
    }
    const keys = Object.keys(a);
    if (keys.length !== Object.keys(b).length) return false;
    return keys.every(key => Object.hasOwn(b, key) && equal(a[key], b[key]));
}

/** Maps to copy.deepcopy: a defaultdict stays a defaultdict with the same factory. */
export function deepcopy(value) {
    if (value == null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(deepcopy);
    if (value instanceof Map) return new Map([...value].map(([k, v]) => [k, deepcopy(v)]));
    if (value instanceof Set) return new Set([...value].map(deepcopy));
    const entries = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, deepcopy(v)]));
    const factory = defaultdictFactory(value);
    return factory ? defaultdict(factory, entries) : entries;
}

/** Maps to repr(value) for None, bool, numbers, strings, lists, tuples (arrays) and dicts. */
export function repr(value) {
    if (value == null) return 'None';
    if (value === true) return 'True';
    if (value === false) return 'False';
    if (typeof value === 'number') return Number.isInteger(value) ? String(value) : pyFloat(value);
    if (typeof value === 'string') return reprString(value);
    if (Array.isArray(value)) return `[${value.map(repr).join(', ')}]`;
    if (value instanceof Set) return value.size ? `{${[...value].map(repr).join(', ')}}` : 'set()';
    if (value instanceof Map) return `{${[...value].map(([k, v]) => `${repr(k)}: ${repr(v)}`).join(', ')}}`;
    return `{${Object.entries(value).map(([k, v]) => `${repr(k)}: ${repr(v)}`).join(', ')}}`;
}

/** Maps to str(value), as an f-string field renders it. */
export const str = value => typeof value === 'string' ? value : repr(value);

function pyFloat(value) {
    const text = String(value);
    return /[.e]/.test(text) ? text : `${text}.0`;
}

function reprString(value) {
    const quote = value.includes("'") && !value.includes('"') ? '"' : "'";
    const body = [...value].map(ch => {
        if (ch === '\\') return '\\\\';
        if (ch === quote) return `\\${quote}`;
        if (ch === '\n') return '\\n';
        if (ch === '\r') return '\\r';
        if (ch === '\t') return '\\t';
        return ch;
    }).join('');
    return `${quote}${body}${quote}`;
}

/** Maps to a dict keyed by a tuple: the JavaScript key is the JSON text of the tuple. */
export const tupleKey = (...parts) => JSON.stringify(parts);
