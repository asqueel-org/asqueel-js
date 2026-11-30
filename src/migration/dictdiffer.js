// Translation of dictdiffer 0.10.0: the function `diff` of dictdiffer/__init__.py
// and the parts of dictdiffer/utils.py that `diff` uses (EPSILON, PathLimit,
// are_different).
//
// SPDX-FileCopyrightText: 2013 Fatih Erikli.
// SPDX-FileCopyrightText: 2013, 2014, 2015, 2016 CERN.
// SPDX-FileCopyrightText: 2017-2019 ETH Zurich, Swiss Data Science Center, Jiri Kuncar.
// SPDX-License-Identifier: MIT
//
// Permission is hereby granted, free of charge, to any person obtaining
// a copy of this software and associated documentation files (the
// "Software"), to deal in the Software without restriction, including
// without limitation the rights to use, copy, modify, merge, publish,
// distribute, sublicense, and/or sell copies of the Software, and to
// permit persons to whom the Software is furnished to do so, subject to
// the following conditions:
//
// The above copyright notice and this permission notice shall be
// included in all copies or substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND,
// EXPRESS OR IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF
// MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
// NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE
// LIABLE FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION
// OF CONTRACT, TORT OR OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION
// WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.
//
// Python yields tuples (event, path, changes): here they are arrays. A dict
// is a plain JavaScript object, a list is an Array, a set is a Set.

import {deepcopy, equal} from './python.js';

const [ADD, REMOVE, CHANGE] = ['add', 'remove', 'change'];

// ---------------------------------------------------------------------------
// dictdiffer/utils.py
// ---------------------------------------------------------------------------

/** Maps to sys.float_info.epsilon. */
export const EPSILON = Number.EPSILON;

/** Class to limit recursion depth during the diff execution. */
export class PathLimit {
    /**
     * Build a nested dictionary of the path limits.
     * A Map is used because Python keys keep their type (int or str).
     */
    constructor(pathLimits = [], finalKey = null) {
        this.finalKey = finalKey ? finalKey : '!@#$FINAL';
        this.dict = new Map();
        for (const keyPath of pathLimits) {
            let containing = this.dict;
            for (const key of keyPath) {
                if (containing.has(key)) {
                    containing = containing.get(key);
                } else {
                    containing.set(key, new Map());
                    containing = containing.get(key);
                }
            }
            containing.set(this.finalKey, true);
        }
    }

    /** Query the PathLimit object if the given keyPath is a limit. */
    pathIsLimit(keyPath) {
        let containing = this.dict;
        for (const key of keyPath) {
            if (containing.has(key)) {
                containing = containing.get(key);
            } else if (containing.has('*')) {
                containing = containing.get('*');
            } else {
                return false;
            }
        }
        return containing.has(this.finalKey) ? containing.get(this.finalKey) : false;
    }
}

// Maps to isinstance(x, (int, float)): bool is a subclass of int in Python.
const isNumType = value => typeof value === 'number' || typeof value === 'boolean';

// Maps to math.isclose(a, b, rel_tol, abs_tol).
function isclose(a, b, relTol, absTol) {
    a = Number(a);
    b = Number(b);
    if (a === b) return true;
    if (!Number.isFinite(a) || !Number.isFinite(b)) return false;
    const difference = Math.abs(b - a);
    return difference <= Math.abs(relTol * b) || difference <= Math.abs(relTol * a) || difference <= absTol;
}

/**
 * Check if 2 values are different. Numerical values are compared with the
 * tolerance. Two NaN values are not different.
 */
export function areDifferent(first, second, tolerance, absoluteTolerance = null) {
    if (equal(first, second)) {
        // values are same - simple case
        return false;
    }

    const firstIsNan = !equal(first, first);
    const secondIsNan = !equal(second, second);

    if (firstIsNan || secondIsNan) {
        // two 'NaN' values are not different (see issue #114)
        return !(firstIsNan && secondIsNan);
    } else if (isNumType(first) && isNumType(second)) {
        // two numerical values are compared with tolerance
        return !isclose(first, second, tolerance || 0, absoluteTolerance || 0);
    }
    // we got different values
    return true;
}

// ---------------------------------------------------------------------------
// dictdiffer/__init__.py
// ---------------------------------------------------------------------------

// Maps to isinstance(x, MutableMapping), isinstance(x, MutableSequence), isinstance(x, MutableSet).
const isDict = value => value !== null && typeof value === 'object' && !Array.isArray(value)
    && !(value instanceof Set);
const isList = value => Array.isArray(value);
const isSet = value => value instanceof Set;

// Maps to `value in container` on a Python set, list or tuple of keys and tuples (== comparison).
const contains = (container, value) => [...container].some(item => equal(item, value));

// Maps to _second[key].__class__(): an empty value of the same type.
function emptyLike(value) {
    if (isSet(value)) return new Set();
    if (isList(value)) return [];
    return {};
}

/**
 * Compare two dictionary/list/set objects, and return a diff result.
 * Return an iterator of the differences between the two objects. The
 * values in the diff items are deep copies of the source values.
 */
export function diff(first, second, {
    node = null, ignore = null, pathLimit = null, expand = false,
    tolerance = EPSILON, absoluteTolerance = null, dotNotation = true,
} = {}) {
    if (pathLimit != null && !(pathLimit instanceof PathLimit)) {
        pathLimit = new PathLimit(pathLimit);
    }

    // Maps to isinstance(ignore, Iterable): an Array or a Set.
    if (Array.isArray(ignore) || ignore instanceof Set) {
        const processIgnoreValue = value => {
            // Maps to isinstance(value, int): bool is a subclass of int in Python.
            if ((typeof value === 'number' && Number.isInteger(value)) || typeof value === 'boolean') {
                return [value];
            } else if (Array.isArray(value)) {
                // Python tuple(value): a tuple is an array too.
                return [...value];
            } else if (!dotNotation && typeof value === 'string') {
                return [value];
            }
            return value;
        };

        // Maps to type(ignore)(...): the same container type.
        const processed = [...ignore].map(processIgnoreValue);
        ignore = ignore instanceof Set ? new Set(processed) : processed;
    }

    /** Return dotted notation. */
    const dotted = (node, defaultType = list => [...list]) => {
        if (dotNotation && node.every(x => typeof x === 'string' && !x.includes('.'))) {
            return node.join('.');
        }
        return defaultType(node);
    };

    function* diffRecursive(first, second, node = null) {
        node = node && node.length ? node : [];

        const dottedNode = dotted(node);

        let differ = false;
        let intersection;
        let addition;
        let deletion;

        if (isDict(first) && isDict(second)) {
            // dictionaries are not hashable, we can't use sets
            /** Test if key in current node should be ignored. */
            const check = key => ignore == null || (
                !contains(ignore, dotted([...node, key], list => [...list]))
                && !contains(ignore, [...node, key])
            );

            intersection = Object.keys(first).filter(k => Object.hasOwn(second, k) && check(k));
            addition = Object.keys(second).filter(k => !Object.hasOwn(first, k) && check(k));
            deletion = Object.keys(first).filter(k => !Object.hasOwn(second, k) && check(k));

            differ = true;
        } else if (isList(first) && isList(second)) {
            const lenFirst = first.length;
            const lenSecond = second.length;
            const minLength = Math.min(lenFirst, lenSecond);

            intersection = Array.from({length: minLength}, (_, i) => i);
            addition = Array.from({length: lenSecond - minLength}, (_, i) => minLength + i);
            deletion = Array.from({length: lenFirst - minLength}, (_, i) => minLength + i).reverse();

            differ = true;
        } else if (isSet(first) && isSet(second)) {
            // Deep copy is not necessary for hashable items.
            // ORDER: Python iterates a set in hash order; JavaScript iterates a Set in insertion order.
            addition = new Set([...second].filter(item => !first.has(item)));
            if (addition.size) {
                yield [ADD, dottedNode, [[0, addition]]];
            }
            deletion = new Set([...first].filter(item => !second.has(item)));
            if (deletion.size) {
                yield [REMOVE, dottedNode, [[0, deletion]]];
            }

            return; // stop here for sets
        }

        if (differ) {
            // Compare if object is a dictionary or list.
            // Call again the parent function as recursive if dictionary have
            // child objects. Yields `add` and `remove` flags.
            for (const key of intersection) {
                // if type is not changed, call again the diff function to compare.
                // otherwise, the change will be handled as `change` flag.
                if (pathLimit && pathLimit.pathIsLimit([...node, key])) {
                    if (equal(first[key], second[key])) {
                        // Python returns here, not continue: the rest of this node is not compared.
                        return;
                    }

                    yield [CHANGE, [...node, key], [deepcopy(first[key]), deepcopy(second[key])]];
                } else {
                    const recurred = diffRecursive(first[key], second[key], [...node, key]);

                    for (const diffed of recurred) {
                        yield diffed;
                    }
                }
            }

            if (addition.length) {
                if (pathLimit) {
                    const collect = [];
                    const collectRecurred = [];
                    for (const key of addition) {
                        if (!(isSet(second[key]) || isList(second[key]) || isDict(second[key]))) {
                            collect.push([key, deepcopy(second[key])]);
                        } else if (pathLimit.pathIsLimit([...node, key])) {
                            collect.push([key, deepcopy(second[key])]);
                        } else {
                            collect.push([key, emptyLike(second[key])]);
                            const recurred = diffRecursive(emptyLike(second[key]), second[key], [...node, key]);

                            collectRecurred.push(recurred);
                        }
                    }

                    if (expand) {
                        for (const [key, val] of collect) {
                            yield [ADD, dottedNode, [[key, val]]];
                        }
                    } else {
                        yield [ADD, dottedNode, collect];
                    }

                    for (const recurred of collectRecurred) {
                        for (const diffed of recurred) {
                            yield diffed;
                        }
                    }
                } else {
                    if (expand) {
                        for (const key of addition) {
                            yield [ADD, dottedNode, [[key, deepcopy(second[key])]]];
                        }
                    } else {
                        // for additions, return a list of two-item pairs.
                        yield [ADD, dottedNode, addition.map(key => [key, deepcopy(second[key])])];
                    }
                }
            }

            if (deletion.length) {
                if (expand) {
                    for (const key of deletion) {
                        yield [REMOVE, dottedNode, [[key, deepcopy(first[key])]]];
                    }
                } else {
                    // for deletions, return the list of removed keys and values.
                    yield [REMOVE, dottedNode, deletion.map(key => [key, deepcopy(first[key])])];
                }
            }
        } else {
            // Compare string and numerical types and yield `change` flag.
            if (areDifferent(first, second, tolerance, absoluteTolerance)) {
                yield [CHANGE, dottedNode, [deepcopy(first), deepcopy(second)]];
            }
        }
    }

    return diffRecursive(first, second, node);
}
