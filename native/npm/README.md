# Asqueel Rust compiler

Required by Asqueel JS for query compilation. Node and Bun use the Node-API
adapter for Linux x64 (glibc) or macOS arm64. Browser bundles use the
embedded WebAssembly module built from the same source revision.

Install the compiler version declared by Asqueel JS. Create a query session with
`model.queries(adapter)`. A missing or incompatible compiler raises an error.
