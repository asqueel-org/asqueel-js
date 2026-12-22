import {UnsupportedFeatureError} from './query-errors.js';

export function openCompiler() {
    throw new UnsupportedFeatureError('Asqueel queries require the Rust WebAssembly compiler in the browser');
}
