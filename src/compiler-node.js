import {createRequire} from 'node:module';
import {isAbsolute} from 'node:path';

const require = createRequire(import.meta.url);

export const supportsOptimization = true;

export function openCompiler(source, optimize) {
    let entry = process.env.ASQUEEL_RAW_ADDON;
    if (entry && (!isAbsolute(entry) || !entry.endsWith('.node'))) throw new TypeError('Expected a native .node addon');
    if (!entry) {
        try {
            entry = require.resolve('@asqueel/asqueel-compiler');
        } catch (cause) {
            throw new Error('Missing required Rust compiler @asqueel/asqueel-compiler', {cause});
        }
    }
    const create = require(entry);
    if (typeof create !== 'function') throw new TypeError('Invalid native Asqueel compiler');
    if (optimize && create.supportsOptimization !== true)
        throw new Error('PostgreSQL requires an optimizer-enabled @asqueel/asqueel-compiler');
    return create(source);
}
