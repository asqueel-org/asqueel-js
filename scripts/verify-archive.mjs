import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {basename} from 'node:path';
import pkg from '../package.json' with {type: 'json'};

// npm 12 keys the report by package name. Earlier npm versions returned an array.
export function readPackReport(path) {
  const report = JSON.parse(readFileSync(path, 'utf8'));
  const entries = Array.isArray(report) ? report : Object.values(report);
  assert.equal(entries.length, 1, 'Expected one npm package');
  const [packed] = entries;
  assert.equal(packed.name, pkg.name);
  assert.equal(packed.version, pkg.version);
  return packed;
}

export function verifyArchive(path, packed) {
  assert.equal(basename(path), packed.filename);
  assert.equal(packed.integrity, 'sha512-' + createHash('sha512').update(readFileSync(path)).digest('base64'));
}
