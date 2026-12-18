/**
 * A bare specifier Node resolves onto a network share is refused unread.
 *
 * `require.resolve` follows a `node_modules` junction to wherever it points, so
 * a junction to `\\host\share\p` resolves a schema specifier to a path on the
 * share itself. No test host has a share, so the resolver is made to answer
 * with one, and the refusal is pinned by the path's form: nothing is read, and
 * the guarded realpath is never asked about it.
 *
 * Its own file because the mock is module-wide.
 */
import type * as VatUtils from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { isSchemaLoadError, loadSchema } from '../src/schema-loader.js';

import { setupTempDirTestSuite, titleRefSchema, writeSchemaFiles } from './test-helpers.js';

const seam = vi.hoisted(() => ({ answer: undefined as string | undefined, realpathAsked: [] as string[] }));

vi.mock('@vibe-agent-toolkit/utils', async (importOriginal) => {
  const actual = await importOriginal<typeof VatUtils>();
  const resolveAssetReference: typeof actual.resolveAssetReference = (specifier, baseDir) =>
    seam.answer !== undefined && specifier.startsWith('@share/') ? seam.answer : actual.resolveAssetReference(specifier, baseDir);
  const realpathNativeSync: typeof actual.realpathNativeSync = (path, within) => {
    seam.realpathAsked.push(path);
    return actual.realpathNativeSync(path, within);
  };
  return { ...actual, resolveAssetReference, realpathNativeSync };
});

const SHARE_ANSWERS = [
  ['a forward-slash UNC path', '//evil-host/share/p/s.json'],
  ['a backslash UNC path', String.raw`\\evil-host\share\p\s.json`],
  ['a Win32 namespaced UNC path', String.raw`\\?\UNC\evil-host\share\p\s.json`],
] as const;

/** Load `specifier` from `dir`, the resolver answering `answer` for `@share/...`, and return the refusal. */
function refusal(dir: string, answer: string, specifier: string): unknown {
  seam.answer = answer;
  try {
    loadSchema(specifier, dir, { mode: 'strict', strictSchema: false });
  } catch (error) {
    return error;
  }
  return undefined;
}

describe('loadSchema: a bare specifier that resolves onto a share', () => {
  const suite = setupTempDirTestSuite('schema-loader-share-');
  beforeEach(async () => {
    await suite.beforeEach();
    seam.realpathAsked = [];
  });
  afterEach(async () => {
    seam.answer = undefined;
    await suite.afterEach();
  });

  it.each(SHARE_ANSWERS)('refuses a $ref resolved to %s, never asking the filesystem about it', (_label, answer) => {
    writeSchemaFiles(suite.tempDir, { 'root.schema.json': titleRefSchema('@share/p/s.json') });

    const error = refusal(suite.tempDir, answer, 'root.schema.json');

    expect(isSchemaLoadError(error) && error.reason).toBe('unreadable');
    expect(String(error)).toContain('resolves to a network or device path');
    expect(seam.realpathAsked).not.toContain(answer);
  });

  it.each(SHARE_ANSWERS)('refuses a root specifier resolved to %s', (_label, answer) => {
    const error = refusal(suite.tempDir, answer, '@share/p/s.json');

    expect(isSchemaLoadError(error) && error.reason).toBe('unreadable');
    expect(seam.realpathAsked).not.toContain(answer);
  });
});
