# Parity with Python

The test suite compares Asqueel JS with a pinned Python reference.
`test/fixtures/provenance.json` records it:

| Package | Reference |
|---|---|
| asqueel | 0.13.1, commit `4f10770` |
| asqueel-migration | 0.7.4 |
| genro-builders | 0.32.0 |
| genro-bag | 0.34.0 |
| genro-tytx | 0.16.5 |
| genro-toolbox (Python) / `@genrojs/toolbox` (JS) | 0.22.2 / 0.21.0 |

CI checks out the pinned Asqueel commit and installs the dependencies in
`scripts/requirements-parity.txt`. Python and Node.js load the same Rust engine.
The verifier compares SQL, parameters and SQLite results directly.

## Running the live comparison

```sh
python3.12 -m venv .venv
.venv/bin/python -m pip install -r scripts/requirements-parity.txt
npm ci
export ASQUEEL_RAW_LIBRARY="$PWD/node_modules/@asqueel/asqueel-compiler/prebuilds/linux-x64/libasqueel_raw.so"
ASQUEEL_PYTHON_ROOT=/path/to/asqueel-0.13.1 PYTHON=.venv/bin/python npm run verify:python
```

Node.js and Bun are required. The example uses Linux x64. On Apple Silicon use `darwin-arm64/libasqueel_raw.dylib` instead. The default reference directory is `.reference/asqueel-current`. `npm run export:python` regenerates the grammar, the
contract, the example sources and the fixtures; `npm run export:model` regenerates the
model corpus only. Fixtures are never edited by hand.

## What is compared

| Corpus | Cases | Compared |
|---|---|---|
| Model declarations (`test/model-inputs.json`) | 218 | outcome of every call and of the composition, composed source in TYTX, model build, migration JSON |
| Independent examples | 5 | composed source and migration JSON of recipes written separately in Python and JS |
| SQLite migrations | 2 | migration, catalog read back, empty residual diff |
| Queries and CRUD | 352 | composed source, migration JSON, exact SQL, parameters, SQLite rows |
| Composed reads (`test/composed-read-inputs.json`) | 17 | the cases of `tests/test_composed_reads_backends.py` on SQLite: exact SQL, parameters, rows, counts, rejections |
| Write cycle (`sysFields`, hooks) | 26 | records, ordered events, nested writes, DML, stored rows after commit or rollback |
| Hierarchies and counters | 39 | as above, with moves, roots, scopes and relative indexes |
| `onUpdate` cascades | 27 | as above, with multi-level and cyclic graphs |
| CSV, JSON, TYTX imports | 49 | INSERT SQL, parameters, rows, absence of triggers, rollback |
| Transfers | 8 | source, migration JSON, catalog and values, Python → JS → Python |
| Meeting demo | 86 actions | SQL, parameters, records, counts and errors |

The query corpus has seven independent recipes: 34 base cases, 28 features, 32 computed
reads, 48 subqueries and aggregations (17 rejections), 33 callbacks (23 rejections),
46 `#TEMPLATE`/`#IN_RANGE` (18 rejections) and 131 `#PERIOD` (27 rejections).

The composed source is compared as TYTX rows, without attribute order
(`test/source-parity.js`). Expansions are not compared separately: each side expands on
its own and the migration JSON shows the physical result. The round trip is verified
both ways: Python loads every source written by Node.js and Bun, and JavaScript loads
every source written by Python, with the same migration JSON.

Each Python case runs in a separate process. Python table classes used by the oracles
are installed on the live tables as the package layout does: `Table` combined with
`SqlTable`. Clock and identifier sources are replaced only in the tests; the legacy22
identifier algorithm is also compared byte for byte with `genro_toolbox.uid.get_uuid`.

Node.js, Bun and Chromium run the same comparisons. The browser uses the saved fixtures,
not a Python process, and repeats every SELECT after reopening IndexedDB. The browser
transfer tests save the bundles they really produce in `output/`; Python verifies them:

```sh
npm run test:browser
$PYTHON scripts/verify_transfers.py --browser output/browser-transfer-returns.json
```

## Known differences

- In the query corpus with generated columns the database is created from the Python
  migrator DDL, because the JS migrator refuses generated columns.
- Errors are compared by outcome, not by message text.
- JavaScript clocks have millisecond precision; timestamps are compared as ISO strings.
