"""Independent SQL/parameter/result oracle against the pinned Python reference."""
import json
from datetime import date
from pathlib import Path
import sqlite3
import tempfile
from copy import deepcopy
from types import MethodType

from python_reference import ROOT

from asqueel import AsqueelDb, SqlDatabaseConfig
from asqueel.rust_raw import RustRawCompiler
from asqueel.adapters.sqlite import SqlDbAdapter
from asqueel.write_compiler import WriteCompiler
from asqueel_migration import SqlMigrator
from asqueel_migration.adapters.sqlite_adapter import SqliteDatabase
from browser_queries import query_model
from query_features import feature_model
from read_formulas import read_model
from subqueries import subquery_model
from query_macros import macro_model
from query_periods import period_model
from genro_toolbox.dates.period_parser import PeriodLocaleError
from compiler_callbacks import callback_model, callback_methods
from asqueel import UnsupportedFeatureError
from python_model import migration as render_migration, source_tytx


def requests(filename):
    return [(c['name'], c['request']) for c in json.loads((ROOT / 'test' / filename).read_text())]


def query_environment(environment):
    environment = deepcopy(environment)
    if isinstance(environment.get('workdate'), str):
        environment['workdate'] = date.fromisoformat(environment['workdate'])
    return environment


def sql_parameters(compiled):
    # Python dates and JS civil ISO strings represent the same SQLite binding.
    return {key: value.isoformat() if isinstance(value, date) else value
            for key, value in compiled.params.items()}


class RequestCompiler(RustRawCompiler):
    """Match JS compile(request) with just the explicit request environment.

    A database session adds today and the host locale. A standalone compiler
    must instead reject a relative date without a supplied workdate.
    """

    def _environment_snapshot(self):
        return self.environment


def query_oracle(builder=None, inputs='query-inputs.json', errors=None, methods=None):
    builder = builder if builder is not None else query_model()
    desired = render_migration(builder)
    runtime, events = None, []
    if methods:
        config = SqlDatabaseConfig()
        db_node = builder.source.get_node('db')
        config.source.db(db_node.get_attr('name'), implementation='sqlite').connection('main', database=':memory:')
        runtime = AsqueelDb(builder, parents=[config])
        for name, handlers in methods(events).items():
            table = runtime.table(name)
            for method, handler in handlers.items():
                setattr(table, method, MethodType(handler, table))
    adapter = SqlDbAdapter(None)
    writer = WriteCompiler(adapter)
    session = runtime or AsqueelDb(builder)
    model = session.model
    compiler = (RustRawCompiler if runtime else RequestCompiler)(model, adapter, _db=session)
    result = {"source": source_tytx(builder), "desired": desired, "cases": []}
    with tempfile.TemporaryDirectory(prefix="asqueel-query-oracle-") as directory:
        path = str(Path(directory) / "query.db")
        db = SqliteDatabase({"dbname": path}, application_schemas=["main"])
        migration = SqlMigrator(db, structure=desired)
        migration.prepareMigrationCommands()
        migration.applyChanges()
        connection = sqlite3.connect(path)
        connection.row_factory = sqlite3.Row
        connection.execute("PRAGMA foreign_keys=ON")
        if inputs == 'query-feature-inputs.json':
            # The additive JS migrator deliberately rejects generated-column DDL.
            # Compile/execute queries against the independently migrated Python schema.
            result['ddl'] = [row['sql'] for row in connection.execute(
                "SELECT sql FROM sqlite_master WHERE sql IS NOT NULL AND name NOT LIKE 'sqlite_%' ORDER BY rowid")]
        try:
            for name, request in requests(inputs):
                kwargs = {k: v for k, v in request.items() if k not in ("operation", "table")}
                environment = query_environment(kwargs.pop('environment', {}))
                if runtime:
                    runtime.currentEnv = deepcopy(environment)
                    events.clear()
                compiler.environment = environment
                if request['operation'] in ('select', 'count'):
                    compiled = getattr(compiler, request['operation'])(request['table'], **kwargs)
                else:
                    values = kwargs.pop('values')
                    compiled = getattr(writer, request['operation'])(model.table(request['table']), values, environment, **kwargs)
                cursor = connection.execute(compiled.sql, sql_parameters(compiled))
                rows = [dict(row) for row in cursor.fetchall()]
                result["cases"].append({"name": name, "request": request,
                    "compiled": {"sql": compiled.sql, "params": sql_parameters(compiled)}, "rows": rows, **({"events": list(events)} if runtime else {})})
            connection.commit()
            if errors:
                result['errors'] = []
                for name, request in requests(errors):
                    options = {k: v for k, v in request.items() if k not in ('operation', 'table')}
                    environment = query_environment(options.pop('environment', {}))
                    if runtime:
                        runtime.currentEnv = deepcopy(environment)
                    compiler.environment = environment
                    try:
                        plan = compiler.select(request['table'], **options)
                    except (ValueError, UnsupportedFeatureError, KeyError, TypeError, PeriodLocaleError):
                        result['errors'].append(dict(name=name, request=request, rejected=True))
                    else:
                        supported = {
                            'nested_template': ['Ada', 'Bob', "O'Reilly", '', ''],
                            'macro_marker_in_literal': ['#tag'] * 5,
                        }
                        if name not in supported:
                            raise AssertionError(f'{name}: Python unexpectedly accepted the query')
                        values = [row[0] for row in connection.execute(plan.sql, sql_parameters(plan))]
                        assert sorted(values) == sorted(supported[name]), name
                        result['errors'].append(dict(name=name, request=request, rejected=False))
        finally:
            connection.close()
    if runtime:
        result['cache'] = []
        runtime.currentEnv = {'factor': 3}
        for index, factor in enumerate([3, 5, 7]):
            if index == 2:
                runtime.currentEnv = {'factor': factor}
            else:
                runtime.currentEnv['factor'] = factor
            events.clear()
            compiled = compiler.select(
                'app.owner', columns='$dynamicscale,$scaled,$dynamic_method')
            result['cache'].append(dict(compiled=dict(sql=compiled.sql, params=sql_parameters(compiled)), events=list(events)))
        runtime.closeConnection()
    return result


if __name__ == "__main__":
    oracle = query_oracle()
    (ROOT / "test/fixtures/queries.json").write_text(json.dumps(oracle, indent=2, ensure_ascii=False) + "\n")
    print(f"Python: {len(oracle['cases'])} query cases compiled and executed on SQLite.")
    features = query_oracle(feature_model(), 'query-feature-inputs.json')
    (ROOT / 'test/fixtures/query-features.json').write_text(json.dumps(features, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(features['cases'])} additional feature cases compiled and executed on SQLite.")
    reads = query_oracle(read_model(), 'read-inputs.json')
    (ROOT / 'test/fixtures/reads.json').write_text(json.dumps(reads, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(reads['cases'])} computed-read cases compiled and executed on SQLite.")
    subqueries = query_oracle(subquery_model(), 'subquery-inputs.json', 'subquery-errors.json')
    (ROOT / 'test/fixtures/subqueries.json').write_text(json.dumps(subqueries, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(subqueries['cases'])} subquery/aggregate cases and {len(subqueries['errors'])} rejected queries.")

    callbacks = query_oracle(callback_model(), 'callback-inputs.json', 'callback-errors.json', callback_methods)
    (ROOT / 'test/fixtures/callbacks.json').write_text(json.dumps(callbacks, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(callbacks['cases'])} callback cases and {len(callbacks['errors'])} rejected queries.")

    macros = query_oracle(macro_model(), 'macro-inputs.json', 'macro-errors.json')
    (ROOT / 'test/fixtures/macros.json').write_text(json.dumps(macros, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(macros['cases'])} macro cases and {len(macros['errors'])} rejected queries.")

    periods = query_oracle(period_model(), 'period-inputs.json', 'period-errors.json')
    (ROOT / 'test/fixtures/periods.json').write_text(json.dumps(periods, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(periods['cases'])} period cases and {len(periods['errors'])} rejected queries.")
