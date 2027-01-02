# Changelog

All notable changes to asqueel-js are recorded here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); versions follow
[Semantic Versioning](https://semver.org/).

## [Unreleased]

## [0.13.3] — 2027-01-02

- Link date fields to one shared `_asql_.days` calendar across packages.
  Opting in on a date creates the calendar automatically for 1900–2200.
  Explicit bounds take precedence. Rust migration fills gaps and checks physical dates.
- Query seven virtual fields for semesters, calendar months and quarters,
  ISO year-weeks, weekends, month ends and leap years. Existing calendars
  keep the same nine physical columns.
- Require @asqueel/asqueel-compiler 0.1.5 and use the 0.5.4 migration engine for native migrations.

## [0.13.2] — 2027-01-01

- Fix [symbolic parameter handling](https://github.com/asqueel-org/asqueel-rs/issues/28).
  A previous text binding could make a later column or relation comparison return the wrong rows.
  Ordinary scalar parameters still reuse compiled plans.
- Require the shared Rust compiler 0.1.4.

## [0.13.1] — 2027-01-01

- Reuse eligible compiled read plans on the same model with fresh scalar bindings.
  Counts and reads use separate keys. Every fetch still queries the database.
- Reuse PostgreSQL optimizer rewrites for identical SQL without constant slots.
- Support computed columns, recursive relations, grouped reads, cursors and deferred commit callbacks.
- Use the shared Rust compiler 0.1.3 for native and browser builds. Add record resolvers, filtered aggregates and search.

## [0.12.1] — 2026-12-28

- Use the Rust optimizer automatically for native PostgreSQL reads and counts.
  The compiled query exposes the optimizer decision as `optimization`.
  Requires `@asqueel/asqueel-compiler` 0.1.2. Browser WebAssembly continues
  to compile reads without optimization.

## [0.12.0] — 2026-12-23

### Model validation

- Reject explicit PostgreSQL `citext` primary keys and relation keys, including virtual relations.

### Added

- Query PostgreSQL cached selections with the shared Rust compiler. Persist
  projected origins and aliases, follow relations, and count filtered groups
  before pagination. Generate the catalog with db.options().cachedFetch().

- Require the shared Rust compiler for queries and SQLite record statements.
  Node and Bun use Node-API. Browser workers use WebAssembly offline.
  Remove the JavaScript compiler and the readCompiler option.
- Support CTEs and composed PostgreSQL reads. Use aggregate() for inverse
  aggregates and reserve the __asq_ prefix for generated parameters.

## [0.10.2] — 2026-12-22

### Added

- Use `databaseFor` from `@asqueel/asqueel-js/migration` with `engine: 'rust'`
  and the separate `@asqueel/asqueel-migration-engine` 0.5.x package on Node.js and Bun.
  Plan, review and apply changes on SQLite, PostgreSQL, DuckDB, MySQL and SQL Server.
- Run migrations on caller-owned SQLite and PostgreSQL sessions. Preserve caller
  transactions, 64-bit integers and driver errors. Browser SQLite stays independent.

### Fixed

- Match Python's generated names for relation projections in SQL, result
  metadata and fetched rows. For example, `@state.name` now returns
  `_at_state_name`. Explicit `AS` names remain unchanged.

## [0.10.1] — 2026-12-15

### Added

- Read ordered result metadata from `query.columns` before fetching rows,
  including for empty results. Column descriptors preserve compiled names,
  explicit aliases, types, sources and display labels (asqueel-org/asqueel#113).

### Changed

- Use Gramlot 0.6 standard collections, the native CodeMirror editor and
  companion logic modules in the playground and offline examples.
- Build the demo with current Gramlot and Serverless packages so the SVG
  renderer uses the public Builders API. Update CodeMirror View, Playwright,
  esbuild and the hashes dependency.

## [0.10.0] — 2026-12-03

The version number now takes the minor version of Python Asqueel. Versions 0.4
to 0.9 do not exist. The Python parity reference stays Asqueel 0.10.0 (`408f8af`)
and asqueel-migration 0.4.0.

### Changed

- Breaking: `queries()` refuses a model whose implementation is not `sqlite` or
  `postgres`. It also refuses an adapter whose `dialect` is not the dialect of the
  model.

### Added

- PostgreSQL reads on Node.js: `openNodePostgres` from
  `@asqueel/asqueel-js/adapters/postgres`, on the `pg` driver. The session is
  read-only. A model with `implementation: 'postgres'` compiles its reads for
  PostgreSQL. Writes, aggregated subquery modes, a query on a query and the set
  operations raise `UnsupportedFeatureError`.
- Cached selections on PostgreSQL. `fetch({destinationName, cacheAdapter})` stores
  the rows of a query. `table.cached(key, cacheAdapter)` gives `sort`, `search`
  and `fetch` on the stored rows. `cleanupCachedTables(owner, cacheAdapter)`
  removes the stored rows of an owner.
- `pg` 8.23.1 or later is a dependency.
- DuckDB migration on Node.js and Bun: `SqlMigrator` and `DuckdbDatabase` from
  `@asqueel/asqueel-js/migration`. It translates the DuckDB migrator of
  asqueel-migration 0.4.0, with the same methods and options:
  `prepareMigrationCommands`, `getChanges`, `applyChanges`, `force`, `backup`
  and `removeDisabled`. The statements, the skipped changes and the data are the
  same as in Python.
- `@duckdb/node-api` 2.0.1 is an optional dependency. Install it to migrate DuckDB
  files. The browser does not support DuckDB migration.

## [0.3.0] — 2026-11-30

Parity with Python Asqueel 0.10.0 at commit `408f8af` (tag `v0.10.0`) and
asqueel-migration 0.4.0, on SQLite.

### Changed

- Breaking: the model refuses `packages(path)` and the db option `cachedFetch`
  with an explicit error. JS has no port of them. Before, it accepted and ignored
  them. Remove them from a model that JS loads.
- Breaking: an update whose record has a key named like a key parameter
  (`__pkey__0`) raises instead of overwriting the key binding, as Python Asqueel
  0.9.0 does (asqueel#24). A delete binds its key from the key columns only.
- Without `allowRemovals`, a removed table, column, index or foreign key gives no
  statement and no blocked item, as the Python migrator. Before, it blocked the
  migration.
- An AS name that contains capitals is quoted in the SQL, as Python Asqueel 0.10.0
  does. A lowercase name does not change.
- The relation joiner and the migration take the `onUpdate_sql` default from the
  adapter: `cascade` on SQLite, no action on DuckDB.
- `python/asqueel_transfer.py` requires Python Asqueel 0.9.0 or later:
  `load_transfer` writes through `AsqueelDb(...).session()`.
- The Python parity reference is Asqueel 0.10.0 (`408f8af`) and asqueel-migration
  0.4.0.

### Added

- Query composition: a query handle has `query()`, `union()`, `unionAll()`,
  `intersect()` and `except()`. They are the Python `q.query(...)` and the
  operators `+`, `|`, `&`, `-`. A part of a composition without limit or offset
  has no ORDER BY.
- SQLite type conversion in `planSQLite` and `migrateSQLite` among text (T/A/C),
  integer (I/L), real (R) and numeric (N). A lost value blocks the migration;
  `{force: true}` writes NULL; `{backup: true}` also keeps the originals in
  `<column>_bck`. It works on SQLite 3.54.1.
- `allowRemovals` option of `planSQLite` and `migrateSQLite`: it drops columns,
  indexes and tables. SQLite cannot drop a foreign key: that removal is a skipped
  change, and `migrateSQLite` refuses a plan with skipped changes.
- The plan has `skipped` (warnings) and `skippedChanges`
  (`{capability, context, warning}`).

## [0.2.0] — 2026-10-25

Parity with Python Asqueel 0.7.0 at commit `84408eb` (main after 0.7.0, with the recipe
source saved in TYTX), asqueel-migration 0.3.5, genro-builders 0.30.0, genro-bag 0.28.0,
genro-tytx 0.16.4.

### Model

- Grammar regenerated from Python. Options take the legacy names `sysFields`, `counter`,
  `relidx`, `df`, `fullUpd`, `sysrecords`; the column flag is `readOnly`.
  `relation(related_column, ..., insensitive=)` replaces `to` and `case_insensitive`.
- `schemas`/`schema`, `weak_relation`, `validation`, `encryption` and the options
  `record_hash`, `audit`, `protection`, `attachments` leave the grammar. A model starts
  from `packages().package(...)`; a composite primary key names its `compositeColumn`.
- No `x_*` attribute in the source or the resolved model. A relation without a foreign
  key indexes its columns; hierarchy fields and copied columns come from the
  `hierarchical` option.
- The grammar checks `retention.days >= 0`, `hierarchical.depth >= 1`, driver timeouts
  `>= 0` and `package.sqlprefix`; `column` declares the six `sql_pg_*`/`sql_sqlite_*`
  parameters.
- `SqlSourceBag` is registered as a TYTX subtype under the Python name.
  `recipe.toTytx()` and `SqlBuilder.fromTytx()` save and reload the recipe source; a
  file written by Python loads in JavaScript and the other way round.
- Removed `toJSON()`, `DbModel.fromJSON()`, `modelToJSON` and `modelFromJSON`: the
  resolved model has no JSON form, as in Python.
- Building the model checks the main connection settings, as Python `AsqueelDb` does.

### Migrations

- The migration JSON is rendered from the prepared source, as the Python
  `SqlMigrationRenderer` does. The internal physical builder is removed.

### Queries

- `#PERIOD` decodes natural-language dates with `parseDateExpression` of
  `@genrojs/toolbox` (>=0.19.0), as Python does with `genro_toolbox.dates`. The runtime
  option `parseDateExpression` is removed and raises an error.
- `formulaColumn_<x>()` columns are built at the first read of the table virtual
  columns, also when a write is compiled.
- `#TEMPLATE` and `#IN_RANGE`, with NULL-safe concatenation, Unicode names and inclusive
  or open bounds.
- Synchronous compiler callbacks (`sql_formula_*`, `subquery_*`, `env_*`,
  `formulaColumn_*`) in the `methods` runtime registry, with an environment cache.
- Scalar and `EXISTS` subqueries, `select_*`/`exists_*` in formulas, `subQueryColumn`
  and `aggr()` over inverse relations and virtualRelation (count, sum, avg, min, max,
  ordered join, to_json).
- Read compiler: nested formulas with local `var_*`/`var_kwargs` parameters, `#THIS`,
  `#ENV` from a snapshot, composite columns, also as automatic primary key.
- String literals, identifiers and SQL comments no longer produce parameters.

### Write cycle

- `table.insert/update/delete` run the Python write cycle: system fields, legacy22
  keys, timestamps and users, defaults, protected fields and asynchronous JavaScript
  hooks, with atomic rollback also of nested writes.
- Hierarchies (paths, moves, reordering, inheritance, linked roots, deletion and
  archiving of descendants), `counter` and `relidx`.
- Application `onUpdate` cascades on physical relations (`cascade`, `raise`, `ignore`).
- Integer binding is consistent across Node.js, Bun and the browser.

### Files and offline

- CSV, JSON and TYTX imports through `table.sql_insert`: incremental reading, blocks of
  1,000 records, adaptation from the model, automatic keys, no triggers, atomic transactions.
- Python → browser → Python transfers: the recipe source in TYTX, complete or selected by
  package or table, TYTX record snapshots including Bag (X) and blob (O) fields, atomic
  loading with explicit NULLs and export from the local database.
- Offline playground: versioned asset cache, persistent workspace, CRUD on the loaded
  model and recovery after a browser restart without network.
- A single Gramlot HTML file opened with `file://`, with the worker and SQLite WASM
  embedded; `openBrowserSQLite(name, {wasmBinary})` fetches no WASM.
- The offline meeting demo: 86 actions compared with Python, workspace upgrades,
  minutes and attachments.

### Documentation

- English manual built with Sphinx for Read the Docs; shared concepts link to the
  Python documentation.

### Breaking changes from 0.1.x

- Option and attribute names follow the Python grammar (see above).
- `insert`/`update` return the record completed with SQL defaults; the explicit
  `returning` option is withdrawn. Missing parameters become NULL; `limit: 0` adds no LIMIT.

## [0.1.1] — 2026-10-21

- Removed the upper bounds of the Genro and Gramlot tools; every CI suite updates the
  internal tools to the latest releases.
- Automatic npm publication from GitHub tags through Trusted Publishing (OIDC), with a
  check of the installed tarball and of the package downloaded from the registry.
- The release reuses the CI of the integrated commit. No runtime API change.

## [0.1.0] — 2026-10-21

- First public npm release of `@asqueel/asqueel-js`, with ES module entry points for the
  model, SQLite migrations and the Node.js, Bun and browser adapters.
- Hierarchical models and migrations compared with the pinned Python reference,
  including the precedence of `indexed=False` on system fields.
- Experimental: full query parity, Python application behaviors, a reusable worker API
  and offline loading are outside this release.
