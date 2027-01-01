"""Composed reads on SQLite: SQL, parameters, rows and counts of the pinned Python reference.

The model and the rows are those of tests/test_composed_reads_backends.py in the
reference checkout. test/composed-read-inputs.json describes each case as a tree:
a base query ({table, columns, ...}), a set operation ({operation, left, right})
or a query on a query ({source, columns, ...}).
"""
import ast
import json
from operator import add, and_, or_, sub

from python_reference import ROOT, CORE

from asqueel import AsqueelDb, SqlDatabaseConfig

OPERATIONS = {'union': add, 'unionAll': or_, 'intersect': and_, 'except': sub}
OPTIONS = ('where', 'order_by', 'limit', 'group_by')


def corpus():
    """TABLES, ROWS and model() of the reference test module, without its test imports."""
    tree = ast.parse((CORE / 'tests/test_composed_reads_backends.py').read_text())
    keep = [node for node in tree.body
            if isinstance(node, ast.Assign) and node.targets[0].id in ('TABLES', 'ROWS', 'PRODUCT_COLUMNS', 'PRODUCT_QUERY', 'LINE_CUSTOMER')
            or isinstance(node, ast.FunctionDef) and node.name == 'model']
    scope = {'SqlDatabaseConfig': SqlDatabaseConfig}
    exec(compile(ast.Module(body=keep, type_ignores=[]), 'test_composed_reads_backends.py', 'exec'), scope)
    return scope['TABLES'], scope['ROWS'], scope['model']


def build(db, recipe):
    """The Python query of one recipe tree."""
    if 'operation' in recipe:
        return OPERATIONS[recipe['operation']](build(db, recipe['left']), build(db, recipe['right']))
    options = {key: recipe[key] for key in OPTIONS if key in recipe}
    options.update(recipe.get('sqlparams', {}))
    if 'source' in recipe:
        return build(db, recipe['source']).query(recipe['columns'], **options)
    return db.table(recipe['table']).query(recipe['columns'], **options)


def oracle():
    TABLES, ROWS, model = corpus()
    owner = AsqueelDb(model('sqlite'))
    db = owner.open()
    try:
        for name, columns in TABLES.items():
            db.execute(f'CREATE TABLE {name}({columns})').close()
            db.execute(f'INSERT INTO {name} VALUES {ROWS[name]}').close()
        db.commit()
        cases = []
        for case in json.loads((ROOT / 'test/composed-read-inputs.json').read_text()):
            query = build(db, case['query'])
            if case.get('error'):
                try:
                    query.compiled
                except ValueError as error:
                    cases.append(dict(name=case['name'], error=str(error)))
                    continue
                raise AssertionError(f"{case['name']}: Python accepted the query")
            compiled = query.compiled
            expected = dict(sql=compiled.sql, params=dict(compiled.params),
                            rows=[dict(row) for row in query.fetch()])
            if case.get('count'):
                expected['count'] = query.count()
            cases.append(dict(name=case['name'], expected=expected))
        return dict(cases=cases)
    finally:
        db.rollback()
        db.close()


if __name__ == '__main__':
    result = oracle()
    (ROOT / 'test/fixtures/composed-reads.json').write_text(json.dumps(result, indent=2, ensure_ascii=False) + '\n')
    print(f"Python: {len(result['cases'])} composed read cases")
