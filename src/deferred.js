import {TransactionStateError, DeferredCommitError} from './query-errors.js';

function transactionRoot(scope) {
    const tx = scope?.root ?? scope;
    if (!scope?.active || !tx.active) throw new TransactionStateError('An active transaction is required');
    return tx;
}

export function defer(scope, phase, callback, args) {
    if (typeof callback !== 'function') throw new TypeError('Expected a callback');
    const queue = transactionRoot(scope)[phase];
    const last = args.at(-1);
    const options = last && typeof last === 'object' &&
        (Object.hasOwn(last, '_deferredId') || Object.hasOwn(last, '_deferredBlock')) ? args.pop() : {};
    const {_deferredBlock: block = '_base_', _deferredId: id, ...extra} = options;
    if (Object.keys(extra).length) args.push(extra);
    if (!queue.has(block)) queue.set(block, []);
    const entries = queue.get(block);
    if (id && entries.some(e => e.id === id && e.callback === callback)) return;
    entries.push({callback, args, id});
}

export function pending(scope, error) {
    if (!(error instanceof Error)) throw new TypeError('Expected an Error');
    transactionRoot(scope).pending.push(error);
}

export async function drain(queue) {
    while (queue.size) {
        const block = [...queue.keys()].sort((a,b) => a.toLowerCase() < b.toLowerCase() ? -1 :
            a.toLowerCase() > b.toLowerCase() ? 1 : 0)[0];
        const entries = queue.get(block);
        while (entries.length) {
            const {callback, args, id} = entries.shift();
            await callback(...args);
            if (id && !callback.deferredCommitRecursion) {
                const repeated = entries.findIndex(e => e.id === id && e.callback === callback);
                if (repeated >= 0) entries.splice(repeated, 1);
            }
        }
        queue.delete(block);
    }
}

export async function beforeCommit(scope) {
    await scope.tail;
    if (scope.error) throw scope.error;
    do {
        await drain(scope.before);
        await scope.tail;
        if (scope.error) throw scope.error;
    } while (scope.before.size);
    if (scope.pending.length) throw new DeferredCommitError(scope.pending.map(e => e.message).join('\n'));
}
