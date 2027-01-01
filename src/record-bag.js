import {substituteParameters} from './parameter-tokens.js';
import {Bag, BagResolver} from '@genrojs/bag';
import {keyColumns, keyValues} from './record-input.js';
import {UnsupportedFeatureError} from './query-errors.js';

function storeCheck(value) {
    if (value != null && value !== false && value !== '_main_db')
        throw new UnsupportedFeatureError('Named database stores are not available');
}
class Edge extends BagResolver {
    constructor(resolve) {super({cacheTime:0});this.readEdge=resolve;}
    load() {return this.readEdge();}
}
function selector(keys,values) {
    const sqlparams = {};
    const where = keys.map((field,i) => {
        sqlparams['record_key_'+i] = values[i];
        return '$'+field+'=:record_key_'+i;
    }).join(' AND ');
    return {where,sqlparams};
}
export function deferredRecord(db, name, key, options = {}) {
    const table=db.resolveTable(name,false);
    const {authorize,ignoreMissing=false,storename,_storename,sqlContextName=null,joinConditions={},virtual_columns='',...extra}=options;
    if (Object.keys(extra).length) throw new UnsupportedFeatureError('Unsupported record options: '+Object.keys(extra));
    if (storename!=null && _storename!=null) throw new Error('Specify only one store');
    const conditions=structuredClone(joinConditions);
    const joinKey=(to,from)=>(to+'_'+from).replaceAll('.','_');
    async function read(model, filter, via, missing, one, many, order, virtual, joins) {
        storeCheck(storename ?? _storename ?? db.environment().storename);
        storeCheck(model.a.storename);
        if (authorize && !(await authorize(db.table(model.key),via))) throw new Error('Read denied for '+model.key);
        const result = new Bag(), table=db.table(model.key);
        const fields=(virtual ?? '').split(',').map(s=>s.trim()).filter(Boolean);
        const columns=['*',...fields.filter(f=>!f.startsWith('@')).map(f=>'$'+f.replace(/^\$/,''))].join(',');
        if (order!==null) {
            const keys=keyColumns(model);
            const order_by=[order,...keys.map(k=>'$'+k)].filter(Boolean).join(',');
            for (const row of await table.query({...filter,columns,order_by}).fetch()) {
                const id=keys.length===1 ? row[keys[0]] : JSON.stringify(keys.map(k=>row[k]));
                result.setItem([String(id)],null,{...row,_pkey:String(id),_relation_value:id,_from_fld:'',
                    _target_fld:model.key+'.'+model.a.pkey,_sqlContextName:sqlContextName});
            }
            return result;
        }
        const row=await table.query({...filter,columns,ignore_partition:true,exclude_draft:false,
            exclude_logical_deleted:false}).fetchRecord(missing);
        if (!row) return result;
        for(const [k,v] of Object.entries(row)) result.setItem([k],v);
        for(const [path,join] of db.model.relations) {
            if(!path.startsWith(model.key+'.@')) continue;
            const label=path.slice(model.key.length+1),forward=join.mode==='O';
            const extraFilter=joins[label] ?? joins[joinKey(forward?join.one_relation:join.many_relation,forward?join.many_relation:join.one_relation)];
            const collection=!forward&&!join.one_one&&!extraFilter?.one_one, setting=collection?many:one;
            if(!setting)continue;
            const from=forward?join.many_relation:join.one_relation, to=forward?join.one_relation:join.many_relation;
            const local=from.split('.').at(-1), remote=to.split('.').at(-1);
            const target=db.resolveTable(to.slice(0,to.lastIndexOf('.')),false);
            const nested=fields.filter(f=>f.startsWith(label+'.')).map(f=>f.slice(label.length+1)).join(',');
            const attrs={mode:join.mode,_from_fld:from,_target_fld:to,_sqlContextName:sqlContextName,
                _virtual_columns:nested || null,...(forward?{_auto_relation_value:local}:{_relation_value:row[local]})};
            if(typeof setting==='string')attrs._resolver_name=setting;
            result.setItem([label],new Edge(async()=>{
                if(join.external_relation||join.cnd||join.join_on||join.between||join.case_insensitive||join.storefield)
                    throw new UnsupportedFeatureError('Unsupported record relation '+path);
                const left=model.composites.get(local)?.a.columns?.split(',').map(k=>k.trim()) ?? [local];
                const right=target.composites.get(remote)?.a.columns?.split(',').map(k=>k.trim()) ?? [remote];
                if(left.length!==right.length||left.some(k=>!Object.hasOwn(row,k)))
                    throw new UnsupportedFeatureError('Missing record relation fields for '+path);
                const parts=left.map(k=>result.getItem([k]));
                if(parts.some(v=>v==null))return new Bag();
                const filter=selector(right,parts);
                if(extraFilter){
                    const clause=extraFilter.condition.replace(/\$tbl\.(\w+)/g,(_,field)=>'$'+field);
                    const where=substituteParameters(clause,match=>{
                        const name=match.groups.parameter;
                        if(name.startsWith('env_'))return match[0];
                        if(!Object.hasOwn(extraFilter.params??{},name))throw new Error('Missing join parameter '+name);
                        const value=extraFilter.params[name];
                        if(value==null)return 'NULL';
                        const key='__join_extra_'+name;
                        filter.sqlparams[key]=value;
                        return typeof value==='string' && /^\s+IS\s+(?:NOT\s+)?NULL\b/i.test(clause.slice(match.index+match[0].length))
                            ? 'CAST(:'+key+' AS TEXT)' : ':'+key;
                    });
                    filter.where='('+filter.where+') AND ('+where+')';
                }
                return read(target,filter,label,true,one,many,
                    collection?(join.many_order_by||target.a.order_by||''):null,nested,joins);
            }),attrs);
        }
        return result;
    }
    return {
        setJoinCondition(target,from,condition,{one_one=false,...params}={}){
            conditions[joinKey(target,from)]={condition,one_one,params};
        },
        async output(mode,one=true,many=true){
        if(mode!=='bag')throw new UnsupportedFeatureError("record supports output('bag') only");
        for(const setting of [one,many]) if(setting!=null&&!['boolean','string'].includes(typeof setting))
            throw new TypeError('Expected a boolean or resolver name');
        return read(table,selector(keyColumns(table),keyValues(table,key)),null,ignoreMissing,one,many,null,virtual_columns,structuredClone(conditions));
    }};
}
