# Rust compiler candidates

Run the compiler packaging workflow on hosted runners. The compiler source
is maintained in asqueel-rs. The Python native snapshot identifies the
same source by SHA-256. Compile once per target, put raw.node and its
matching shared library under native/npm/prebuilds/<platform>-<arch>/,
embed the matching wasm32-wasip1 build using node native/embed-wasm.mjs PATH,
then use node native/pack.mjs with an empty output directory.
The pack step checks the ABI peer version and the tarball contents.
Keep both tarballs and SHA256SUMS together. Promote only the exact
archives installed by the consumer tests after approval.

The required compiler peer is separate from the migration engine. Local compiler
developers may point ASQUEEL_RAW_ADDON at an absolute raw.node path.
The installed-package tests remove this override, test missing-peer
behavior and run the same application against the packaged library.
The platforms in this candidate are Linux x64 glibc and macOS arm64.
The browser uses the regular JavaScript entry.

## Hosted verification

Dispatch **Native compiler candidates** from the JS commit under review.
Provide the Python and Rust commit IDs containing the reviewed snapshot,
bindings and parity corpus. The JS version input only changes the staging
copy. The workflow never publishes a package. Its npm-candidates artifact
expires after seven days. The native driver archives expire after one day.

Use the real PostgreSQL service on the Linux runner and in-memory SQLite
on both platforms. A successful parity run compares results against SQL,
column metadata against Python, and statements and bound arguments
against the native plan after applying each driver's placeholder syntax.
PostgreSQL int8 values from pg stay strings in the application. The parity
harness checks their exact decimal representation before comparing values.

For PostgreSQL development, run `sh native/build.sh /path/to/matching/release` with the shared
library from the same Asqueel Rust revision. Set `ASQUEEL_RAW_ADDON="$PWD/native/build/raw.node"`
in the environment of the test process. The optional second argument of the native compile
function selects the optimized Rust entry point. Record plans omit this flag.

## Testing automatic plan reuse

Point ASQUEEL_RAW_ADDON at the absolute path of the candidate raw.node.
Keep its matching shared library in the same directory. Reuse the database
handle and create fresh queries with the same predicate and different
scalar sqlparams. The Rust compiler reuses eligible plans and binds the
current values. Every fetch still reads the database. The shared parity
driver checks keys 1, 3 and 2 in sequence on SQLite and PostgreSQL.
