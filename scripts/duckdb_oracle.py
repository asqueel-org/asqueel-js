"""Run the DuckDB migration scenario with the Python migrator and record each step.

Each step records the desired structure, the SQL of getChanges(), the
warnings, the skipped changes, the error of applyChanges() if any, the
structure read back from the file, the table rows and the residual SQL.
"""
import json
from pathlib import Path
import runpy
import tempfile

from python_reference import ROOT

from python_model import migration as render_migration
from asqueel_migration import SqlMigrator
from asqueel_migration.adapters.duckdb_adapter import DuckdbDatabase
from asqueel_migration.readers.duckdb_reader import DuckdbReader

SCHEMAS = ["public"]
TABLES = ["crm_region", "crm_customer", "crm_scratch", "stats_measure"]

# Version, migrator options, apply (False: plan only), SQL to run after the step.
STEPS = [
    (1, {}, True, [
        "INSERT INTO public.crm_region (name) VALUES ('North'), ('South')",
        "INSERT INTO public.crm_customer (id, name, region_id, note) VALUES "
        "(1, 'Alpha', 1, 'first'), (2, 'Beta', 2, NULL)",
        "INSERT INTO public.crm_scratch (id, payload) VALUES (1, 'tmp')",
        "INSERT INTO public.stats_measure (id, label, value, amount, taken) VALUES "
        "(1, '10', '12', 3.25, DATE '2026-01-31'), (2, 'x', 'abc', 7.5, NULL), "
        "(3, NULL, NULL, NULL, DATE '2026-02-01')",
    ]),
    (2, {}, True, []),
    (3, {"force": True}, True, []),
    (4, {"backup": True}, True, []),
    (5, {"removeDisabled": False}, True, []),
    (6, {"removeDisabled": False}, False, []),
]


def table_rows(db):
    rows = {}
    for table in TABLES:
        exists = db.execute(
            "SELECT count(*) FROM duckdb_tables() WHERE schema_name = 'public' AND table_name = ?",
            [table]).fetchone()[0]
        if not exists:
            continue
        cursor = db.execute(f'SELECT * FROM public."{table}" ORDER BY 1')
        names = [column[0] for column in cursor.description]
        rows[table] = [dict(zip(names, (value if value is None or isinstance(value, (int, str))
                                        else str(value) for value in row)))
                       for row in cursor.fetchall()]
    return rows


def duckdb_oracle():
    build = runpy.run_path(str(ROOT / "examples/duckdb_migration.py"))["duckdb_model"]
    result = []
    with tempfile.TemporaryDirectory(prefix="asqueel-duckdb-oracle-") as directory:
        path = str(Path(directory) / "analysis.duckdb")
        db = DuckdbDatabase({"dbname": path}, application_schemas=SCHEMAS)
        for version, options, apply, after in STEPS:
            desired = render_migration(build(version))
            migrator = SqlMigrator(db, structure=desired, **options)
            migrator.prepareMigrationCommands()
            step = {"version": version, "options": options, "apply": apply, "desired": desired,
                    "sql": migrator.getChanges(), "warnings": list(migrator.warnings),
                    "skipped": list(migrator.skipped), "error": None}
            if apply:
                try:
                    migrator.applyChanges()
                except Exception as error:
                    step["error"] = {"type": type(error).__name__, "message": str(error)}
                db.closeConnection()
                step["backups"] = migrator.verifyConversionBackups()
                repeat = SqlMigrator(db, structure=desired, **options)
                repeat.prepareMigrationCommands()
                step["residual"] = repeat.getChanges()
            db.closeConnection()
            reader = DuckdbReader({"dbname": path})
            step["actual"] = reader.get_json_struct("analysis", SCHEMAS)
            for sql in after:
                db.execute(sql)
            step["rows"] = table_rows(db)
            db.closeConnection()
            result.append(step)
    return result


if __name__ == "__main__":
    steps = duckdb_oracle()
    target = ROOT / "test/fixtures/duckdb.json"
    target.write_text(json.dumps(steps, indent=2, ensure_ascii=False) + "\n")
    print(f"Python DuckDB: {len(steps)} steps recorded.")
