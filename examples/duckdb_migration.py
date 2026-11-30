"""Independent Python model for the DuckDB migration scenario.

Each version changes the model of the previous one:

- 1: tables, a serial column, comments, a foreign key, an index.
- 2: a new column, a text column to integer with lost values, a wider
  numeric size, and a type change on a table with an index.
- 3: version 2 without the type change on the table with an index.
- 4: version 3 and a text column to integer, applied with backup.
- 5: version 4 without a table, a serial column and an index.
- 6: version 5 without the region table and its foreign key (plan only).
"""
from asqueel import SqlBuilder


def duckdb_model(version=1):
    model = SqlBuilder()
    packages = model.source.db("analysis", implementation="duckdb").packages()
    crm = packages.package("crm").tables()

    if version < 6:
        region = crm.table("region", pkey="id").columns()
        region.column("id", dtype="serial")
        region.column("name", dtype="A", size=":40")

    customer = crm.table("customer", pkey="id", comment="Customers").columns()
    customer.column("id", dtype="I", notnull=True)
    customer.column("name", dtype="A", size=":40", indexed=version < 5)
    region_id = customer.column("region_id", dtype="L")
    if version < 6:
        region_id.relation("crm.region.id", foreign_key=True)
    customer.column("note", dtype="D" if version == 2 else "T", comment="Free text")
    if version >= 2:
        customer.column("email", dtype="T")

    if version < 5:
        scratch = crm.table("scratch", pkey="id").columns()
        scratch.column("id", dtype="I", notnull=True)
        scratch.column("payload", dtype="T")

    stats = packages.package("stats").tables()
    measure = stats.table("measure", pkey="id").columns()
    measure.column("id", dtype="I", notnull=True)
    measure.column("label", dtype="I" if version >= 4 else "T")
    measure.column("value", dtype="I" if version >= 2 else "T")
    measure.column("amount", dtype="N", size="14,2" if version >= 2 else "12,2")
    measure.column("taken", dtype="D")
    if version < 5:
        measure.column("seq", dtype="serial")
    return model
