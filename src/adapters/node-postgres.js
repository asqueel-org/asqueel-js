import {Client} from 'pg';

/** One PostgreSQL session, read-only by default, shared by model queries and transactions. */
export async function openNodePostgres(config, {readOnly = true} = {}) {
    const client = new Client(config);
    await client.connect();
    try {
        if (typeof readOnly !== 'boolean') throw new TypeError('readOnly must be boolean');
        await client.query('SET SESSION CHARACTERISTICS AS TRANSACTION ' + (readOnly ? 'READ ONLY' : 'READ WRITE'));
    } catch (error) {
        await client.end();
        throw error;
    }
    return {
        dialect: 'postgres', readOnly,
        async query(sql, params = []) {
            const result = await client.query(sql, params);
            return result.rows;
        },
        async execute(sql, params = []) {
            await client.query(sql, params);
        },
        close() { return client.end(); },
    };
}
