/**
 * `readPackageJsonOrAbsent` — the one reading of an adopter manifest the
 * optional-field lanes share.
 *
 * Three throws used to land in one `catch { return <absent> }` in every lane:
 * no such file, a file that is not JSON, and a file the OS refused. Only the
 * first means "absent". These tests pin that the other two are told apart.
 */

import { writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { refuseSyncFs, setupAsyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { refusalCodeOf } from '../../src/utils/command-refusal.js';
import { readPackageJsonOrAbsent } from '../../src/utils/package-json.js';
import { TEXT_ENCODINGS } from '../helpers/encoded-json.js';
import { thrownBy } from '../helpers/refusal-doubles.js';

describe('readPackageJsonOrAbsent', () => {
  const suite = setupAsyncTempDirSuite('package-json');
  let manifest: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(async () => {
    await suite.beforeEach();
    manifest = safePath.join(suite.getTempDir(), 'package.json');
  });

  it('returns the parsed object for a manifest that is there', () => {
    writeFileSync(manifest, '{"name":"x","version":"1.2.3"}\n');

    expect(readPackageJsonOrAbsent(manifest)).toEqual({ name: 'x', version: '1.2.3' });
  });

  it.each(TEXT_ENCODINGS)('reads a manifest written in %s', (_name, encode) => {
    writeFileSync(manifest, encode('{"name":"d\u00e9j\u00e0"}'));

    expect(readPackageJsonOrAbsent(manifest)).toEqual({ name: 'd\u00e9j\u00e0' });
  });

  it('refuses a directory in its place', () => {
    mkdirSyncReal(manifest);

    expect(refusalCodeOf(thrownBy(() => readPackageJsonOrAbsent(manifest)))).toBe('INPUT_UNREADABLE');
  });

  it('returns undefined when there is no manifest — the one absence the sentinel means', () => {
    expect(readPackageJsonOrAbsent(manifest)).toBeUndefined();
  });

  it('returns undefined when a path component is a file rather than a directory', () => {
    writeFileSync(safePath.join(suite.getTempDir(), 'notadir'), '');

    expect(readPackageJsonOrAbsent(safePath.join(suite.getTempDir(), 'notadir', 'package.json'))).toBeUndefined();
  });

  it('refuses, by file name, a manifest that is not JSON instead of reading it as absent', () => {
    writeFileSync(manifest, '{ "name": "x", ');

    expect(() => readPackageJsonOrAbsent(manifest)).toThrow(/package\.json is not valid JSON/);
    expect(refusalCodeOf(thrownBy(() => readPackageJsonOrAbsent(manifest)))).toBe('INPUT_UNREADABLE');
  });

  it('refuses a manifest whose JSON is not an object', () => {
    writeFileSync(manifest, '"just a string"');

    expect(() => readPackageJsonOrAbsent(manifest)).toThrow(/not a JSON object/);
    expect(refusalCodeOf(thrownBy(() => readPackageJsonOrAbsent(manifest)))).toBe('INPUT_UNREADABLE');
  });

  it('refuses a manifest the OS will not read as INPUT_UNREADABLE rather than as an absence', () => {
    writeFileSync(manifest, '{}');
    const restore = refuseSyncFs('openSync', manifest, 'EACCES');
    let error: unknown;
    try {
      error = thrownBy(() => readPackageJsonOrAbsent(manifest));
    } finally {
      restore();
    }
    expect(refusalCodeOf(error)).toBe('INPUT_UNREADABLE');
    expect(error).toMatchObject({ cause: expect.objectContaining({ code: 'EACCES' }) });
  });
});
