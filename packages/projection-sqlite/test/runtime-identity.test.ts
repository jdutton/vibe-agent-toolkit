/**
 * The runtime part of a row set's identity: every part of the runtime moves it, and nothing else does.
 */

import { DatabaseSync } from 'node:sqlite';

import { describe, expect, it } from 'vitest';

import { runtimeDigestOf, runtimeParts, type RuntimeParts, thisRuntimeDigest } from '../src/runtime-identity.js';

/** One runtime, each part unlike every other. */
const RUNTIME: RuntimeParts = { node: '24.1.0', v8: '13.6', unicode: '16.0', icu: '77.1', platform: 'linux', arch: 'x64', sqlite: '3.50.0' };

describe('the runtime identity', () => {
  it.each(Object.keys(RUNTIME) as (keyof RuntimeParts)[])('moves with %s alone', (part) => {
    expect(runtimeDigestOf({ ...RUNTIME })).toBe(runtimeDigestOf(RUNTIME));
    expect(runtimeDigestOf({ ...RUNTIME, [part]: 'another' })).not.toBe(runtimeDigestOf(RUNTIME));
  });

  it('tells one value in two parts apart', () => {
    expect(runtimeDigestOf({ ...RUNTIME, node: RUNTIME.v8, v8: RUNTIME.node })).not.toBe(runtimeDigestOf(RUNTIME));
  });

  it('is read from the process and from SQLite itself', () => {
    const database = new DatabaseSync(':memory:');
    try {
      const { v8, unicode, icu, node } = process.versions;
      expect(runtimeParts(database)).toStrictEqual({
        node, v8, unicode, icu, platform: process.platform, arch: process.arch,
        sqlite: database.prepare('SELECT sqlite_version() AS v').get()?.['v'],
      });
      expect(thisRuntimeDigest()).toBe(runtimeDigestOf(runtimeParts(database)));
    } finally {
      database.close();
    }
  });
});
