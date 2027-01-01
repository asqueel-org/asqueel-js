import {TransactionStateError} from './query-errors.js';

function size(value) {
    if (!Number.isSafeInteger(value) || value <= 0) throw new RangeError('arraysize must be a positive integer');
    return value;
}

let nextId = 0;
export async function openCursor(query, server, options) {
    const db = query.db;
    let read, release = async () => {};
    if (server && db.dialect === 'postgres') {
        const name = 'asq_cursor_' + (++nextId);
        const plan = query.compile(options);
        const declare = tx => tx._inScope(() => tx.adapter.execute(
            'DECLARE ' + name + ' NO SCROLL CURSOR ' + (db.scope ? '' : 'WITH HOLD ') + 'FOR ' + plan.sql, plan.params));
        if (db.scope) await declare(db);
        else await db.transaction(declare);
        const execute = sql => db._executeCompiled({sql, params:[]});
        read = async n => query.afterRead(await execute('FETCH FORWARD ' + n + ' FROM ' + name),plan);
        release = () => execute('CLOSE ' + name);
    } else {
        const plan = query.rawPlan(options);
        const rows = await db._executeCompiled(plan);
        let offset = 0;
        read = async n => {
            const batch = rows.slice(offset, offset + n);
            offset += batch.length;
            return query.afterRead(batch,plan);
        };
    }
    return {
        closed:false, arraysize:1,
        async fetchmany(n = this.arraysize) {
            if (this.closed) throw new TransactionStateError('Cursor is closed');
            return read(size(n));
        },
        async fetchone() {return (await this.fetchmany(1))[0] ?? null;},
        async fetchall() {
            const rows = [];
            for (;;) {
                const batch = await this.fetchmany(1000);
                if (!batch.length) return rows;
                rows.push(...batch);
            }
        },
        async close() {
            if (!this.closed) {this.closed = true;await release();}
        }
    };
}

export async function serverFetch(query, arraysize, options) {
    size(arraysize);
    const cursor = await openCursor(query, true, options);
    cursor.arraysize = arraysize;
    async function* chunks() {
        try {
            for (;;) {
                const rows = await cursor.fetchmany();
                yield rows;
                if (!rows.length) break;
            }
        } finally {await cursor.close();}
    }
    return [cursor,chunks()];
}
