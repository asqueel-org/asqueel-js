import binary from '@asqueel/asqueel-compiler/wasm';

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', {fatal: true});
let shared;

function instantiate() {
    // All model data stays in this worker. WASI gets a clock and entropy but
    // no filesystem, network, arguments, or access to the user's environment.
    const bytes = Uint8Array.from(atob(binary), ch => ch.charCodeAt(0));
    const module = new WebAssembly.Module(bytes);
    let wasm;
    const view = () => new DataView(wasm.memory.buffer);
    const empty = (count, size) => {
        view().setUint32(count, 0, true);
        view().setUint32(size, 0, true);
        return 0;
    };
    const wasi = {
        environ_sizes_get: empty, args_sizes_get: empty,
        environ_get: () => 0, args_get: () => 0,
        clock_time_get(id, precision, out) {
            const ms = id === 0 ? Date.now() : performance.now();
            view().setBigUint64(out, BigInt(Math.floor(ms * 1000)) * 1000n, true);
            return 0;
        },
        random_get(ptr, size) {
            for (let i = 0; i < size; i += 65536)
                crypto.getRandomValues(new Uint8Array(wasm.memory.buffer, ptr + i, Math.min(65536, size - i)));
            return 0;
        },
        fd_write: () => 8, fd_close: () => 8, fd_seek: () => 8, fd_fdstat_get: () => 8,
        proc_exit(code) { throw new Error('Rust compiler exited with code ' + code); }
    };
    wasm = new WebAssembly.Instance(module, {wasi_snapshot_preview1: wasi}).exports;
    wasm._initialize?.();
    return wasm;
}

function input(wasm, text, action) {
    if (text.includes('\0')) throw new TypeError('NUL in compiler input');
    const data = encoder.encode(text);
    const size = data.length + 1;
    const ptr = wasm.asql_alloc(size);
    try {
        new Uint8Array(wasm.memory.buffer, ptr, size).set(data);
        return action(ptr);
    } finally { wasm.asql_dealloc(ptr, size); }
}

const handles = new FinalizationRegistry(({wasm, handle}) => wasm.asql_v1_close(handle));

export const supportsOptimization = false;

export function openCompiler(source) {
    const wasm = shared ??= instantiate();
    const handle = input(wasm, source, ptr => wasm.asql_v1_open(ptr));
    const compile = request => {
        const response = input(wasm, request, ptr => wasm.asql_v1_compile(handle, ptr));
        try {
            const bytes = new Uint8Array(wasm.memory.buffer, response);
            const end = bytes.indexOf(0);
            if (end < 0) throw new Error('Malformed Rust compiler response');
            return decoder.decode(bytes.subarray(0, end));
        } finally { wasm.asql_v1_free(response); }
    };
    handles.register(compile, {wasm, handle});
    return compile;
}
