/**
 * `resources.typescript.configs`: the schema's path-only rule, and {@link declaredTsconfigsOf}, which
 * places each entry under the deepest analysis root that holds it (or outside every root). The roots
 * here are never created: a path that does not exist resolves through its deepest existing ancestor,
 * so placement is decided without writing anything. Real links and case-only spellings are in
 * `integration/tsconfig-declared.integration.test.ts`.
 */

import { readFileSync } from 'node:fs';

import { CONFIG_LOAD_CODE } from '@vibe-agent-toolkit/schema';
import { isVatError, safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir, resolveFromImportMeta, NON_BARE_SPECIFIER_RE, NON_ABSOLUTE_ANY_PLATFORM_RE } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { createAjvWithUriFormats } from '../src/ajv-factory.js';
import { parseConfigAllowingUnknownKeys } from '../src/config-issues.js';
import { declaredTsconfigsOf } from '../src/projection/tsconfig-declared.js';
import { ProjectConfigSchema } from '../src/schemas/project-config.js';

/** A root that does not exist, under the real temp directory, so it resolves to itself on every platform. */
const BASE = safePath.join(normalizedTmpdir(), 'vat-declared-tsconfig-never-created');
const OUTER = { id: 'root-outer', path: BASE };
const INNER = { id: 'root-inner', path: safePath.join(BASE, 'nested') };

/** Entries the schema accepts: relative, forward slashes, a slash-free file name. */
const ACCEPTED = ['./tsconfig.build.json', '../x/tsconfig.json', 'tsconfig.build.json', '.', './packages/lib'];

/**
 * Entries refused under the one message: a package name, any filesystem-absolute form (POSIX, a
 * Windows drive, drive-relative or rooted, UNC either slash), and a backslash anywhere (a separator
 * on Windows only, so the entry would name another file on POSIX).
 */
const REFUSED = [
  'pkg/tsconfig.json',
  '@s/p/tsconfig.json',
  safePath.join(BASE, 'tsconfig.json'),
  '/abs/tsconfig.json',
  'C:/abs/tsconfig.json',
  String.raw`C:\abs\tsconfig.json`,
  'c:tsconfig.json',
  String.raw`\abs\tsconfig.json`,
  String.raw`\\host\share\tsconfig.json`,
  '//host/share/tsconfig.json',
  String.raw`..\x\tsconfig.json`,
  String.raw`a\tsconfig.json`,
  String.raw`.\tsconfig.json`,
];

/** The slice of the published JSON Schema the rule lives in. */
interface PublishedConfig {
  readonly definitions: {
    readonly 'project-config': {
      readonly properties: { readonly resources: { readonly properties: { readonly typescript: { readonly properties: { readonly configs: { readonly items: { readonly allOf: ReadonlyArray<{ readonly pattern: string }> } } } } } } };
    };
  };
}

/** @returns The config parsed as `vat` loads it, or the thrown error */
function loaded(configs: readonly string[]): unknown {
  try {
    return parseConfigAllowingUnknownKeys(ProjectConfigSchema, { resources: { typescript: { configs } } }, () => undefined);
  } catch (error) {
    return error;
  }
}

describe('resources.typescript.configs in the schema', () => {
  it.each(ACCEPTED)('accepts %s', (entry) => {
    const parsed = ProjectConfigSchema.parse({ resources: { typescript: { configs: [entry] } } });
    expect(parsed.resources?.typescript?.configs).toEqual([entry]);
  });

  it.each(REFUSED)('refuses %s at load (CONFIG_LOAD, published CONFIG_INVALID), naming why', (entry) => {
    const error = loaded([entry]);
    expect(isVatError(error, CONFIG_LOAD_CODE)).toBe(true);
    expect((error as Error).message).toContain('never absolute, a package name or written with a backslash');
  });

  it('publishes the rule in the JSON Schema: the two utils predicates among its patterns, and the published schema decides as loadConfig does', () => {
    const published = JSON.parse(readFileSync(resolveFromImportMeta(import.meta.url, '..', 'schemas', 'project-config.json'), 'utf-8')) as PublishedConfig;
    const item = published.definitions['project-config'].properties.resources.properties.typescript.properties.configs.items;
    expect(item.allOf.map((part) => part.pattern)).toEqual(expect.arrayContaining([NON_ABSOLUTE_ANY_PLATFORM_RE.source, NON_BARE_SPECIFIER_RE.source]));
    const validate = createAjvWithUriFormats(published).compile(published);
    const publishedAccepts = (entry: string): boolean => validate({ resources: { typescript: { configs: [entry] } } });
    expect([ACCEPTED.filter((entry) => !publishedAccepts(entry)), REFUSED.filter((entry) => publishedAccepts(entry))]).toEqual([[], []]);
  });
});

describe('declaredTsconfigsOf', () => {
  it('places each entry under its root as written, normalized lexically and root-relative, in config order', () => {
    const declared = declaredTsconfigsOf(['./b/tsconfig.json', 'c.json', './packages/lib', '.', './a/../d.json'], BASE, [OUTER]);
    expect(declared).toEqual([
      { entry: './b/tsconfig.json', root: OUTER.id, project: 'b/tsconfig.json' },
      { entry: 'c.json', root: OUTER.id, project: 'c.json' },
      // A directory, and the root itself, stay projects: the step names the config as `tsc -p` does.
      { entry: './packages/lib', root: OUTER.id, project: 'packages/lib' },
      { entry: '.', root: OUTER.id, project: '.' },
      { entry: './a/../d.json', root: OUTER.id, project: 'd.json' },
    ]);
  });

  it('marks an entry under no root outside, carrying the root the config file is in', () => {
    expect(declaredTsconfigsOf(['../x/tsconfig.json'], BASE, [OUTER])).toEqual([{ entry: '../x/tsconfig.json', root: OUTER.id, outside: true }]);
  });

  it('takes the deepest root that holds an entry, and the deepest root holding the config file for an outside one', () => {
    const roots = [OUTER, INNER];
    expect(declaredTsconfigsOf(['./nested/p/tsconfig.json', './q/tsconfig.json', './nested'], BASE, roots)).toEqual([
      { entry: './nested/p/tsconfig.json', root: INNER.id, project: 'p/tsconfig.json' },
      { entry: './q/tsconfig.json', root: OUTER.id, project: 'q/tsconfig.json' },
      { entry: './nested', root: INNER.id, project: '.' },
    ]);
    expect(declaredTsconfigsOf(['../../elsewhere.json'], INNER.path, roots)).toEqual([{ entry: '../../elsewhere.json', root: INNER.id, outside: true }]);
  });

  it('resolves from the config file\'s directory, and charges an outside entry to the first root when no root holds that directory', () => {
    const configDir = safePath.join(normalizedTmpdir(), 'vat-declared-tsconfig-config-elsewhere');
    expect(declaredTsconfigsOf([`../${'vat-declared-tsconfig-never-created'}/a.json`, './b.json'], configDir, [OUTER, INNER])).toEqual([
      { entry: '../vat-declared-tsconfig-never-created/a.json', root: OUTER.id, project: 'a.json' },
      { entry: './b.json', root: OUTER.id, outside: true },
    ]);
  });

  it('declares nothing for no entries', () => {
    expect(declaredTsconfigsOf([], BASE, [OUTER])).toEqual([]);
  });
});
