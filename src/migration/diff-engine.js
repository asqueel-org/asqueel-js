// Translation of asqueel_migration/diff_engine.py (asqueel-migration v0.4.0).
// Comparison engine between the desired structure of a producer and the
// current structure of a database reader. dictdiffer gives triples
// (event, path, changes); dictDifferChanges turns them into typed events
// 'added', 'removed' and 'changed'.

import * as dictdiffer from './dictdiffer.js';
import {get, pop, truthy} from './python.js';

// Maps to isinstance(value, dict).
const isDict = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Set) && !(value instanceof Map);

/**
 * Mixin with the comparison logic between ORM and DB structures.
 * The host must have `sqlStructure` (from the reader) and `ormStructure`
 * (working copy of the desired structure).
 */
export const DiffMixin = Base => class extends Base {
    /**
     * Compute the diff between the SQL structure and the ORM structure.
     * When sqlStructure is null (the DB does not exist), an empty root is used,
     * so that all the ORM entities are "to be added".
     * Returns the iterator of dictdiffer triples [event, path, changes].
     */
    get diff() {
        let sqlStructure = truthy(this.sqlStructure) ? this.sqlStructure : {'root': {}};
        let ormStructure = this.ormStructure;
        const sqlRoot = get(sqlStructure, 'root', {});
        const ormRoot = get(ormStructure, 'root', {});
        if (get(sqlRoot, 'entity_name') && get(ormRoot, 'entity_name')) {
            // The target database is selected by the connection. Once it
            // exists, its name is descriptive metadata and does not affect
            // whether it can host the application. Use shallow copies so the
            // caller-injected structures stay unchanged.
            sqlStructure = {...sqlStructure};
            sqlStructure['root'] = {...sqlRoot};
            pop(sqlStructure['root'], 'entity_name', null);
            ormStructure = {...ormStructure};
            ormStructure['root'] = {...ormRoot};
            pop(ormStructure['root'], 'entity_name', null);
        }
        return dictdiffer.diff(sqlStructure, ormStructure);
    }

    /**
     * Normalize the dictdiffer output into typed events.
     * Yields pairs [eventType, kw]: eventType is 'added', 'removed' or 'changed'.
     * kw has the keys of the handler parameters (item, changedAttribute,
     * oldvalue, newvalue, entity, entityName), as Python passes them with **kw.
     * Attributes with the value `_auto_` (notnull of PK columns) give no event.
     */
    * dictDifferChanges() {
        for (const [diffevent, path, difflist] of this.diff) {
            // The path can be a list or a dot-separated string
            const pathlist = Array.isArray(path) ? path : (
                path ? path.split('.') : []
            );

            // Check if the path contains 'attributes' - a change of the
            // attributes of an existing entity, not an add/remove of the entity
            const attributesIndex = this.getAttributesIndexInPath(pathlist);

            if (diffevent === 'change' && attributesIndex < 0) {
                // Structural metadata normally matches by construction, but a
                // malformed or hand-built structure must not crash the diff
                // normalizer. Represent the scalar change consistently and let
                // the command dispatcher decide whether it is actionable.
                const item = this.getItemFromPathlist(
                    this.ormStructure, pathlist.slice(0, -1),
                );
                if (!isDict(item) || !Object.hasOwn(item, 'entity')) {
                    continue;
                }
                const [oldvalue, newvalue] = difflist;
                yield ['changed', {
                    item: item,
                    changedAttribute: pathlist[pathlist.length - 1],
                    oldvalue: oldvalue,
                    newvalue: newvalue,
                    entity: item['entity'],
                    entityName: item['entity_name'],
                }];
            } else if (attributesIndex > 0) {
                // --- CHANGED event ---
                // Navigate up to the entity node in the ORM to get updated data
                // Python creates kw once and yields the same dict for each attribute.
                const kw = {};
                const item = this.getItemFromPathlist(
                    this.ormStructure, pathlist.slice(0, attributesIndex),
                );
                const oldAttributes = this.getItemFromPathlist(
                    this.sqlStructure, pathlist.slice(0, attributesIndex),
                )['attributes'];
                const newAttributes = item['attributes'];

                let changedAttributes = [];
                if (['add', 'remove'].includes(diffevent) && pathlist[pathlist.length - 1] === 'attributes') {
                    // Addition/removal of attributes: filter out _auto_ values
                    changedAttributes = difflist.filter(([, v]) => v !== '_auto_').map(([k]) => k);
                } else {
                    // Change of a single specific attribute
                    changedAttributes = [pathlist[attributesIndex + 1]];
                }

                for (const changedAttribute of changedAttributes) {
                    kw['item'] = item;
                    kw['changedAttribute'] = changedAttribute;
                    kw['oldvalue'] = get(oldAttributes, changedAttribute);
                    kw['newvalue'] = get(newAttributes, changedAttribute);
                    kw['entity'] = item['entity'];
                    kw['entityName'] = item['entity_name'];
                    yield ['changed', kw];
                }
            } else {
                // --- ADDED or REMOVED event ---
                // The difflist contains the added or removed entities
                let collection = Object.fromEntries(difflist);
                // If the dict contains a single item with entity_name,
                // wrap it as {entity_name: item}
                if (get(collection, 'entity_name')) {
                    collection = {[collection['entity_name']]: collection};
                }
                for (const item of Object.values(collection)) {
                    const kw = {};
                    kw['item'] = item;
                    kw['entity'] = item['entity'];
                    kw['entityName'] = item['entity_name'];
                    yield [diffevent === 'add' ? 'added' : 'removed', kw];
                }
            }
        }
    }

    /**
     * Navigate a nested dictionary following a list of keys.
     * Used to reach an entity in the JSON structure from a dictdiffer path.
     */
    getItemFromPathlist(d, pathlist) {
        if (typeof pathlist === 'string') {
            pathlist = [pathlist];
        }
        for (const p of pathlist) {
            d = d[p];
        }
        return d;
    }

    /**
     * Find the position of 'attributes' in the dictdiffer path.
     * Return its index, or -1 if it is not present.
     */
    getAttributesIndexInPath(pathlist) {
        if (pathlist.includes('attributes')) {
            return pathlist.indexOf('attributes');
        }
        return -1;
    }
};
