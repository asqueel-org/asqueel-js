import {Bag} from '@genrojs/bag';
import {fromTytx, toTytx} from '@genrojs/tytx';

function marked(value) {
    if (typeof value === 'string') return value + '::T';
    const wire = toTytx(value, null, {_forceSuffix:true});
    return /::[A-Z0-9]+$/.test(wire) ? wire : wire + '::JS';
}

export function storedValue(value, dtype) {
    if (!(value instanceof Bag)) return value;
    if (!value.length) return null;
    if (dtype !== 'X') return value.toXml();
    const copy = value.deepcopy();
    for (const node of copy.traverse()) {
        for (const [k,v] of Object.entries(node.attr)) {
            if (!/^xml(ns)?(:|$)/.test(k)) node.setAttr({[k]:marked(v)});
        }
        const data = node.getValue(true);
        if (data instanceof Bag) {
            if (!data.length) node.setAttr({_T:'BAG'});
        } else if (typeof data !== 'string') {
            const wire = marked(data), pos = wire.lastIndexOf('::');
            node.setValue(wire.slice(0,pos));
            node.setAttr({_T:wire.slice(pos+2)});
        }
    }
    return '<GenRoBag>' + copy.toXml() + '</GenRoBag>';
}

function readBag(xml) {
    if (xml == null) return new Bag();
    const bag = Bag.fromXml(xml);
    for (const node of bag.traverse()) {
        const type = node.attr._T;
        if (type) {
            delete node.attr._T;
            if (type === 'BAG') node.setValue(new Bag());
            else node.setValue(fromTytx((node.getValue(true) ?? '')+'::'+type));
        }
        for (const [k,v] of Object.entries(node.attr)) {
            if (typeof v === 'string' && /::[A-Z0-9]+$/.test(v)) node.setAttr({[k]:fromTytx(v)});
        }
    }
    return bag;
}

export function handleBagColumns(rows, fields) {
    if (!fields?.length) return;
    const added = new Set();
    for (const row of rows) for (const [field,spread] of fields) {
        const bag = readBag(row[field]);
        row[field] = spread ? null : bag;
        if (spread) for (const [path,value] of bag.getLeaves()) {
            const name = field + '_' + path.replaceAll('.','_');
            added.add(name);
            Object.defineProperty(row,name,{value,enumerable:true,writable:true,configurable:true});
        }
    }
    for (const row of rows) for (const name of added) if (!Object.hasOwn(row,name)) row[name]=null;
}
