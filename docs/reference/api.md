# API reference

## `@asqueel/asqueel-js`

### Building a model

| Name | Description |
|---|---|
| `defineModel(populate)` | New `SqlBuilder`; calls `populate(root, builder)` and returns the builder. |
| `composeModels(...builders)` | New builder composing the inputs, from the base to the most specific. |
| `class SqlBuilder` | The model builder, with the grammar exported from Python. Subclass it with `main(root)` and call `create()`. |
| `class SqlDatabaseConfig` | `SqlBuilder` with the configuration grammar: connections and driver options. |
| `class SqlSourceBag` | The source class, registered as a TYTX subtype under the Python name. |

### `SqlBuilder` methods

| Method | Returns |
|---|---|
| `resolve()` | The `DbModel`. Checks the main connection settings. |
| `validateModel()` | The builder, after a successful resolution. |
| `toMigration({foreignKeys = true})` | The `structure-1.0` migration JSON. |
| `toTytx()` | The recipe source as TYTX text. |
| `SqlBuilder.fromTytx(text)` | A `SqlDatabaseConfig` rebuilt by replaying the saved `db` node. |
| `queries(adapter = null, runtime = {})` | An `ModelQueries` bound to the adapter. |
| `contribution(name, callback)` | The callback result; declarations are recorded under `name`. |
| `node(path)` | The source node at `path`, as a declaration handle. |
| `clone()` | A copy with the same attribute origins. |
| `toSource()` | A plain snapshot of the source nodes. |

### Resolved model

| Name | Description |
|---|---|
| `resolveModel(builder)` | Same as `builder.resolve()`; returns a `DbModel` unchanged. |
| `class DbModel` | `tables` (a `Map`), `table('pkg.table')`, `package(name)`, `column('pkg.table.column')`, `relations`, `queries(adapter, runtime)`, `toMigration(options)`. |
| `class ModelNode` | A node of the resolved tree: `get`, `keys`, `values`, `items`, `at`, `column(path)`, `columns`, `virtual_columns`, `composites`, `indexes`, `relations`, `pkey`, `pkeys`, `sqlname`, `sqlschema`, `dtype`, `fullname`. |

### Errors

`RecordNotFoundError`, `RecordMultipleRowsError`, `TransactionStateError`,
`UnsupportedFeatureError`.

## `ModelQueries`

Created by `model.queries(adapter, runtime)`.

`runtime` keys: `environment` (object or function), `hooks` (`{table: {method}}`),
`methods` (`{table: {callback}}`), `clock`, `uuid`.

| Member | Description |
|---|---|
| `table(name)` | A table handle (below). |
| `transaction(async tx => ...)` | Runs the callback in one SQLite transaction; `tx` has the same members. |
| `compile(request)` | `{sql, params}` of a `select`, `count`, `insert`, `update` or `delete` request. |
| `execute(request)` | Raw rows of the compiled request. |
| `model` | The `DbModel`. |
| `currentUser`, `currentTrigger` | Values of the running write cycle. |

### Table handle

| Member | Description |
|---|---|
| `query(options)` | `{compiled, fetch(), fetchRecord(ignoreMissing), count(), exists()}`. Options: `columns`, `where`, `sqlparams`, `order_by`, `limit`, `offset`, `distinct`, `group_by`, `having`, `addPkeyColumn`, `for_update`, `exclude_draft`, `exclude_logical_deleted`, `ignore_partition`, `environment`. |
| `insert(record, options)` | The record, completed with SQL-returned values. |
| `update(record, options)` | Same. Options: `pkey`, `old_record`, `ignore_partition`, `environment`. |
| `delete(keyOrRecord, options)` | `undefined`. |
| `sql_insert(source, {format, adapt})` | Imports CSV, JSON or TYTX: see {doc}`../guide/imports`. |
| `adaptRecord(record)` | The record adapted to the column types. |

## `@asqueel/asqueel-js/sqlite`

| Function | Description |
|---|---|
| `migrateSQLite(adapter, structure)` | Applies the plan atomically; `{executed, warnings, current, residual}`. |
| `planSQLite(adapter, structure)` | `{statements, blocked, warnings, current}` without changing the database. |
| `readSQLite(adapter, dbname)` | The live catalog as `structure-1.0`. |

## Adapters

| Import | Function |
|---|---|
| `@asqueel/asqueel-js/adapters/node` | `openNodeSQLite(filename = ':memory:')` |
| `@asqueel/asqueel-js/adapters/bun` | `openBunSQLite(filename = ':memory:')` |
| `@asqueel/asqueel-js/adapters/browser` | `openBrowserSQLite(name, {wasmBinary})` (async) |

Every adapter exposes `query(sql, params)`, `execute(sql, params)` and `close()`.

## `@asqueel/asqueel-js/transfer`

| Function | Description |
|---|---|
| `readTransfer(bundle)` | Validates a bundle and returns its builder, without I/O. |
| `importTransfer(adapter, bundle)` | Migrates and loads the records; `{builder, counts}`. |
| `exportTransfer(adapter, builder, {tables})` | A bundle with the source and the records of the chosen tables. |

## PostgreSQL cached selections

Use a dedicated `openNodePostgres(config, {readOnly: false})` connection for cache
operations; the adapter remains read-only by default. Provision the shared
`_asql_._asql_cached_fetch` catalog (declare `db.options().cachedFetch()` before migration or use Rust install)
and permit cache DDL in that schema. Business tables can remain SELECT-only.

```javascript
const total = await table.query({columns: '$id,$name', order_by: '$id'})
    .fetch({destinationName: 'page1:rows', cacheAdapter});
const cached = table.cached('page1:rows', cacheAdapter);
await cached.sort('name ASC');
const matches = await cached.search('two words');
const rows = await cached.fetch({start: 0, count: 200});
await queries.cleanupCachedTables('page1', cacheAdapter);
```

Materialization and replacement are atomic and return the full row count without
sending all rows to the application. Windows use persisted zero-based numbering.
Search matches every whitespace-separated token across text columns,
case-insensitively, with literal `%` and `_`. Sorting accepts result-column names,
ASC/DESC and NULLS FIRST/LAST; ties use the original row index. Each operation
preserves the other; pass `null` to clear search or sorting. The original snapshot
stays intact. Cleanup is owner-scoped. Generate owner IDs on the server, keep them
private to the page, and clean up when its lifecycle ends. Use a separate adapter
outside application transactions; cache operations on that adapter are serialized.


### Query a snapshot as a read-only table

The PostgreSQL cache adapter must also have read access to any related tables.
Apply the catalog migration before using this API. Existing snapshots without
projection metadata can still be filtered, but must be recreated to follow joins.

```javascript
const invoices = queries.table('app.invoice');
await invoices.query({columns: '$id,$cid AS client,@cid.state AS state,$amount,$label'})
    .fetch({destinationName: 'page1:invoices', cacheAdapter});
const cached = invoices.cached('page1:invoices', cacheAdapter);
const fields = await cached.metadata;
await cached.search('yes');
const filter = {where: '$amount >= :minimum', sqlparams: {minimum: 10}};
const groups = cached.query({
    ...filter, columns: '$state, COUNT(*) AS n, SUM($amount) AS total',
    group_by: '$state', having: 'SUM($amount) >= 17',
    order_by: 'total DESC, $state', limit: 50, offset: 0
});
const totalGroups = await groups.count();
const page = await groups.fetch();
const detail = await cached.query({
    ...filter, columns: '$id,$state,@client.state AS current_state',
    where: filter.where + ' AND $state IS NULL'
}).fetch();
```

Search and WHERE apply before grouping. COUNT includes HAVING and ignores the
outer page. Use either limit/offset or count/start. Rebuild the query after
changing search, sort or the snapshot. A nested query retains its inner page.

Each metadata entry describes name, dtype, UI labels, source, origin, kind and
relation. The stored state is frozen. The path through client reads the current
customer. A calculated value cannot stand in for a projected key. Inverse
relations need every primary key component. The result of `await groups.columns`
describes the output of the grouped query. Cached reads reject locking and writes.
