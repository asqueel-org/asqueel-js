import {visible} from './cache-query.js';
import {CachedQuery, describe, restore} from './cache-query.js';
/** PostgreSQL materialized selections on a dedicated cache connection. */
const queues=new WeakMap();
const ident=value=>'"'+String(value).replaceAll('"','""')+'"';
const qualified=value=>'"_asql_".'+ident(value);
function destination(key) {
    if(typeof key!=='string'||!key.includes(':')||key.includes('\0'))throw new Error('Expected owner:name');
    const split=key.indexOf(':'),owner=key.slice(0,split),name=key.slice(split+1);
    if(!owner||!name||owner.trim()!==owner||owner.startsWith('!')||/[,()]/.test(owner))throw new Error('Expected owner:name');
    return {key,owner,name};
}
async function physical(prefix,owner,name) {
    const safe=s=>s.replace(/[^\p{L}\p{N}]/gu,'_');let result=prefix+safe(owner)+'_'+safe(name);
    if(new TextEncoder().encode(result).length<=63)return result;
    const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(name));
    let head=prefix+safe(owner)+'_';while(new TextEncoder().encode(head).length>51)head=head.slice(0,-1);
    return head+[...new Uint8Array(hash).slice(0,6)].map(n=>n.toString(16).padStart(2,'0')).join('');
}
async function transaction(adapter,work) {
    if(adapter?.dialect!=='postgres')throw new Error('Cached selections require PostgreSQL');
    const previous=queues.get(adapter)??Promise.resolve();
    const next=previous.then(async()=>{await adapter.execute('BEGIN');try {const result=await work(adapter);await adapter.execute('COMMIT');return result;}catch(error){await adapter.execute('ROLLBACK');throw error;}});
    queues.set(adapter,next.catch(()=>{}));return next;
}
async function locked(db,table,key,mode='UPDATE') {
    const [row]=await db.query(`SELECT *,created::text AS cache_version FROM _asql_._asql_cached_fetch WHERE id=$1 FOR ${mode}`,[key]);
    if(!row||row.tablename!==table)throw new Error('Unknown cache or wrong table');
    const {owner,name} = destination(key);
    if(row.sqltable !== await physical('p',owner,name) ||
        row.sort_sqltable && row.sort_sqltable !== await physical('s',owner,name))
        throw new Error('Unexpected cache table');
    return row;
}
async function columns(db,name) {
    return db.query(`SELECT a.attname AS name,t.typcategory='S' AS text FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid JOIN pg_namespace n ON n.oid=c.relnamespace JOIN pg_type t ON t.oid=a.atttypid WHERE n.nspname='_asql_' AND c.relname=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`,[name]);
}
export async function materialize(adapter,table,compiled,key,expressions,dialect) {
    if (dialect !== 'postgres') throw new Error('Cached selections require PostgreSQL');
    const projection = describe(compiled,expressions);
    const dest=destination(key),name=await physical('p',dest.owner,dest.name),sort=await physical('s',dest.owner,dest.name);
    return transaction(adapter,async db=>{
        await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[key]);await db.query('SELECT pg_advisory_xact_lock(187232,hashtext($1))',[name]);
        if((await db.query('SELECT id FROM _asql_._asql_cached_fetch WHERE sqltable=$1 AND id<>$2',[name,key])).length)throw new Error('Cache identifier collision');
        const [old]=await db.query('DELETE FROM _asql_._asql_cached_fetch WHERE id=$1 RETURNING sort_sqltable',[key]);
        if(old?.sort_sqltable){if(old.sort_sqltable!==sort)throw new Error('Unexpected sort table');await db.execute('DROP TABLE IF EXISTS '+qualified(sort));}
        await db.execute('DROP TABLE IF EXISTS '+qualified(name));
        await db.execute(`CREATE UNLOGGED TABLE ${qualified(name)} AS SELECT result.*, row_number() OVER () - 1 AS _rowidx FROM (${compiled.sql}) result`,compiled.params);
        await db.execute(`CREATE UNIQUE INDEX ON ${qualified(name)} (_rowidx)`);
        const [row]=await db.query(`INSERT INTO _asql_._asql_cached_fetch (id,owner,name,tablename,sqlschema,sqltable,rowcount,created,projection) SELECT $1,$2,$3,$4,'_asql_',$5,count(*),CURRENT_TIMESTAMP,$6 FROM ${qualified(name)} RETURNING rowcount`,[key,dest.owner,dest.name,table,name,projection]);return Number(row.rowcount);
    });
}
export class CachedSelection {
    constructor(adapter,table,key,db) {
        destination(key);
        this.adapter=adapter;
        this.table=table;
        this.key=key;
        this.#db=db;
    }
    #db;
    #read(work) {
        return transaction(this.adapter,async adapter => {
            const row = await locked(adapter,this.table,this.key,'SHARE');
            const fields = restore(row,await columns(adapter,row.sqltable),this.#db);
            return work(adapter,this.#db,row,fields);
        });
    }
    get metadata() { return this.#read((adapter,db,row,fields) => visible(fields).map(({computed,...rest})=>rest)); }
    query(options = {}) {
        // Queue the revision check now, even when the first fetch is deferred.
        const revision = () => transaction(this.adapter,async adapter =>
            locked(adapter,this.table,this.key,'SHARE'));
        return new CachedQuery(work => this.#read(work),options,revision);
    }
    count() { return this.query().count(); }
    async sort(orderBy){if(orderBy!==null&&(typeof orderBy!=='string'||!orderBy.trim()))throw new Error('Use null to clear sorting');return this.rebuild({sort_order_by:orderBy});}
    async search(seed){if(seed!==null&&(typeof seed!=='string'||!seed.trim()))throw new Error('Use null to clear searching');return this.rebuild({search_seed:seed});}
    async rebuild(change){
        const {owner,name}=destination(this.key),sort=await physical('s',owner,name);
        return transaction(this.adapter,async db=>{
            await db.query('SELECT pg_advisory_xact_lock(hashtext($1))',[this.key]);
            const row={...await locked(db,this.table,this.key),...change},fields=await columns(db,row.sqltable);
            const metadata=JSON.parse(row.projection || '{}').columns ?? [];
            const blocked=new Set(metadata.flatMap(f=>f.computed?.steps.flatMap(s=>s.outputs)??[]));
            const hidden=new Set(metadata.flatMap(f=>f.computed?.hidden??[]));
            let order='_rowidx';
            if(row.sort_order_by){order=row.sort_order_by.split(',').map(part=>{
                const match=part.trim().match(/^"?([A-Za-z_][A-Za-z0-9_]*)"?\s*(ASC|DESC)?(?:\s+NULLS\s+(FIRST|LAST))?$/i);
                if(!match||blocked.has(match[1])||!fields.some(f=>f.name===match[1]))throw new Error('Invalid cached sort column');
                return ident(match[1])+' '+(match[2]??'ASC').toUpperCase()+(match[3]?' NULLS '+match[3].toUpperCase():'');
            }).join(', ')+', _rowidx';}
            const params=[],conditions=[];
            if(row.search_seed){const text=fields.filter(f=>f.text&&!hidden.has(f.name)).map(f=>`COALESCE(${ident(f.name)},'')`).join(" || ' ' || ");if(!text)throw new Error('No text column to search');
                for(const token of row.search_seed.trim().split(/\s+/)){params.push('%'+token.replace(/[\\%_]/g,c=>'\\'+c)+'%');conditions.push(`(${text}) ILIKE $${params.length} ESCAPE '\\'`);}}
            await db.execute('DROP TABLE IF EXISTS '+qualified(sort));
            const active=row.sort_order_by!==null||row.search_seed!==null;
            let count=Number(row.rowcount);
            if(active){await db.execute(`CREATE UNLOGGED TABLE ${qualified(sort)} AS SELECT _rowidx,row_number() OVER (ORDER BY ${order}) - 1 AS _sortidx FROM ${qualified(row.sqltable)}${conditions.length?' WHERE '+conditions.join(' AND '):''}`,params);await db.execute(`CREATE UNIQUE INDEX ON ${qualified(sort)} (_sortidx)`);count=Number((await db.query('SELECT count(*) AS count FROM '+qualified(sort)))[0].count);}
            await db.execute('UPDATE _asql_._asql_cached_fetch SET sort_sqltable=$2,sort_order_by=$3,search_seed=$4 WHERE id=$1',[this.key,active?sort:null,row.sort_order_by,row.search_seed]);return count;
        });
    }
    async fetch({start=0,count=null}={}) {
        if(!Number.isSafeInteger(start)||start<0||count!==null&&(!Number.isSafeInteger(count)||count<1))throw new Error('Invalid cache window');
        return this.query({offset:start,limit:count}).fetch();
    }

}
export async function cleanupCachedTables(adapter,owner) {
    destination(owner+':cleanup');
    return transaction(adapter,async db=>{
        const rows=await db.query('DELETE FROM _asql_._asql_cached_fetch WHERE owner=$1 RETURNING name,sqltable,sort_sqltable',[owner]);
        for(const row of rows){const expected=await physical('p',owner,row.name),sort=await physical('s',owner,row.name);if(row.sqltable!==expected||row.sort_sqltable&&row.sort_sqltable!==sort)throw new Error('Unexpected cache table');if(row.sort_sqltable)await db.execute('DROP TABLE IF EXISTS '+qualified(sort));await db.execute('DROP TABLE IF EXISTS '+qualified(expected));}
        return rows.length;
    });
}
