import {defineModel} from '@asqueel/asqueel-js';

export const fixture = sqlschema => defineModel(root => {
    const db = root.db({name:'cache',implementation:'postgres'});
    db.options().cachedFetch();
    const pkg = db.packages().package({name:'app',sqlschema,sqlprefix:false});
    const customer = pkg.table({name:'customer',pkey:'id'});
    customer.column({name:'id',dtype:'L'});
    customer.column({name:'state',dtype:'T'});
    const invoice = pkg.table({name:'invoice',pkey:'id'});
    invoice.column({name:'id',dtype:'L'});
    invoice.column({name:'cid',dtype:'L'}).relation({related_column:'app.customer.id'});
    invoice.column({name:'amount',dtype:'L',name_long:'Total'});
    invoice.column({name:'label',dtype:'T'});
    invoice.computedColumn({name:'score',dtype:'L',depends_on:'$amount'});
});
export const columns = '$id, $cid AS client, @cid.state AS state, $amount, $label, $amount * 2 AS doubled';
export const grouped = {columns:'$state, COUNT(*) AS n, SUM($amount) AS total',where:'$amount >= :minimum',
    group_by:'$state',having:'SUM($amount) >= :threshold',order_by:'total DESC, $state',
    limit:1,offset:1,sqlparams:{minimum:10,threshold:17}};
