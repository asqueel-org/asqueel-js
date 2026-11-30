// JavaScript twin of examples/duckdb_migration.py: the DuckDB migration scenario.
// duckdbModel(version) returns the recipe of that version.
export function duckdbModel(version = 1) {
    return root => {
        const packages = root.db({name: 'analysis', implementation: 'duckdb'}).packages();
        const crm = packages.package({name: 'crm'}).tables();

        if (version < 6) {
            const region = crm.table({name: 'region', pkey: 'id'}).columns();
            region.column({name: 'id', dtype: 'serial'});
            region.column({name: 'name', dtype: 'A', size: ':40'});
        }

        const customer = crm.table({name: 'customer', pkey: 'id', comment: 'Customers'}).columns();
        customer.column({name: 'id', dtype: 'I', notnull: true});
        customer.column({name: 'name', dtype: 'A', size: ':40', indexed: version < 5});
        const regionId = customer.column({name: 'region_id', dtype: 'L'});
        if (version < 6) regionId.relation({related_column: 'crm.region.id', foreign_key: true});
        customer.column({name: 'note', dtype: version === 2 ? 'D' : 'T', comment: 'Free text'});
        if (version >= 2) customer.column({name: 'email', dtype: 'T'});

        if (version < 5) {
            const scratch = crm.table({name: 'scratch', pkey: 'id'}).columns();
            scratch.column({name: 'id', dtype: 'I', notnull: true});
            scratch.column({name: 'payload', dtype: 'T'});
        }

        const stats = packages.package({name: 'stats'}).tables();
        const measure = stats.table({name: 'measure', pkey: 'id'}).columns();
        measure.column({name: 'id', dtype: 'I', notnull: true});
        measure.column({name: 'label', dtype: version >= 4 ? 'I' : 'T'});
        measure.column({name: 'value', dtype: version >= 2 ? 'I' : 'T'});
        measure.column({name: 'amount', dtype: 'N', size: version >= 2 ? '14,2' : '12,2'});
        measure.column({name: 'taken', dtype: 'D'});
        if (version < 5) measure.column({name: 'seq', dtype: 'serial'});
    };
}
