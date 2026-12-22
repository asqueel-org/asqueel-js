// Bundle the pinned compiler for offline workers without a separate fetch.
import {readFileSync, writeFileSync} from 'node:fs';
const wasm = readFileSync(process.argv[2]);
const module = new WebAssembly.Module(wasm);
const names = new Set(WebAssembly.Module.exports(module).map(item => item.name));
for (const name of ['asql_alloc', 'asql_dealloc', 'asql_v1_open', 'asql_v1_close', 'asql_v1_compile', 'asql_v1_free', 'memory'])
    if (!names.has(name)) throw new Error('Missing compiler export ' + name);
writeFileSync(new URL('./npm/wasm.mjs', import.meta.url), 'export default "' + wasm.toString('base64') + '";\n');
