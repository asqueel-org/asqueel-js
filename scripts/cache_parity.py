"""Run from the Python checkout with PYTHONPATH including its tests and src.
Set ASQUEEL_TEST_DSN, PGHOST, PGPORT, ASQUEEL_RAW_ADDON and pass the built
Rust postgres_cache test executable. Uses a new database, dropped on exit.
"""
import os
from pathlib import Path
import re
import subprocess
import sys

from psycopg.conninfo import make_conninfo

from tests.cached_fetch.test_projection import declare
from tests.option_tables_support import migrated_db


def check(binary):
    with migrated_db('postgres', None, declare, declare_db=lambda db: db.options().cachedFetch()) as db:
        invoice = db.table('app.invoice')
        schema = invoice.model.sqlschema
        customer = db.table('app.customer')
        for i, state in enumerate(['VIC', 'NSW'], 1):
            customer.insert(dict(id=i, state=state))
        for i, (cid, amount, label) in enumerate([(1, 10, 'yes'), (1, 20, 'yes'), (2, 15, 'yes'),
                                                 (None, 17, 'yes'), (1, 900, 'no')], 1):
            invoice.insert(dict(id=i, cid=cid, amount=amount, label=label))
        db.commit()
        invoice.query('$id, $cid AS client, @cid.state AS state, $amount, $label, $amount * 2 AS doubled',
                      order_by='$id').fetch(destinationName='py:invoices')
        cached = invoice.cached('py:invoices')
        assert cached.search('yes') == 4
        cached.sort('amount DESC')
        js = ['node', str(Path(__file__).with_name('cache-parity.mjs')), schema]
        subprocess.run(js, check=True)
        keys = ['py:invoices', 'js:invoices']
        env = dict(os.environ, ASQUEEL_PARITY_KEYS=','.join(keys),
                   ASQUEEL_TEST_DSN=make_conninfo(os.environ['ASQUEEL_TEST_DSN'], dbname=schema))
        result = subprocess.run([binary, '--ignored', '--nocapture', 'grouped_cache_parity'],
                                env=env, text=True, stdout=subprocess.PIPE, check=True)
        print(result.stdout)
        keys.append(re.search(r'PARITY_KEY=(\S+)', result.stdout)[1])
        customer.query(where='$id=1').sql_update({'state': 'WA'})
        db.commit()
        subprocess.run([*js, *keys], check=True)
        for key in keys:
            cached = invoice.cached(key)
            q = cached.query('$state, COUNT(*) AS n, SUM($amount) AS total', where='$amount >= :minimum',
                             group_by='$state', having='SUM($amount) >= :threshold',
                             order_by='total DESC, $state', limit=1, offset=1,
                             sqlparams=dict(minimum=10, threshold=17))
            assert q.count() == 2
            assert q.fetch(row_factory=tuple) == [(None, 1, 17)]
            assert cached.query('$state, @client.state AS live', where='$id=1').fetch(
                row_factory=tuple) == [('VIC', 'WA')]
            print('Python read', key)


if __name__ == '__main__':
    check(sys.argv[1])
