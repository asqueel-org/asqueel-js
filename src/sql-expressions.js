const own = (o, k) => Object.hasOwn(o, k);
const scalar = value => {
    if (value === null || typeof value === 'string' || typeof value === 'boolean') return value;
    if (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value))) return value;
    throw new Error('Unsupported parameter: use null, a string, a boolean or a safe finite number');
};
const record = value => {
    if (!value || Array.isArray(value) || ![Object.prototype, null].includes(Object.getPrototypeOf(value))) {
        throw new Error('An attributes object is required');
    }
    return value;
};
const columnName = c => c.a.sqlname || c.a.name;

export {own, scalar, record, columnName};
