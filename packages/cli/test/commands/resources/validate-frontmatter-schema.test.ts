/**
 * `vat resources validate --frontmatter-schema`: which refusal each way the
 * named schema can fail to load owes, on real load failures of small schema
 * files, and that the flag's schema is compiled in the run's validation mode.
 */
import { chmodSync, writeFileSync } from 'node:fs';

import { isFsFaultError, safePath } from '@vibe-agent-toolkit/utils';
import { setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { __internal } from '../../../src/commands/resources/validate.js';
import { CommandRefusalError, refusalCodeOf } from '../../../src/utils/command-refusal.js';

const { loadFlagSchema } = __internal;
const ROOT = 'schema.json';

/** Files that make `ROOT` (or a `$ref` from it) fail each way a schema can. */
const FIXTURES: Readonly<Record<string, string>> = {
  'schema.txt': '{}',
  'bad.json': '{ not json',
  'title.txt': '{}',
};

/** What loading the flag `specifier` from `dir` throws. */
function refusalOf(dir: string, specifier: string): unknown {
  try {
    loadFlagSchema({ frontmatterSchema: specifier }, dir);
  } catch (error) {
    return error;
  }
  throw new Error('expected the flag schema to be refused');
}

/** `dir` holding every fixture, `ROOT` refing `ref` when given. */
function writeProject(dir: string, ref?: string): string {
  for (const [name, content] of Object.entries(FIXTURES)) writeFileSync(safePath.join(dir, name), content);
  if (ref !== undefined) writeFileSync(safePath.join(dir, ROOT), JSON.stringify({ type: 'object', properties: { t: { $ref: ref } } }));
  return dir;
}

describe('loadFlagSchema refusals', () => {
  const suite = setupSyncTempDirSuite('vat-validate-flag-refusal');
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);
  const project = (ref?: string): string => writeProject(suite.getTempDir(), ref);

  it.each([
    ['names no file', 'absent.json', 'USAGE_INVALID'],
    ['is neither JSON nor YAML', 'schema.txt', 'USAGE_INVALID'],
    ['does not parse', 'bad.json', 'INPUT_UNREADABLE'],
    ['names a network path', '//evil-host/share/s.json', 'INPUT_UNREADABLE'],
  ])('refuses a root that %s as %s', (_label, specifier, code) => {
    expect(refusalCodeOf(refusalOf(project(), specifier))).toBe(code);
  });

  it.each([
    ['names no file', './absent.json'],
    ['is neither JSON nor YAML', './title.txt'],
    ['does not parse', './bad.json'],
    ['names a network path', '//evil-host/share/s.json'],
  ])('refuses a $ref in the closure that %s as INPUT_UNREADABLE: the flag named a schema, and it is not usable', (_label, ref) => {
    expect(refusalCodeOf(refusalOf(project(ref), ROOT))).toBe('INPUT_UNREADABLE');
  });

  it('classifies a root read the OS refused as the filesystem fault it is', (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip('needs POSIX permissions as a non-root user');
      return;
    }
    const dir = project();
    const root = safePath.join(dir, 'locked.json');
    writeFileSync(root, '{}');
    chmodSync(root, 0o000);
    try {
      const refusal = refusalOf(dir, 'locked.json');

      expect(isFsFaultError(refusal)).toBe(true);
      expect(refusal).not.toBeInstanceOf(CommandRefusalError);
      expect(refusalCodeOf(refusal)).toBe('INPUT_UNREADABLE');
    } finally {
      chmodSync(root, 0o644);
    }
  });

  it('names the flag and keeps the load error as its cause', () => {
    const refusal = refusalOf(project('./bad.json'), ROOT) as Error;

    expect(refusal.message).toMatch(/^--frontmatter-schema \$ref '\.\/bad\.json' in schema\.json: /);
    expect(refusal.message).toBe(`--frontmatter-schema ${(refusal.cause as Error).message}`);
  });
});

describe('loadFlagSchema', () => {
  const suite = setupSyncTempDirSuite('vat-validate-flag-schema');
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it.each(['strict', 'permissive'] as const)('compiles the schema in the run validation mode %s', (validationMode) => {
    const dir = suite.getTempDir();
    writeFileSync(safePath.join(dir, 'schema.json'), JSON.stringify({ type: 'object' }));

    expect(loadFlagSchema({ frontmatterSchema: 'schema.json', validationMode }, dir)?.options.mode).toBe(validationMode);
  });

  it('compiles in strict mode when the run names none', () => {
    const dir = suite.getTempDir();
    writeFileSync(safePath.join(dir, 'schema.json'), JSON.stringify({ type: 'object' }));

    expect(loadFlagSchema({ frontmatterSchema: 'schema.json' }, dir)?.options.mode).toBe('strict');
  });

  it('loads nothing when the flag is not given', () => {
    expect(loadFlagSchema({}, suite.getTempDir())).toBeUndefined();
  });
});
