# Read PostgreSQL data in Node.js

Use a model with `implementation: 'postgres'` and map its packages, tables and
columns to an existing schema. Import the driver on the Node.js server.

```js
import {defineModel} from '@asqueel/asqueel-js';
import {openNodePostgres} from '@asqueel/asqueel-js/adapters/postgres';

const model = defineModel(root => {
    const pkg = root.db({name: 'metadata', implementation: 'postgres'})
        .packages().package({name: 'catalog', sqlschema: 'pg_catalog', sqlprefix: false});
    const schema = pkg.table({name: 'schema', sqlname: 'pg_namespace', pkey: 'id'});
    schema.column({name: 'id', sqlname: 'oid', dtype: 'I'});
    schema.column({name: 'name', sqlname: 'nspname', dtype: 'T'});
});

const adapter = await openNodePostgres({database: process.env.PGDATABASE});
try {
    const schemas = model.queries(adapter).table('catalog.schema');
    const rows = await schemas.query({
        columns: '$name', where: '$name ILIKE :term',
        sqlparams: {term: 'pg_%'}, order_by: '$name', limit: 10,
    }).fetch();
    console.log(rows);
} finally {
    await adapter.close();
}
```

The adapter uses one asynchronous node-postgres client and sets its session
default to read-only. The usual PG connection environment is supported. Use a
database role with the intended permissions. The model reader projects fields
and related captions, applies filters, binds repeated parameters and lists, and
supports ordering, limits, offsets, count and record lookup. Explicit model
transactions use `BEGIN READ ONLY` on the same session.

Writes, schema changes and SQLite migrations are outside the PostgreSQL model
reader. Dialect-specific aggregated subquery modes are unsupported. A query on a
query and the set operations are unsupported. The browser, Bun and offline
storage continue to use their SQLite adapters.

Run the live PostgreSQL test with `ASQUEEL_TEST_POSTGRES_DATABASE` set to a local
database and the standard `PGHOST`, `PGPORT` and `PGUSER` connection settings.
It reads PostgreSQL's own catalog tables and requires no application tables or writes.
