/**
 * A compiled schema's set digest: what a stored data-schema verdict is keyed by beside its row set.
 * It covers the compile options, every file the loader read (its location relative to the root
 * schema's real folder and the digest of what was read) and every `$ref` edge between them (the
 * referrer, the ref text and the file it resolved to), so an edit to any file of the closure, or a
 * `$ref` reaching another file, moves it, and relocating the whole schema folder does not.
 *
 * One temp tree per test, each a handful of small files; the loader is synchronous.
 */
import { cpSync, rmSync, writeFileSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { compileSchema, loadSchema, type SchemaCompileOptions } from '../src/schema-loader.js';

import { setupTempDirTestSuite, writeSchemaFiles } from './test-helpers.js';

const PERMISSIVE: SchemaCompileOptions = { mode: 'permissive', strictSchema: false };

/** A root that `$ref`s two siblings and a file of an installed package. */
const CLOSURE = {
  'schemas/root.json': {
    type: 'object',
    properties: { a: { $ref: './a.json' }, b: { $ref: './b.json' }, c: { $ref: '../node_modules/pkg/c.json' } },
  },
  'schemas/a.json': { type: 'string' },
  'schemas/b.json': { type: 'number' },
  'node_modules/pkg/package.json': { name: 'pkg', exports: { './*': './*' } },
  'node_modules/pkg/c.json': { type: 'boolean' },
} as const;

/** Two roots that `$ref` each other: either one's closure is both files and both edges. */
const MUTUAL = {
  'schemas/order.json': { type: 'object', required: ['orderId'], properties: { customer: { $ref: './customer.json' } }, definitions: { id: { type: 'string' } } },
  'schemas/customer.json': { type: 'object', required: ['customerName'], properties: { lastOrder: { $ref: './order.json#/definitions/id' } } },
} as const;

describe('CompiledSchema.schemaSetDigest', () => {
  const suite = setupTempDirTestSuite('schema-set-digest-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);
  const dir = (): string => suite.tempDir;

  /** The set digest of `specifier` loaded from the suite's directory. */
  const digestOf = (specifier = 'schemas/root.json', options = PERMISSIVE, base = dir()): string =>
    loadSchema(specifier, base, options).schemaSetDigest;

  it('is equal across two loads of the same files', () => {
    writeSchemaFiles(dir(), CLOSURE);
    expect(digestOf()).toBe(digestOf());
  });

  it.each([
    ['the root', 'schemas/root.json', { type: 'object', properties: { a: { $ref: './a.json' }, b: { $ref: './b.json' }, c: { $ref: '../node_modules/pkg/c.json' } }, required: ['a'] }],
    ['a $ref\'d sibling', 'schemas/a.json', { type: 'string', minLength: 1 }],
    ['a file of an installed package', 'node_modules/pkg/c.json', { type: 'integer' }],
  ] as const)('moves on an edit to %s', (_, path, edited) => {
    writeSchemaFiles(dir(), CLOSURE);
    const before = digestOf();
    writeSchemaFiles(dir(), { [path]: edited });
    expect(digestOf()).not.toBe(before);
  });

  it.each([
    ['mode', { mode: 'strict', strictSchema: false }],
    ['strictSchema', { mode: 'permissive', strictSchema: true }],
  ] as const)('moves with %s', (_, options) => {
    writeSchemaFiles(dir(), CLOSURE);
    expect(digestOf('schemas/root.json', options)).not.toBe(digestOf());
  });

  it('moves with the root over the same files and $ref edges', () => {
    // Two schemas that `$ref` each other: loaded from either, the closure holds the same files and edges.
    writeSchemaFiles(dir(), MUTUAL);
    expect(digestOf('schemas/order.json')).not.toBe(digestOf('schemas/customer.json'));
  });

  it('moves when two files swap their contents', () => {
    writeSchemaFiles(dir(), CLOSURE);
    const before = digestOf();
    writeSchemaFiles(dir(), { 'schemas/a.json': CLOSURE['schemas/b.json'], 'schemas/b.json': CLOSURE['schemas/a.json'] });
    expect(digestOf()).not.toBe(before);
  });

  /** A root that `$ref`s `./a.json` and `./b.json`, two files whose schemas differ, and `a` and `b` as `pkg` exports. */
  const SWAPPABLE = {
    'schemas/root.json': { type: 'object', properties: { a: { $ref: './a.json' }, b: { $ref: './b.json' } } },
    'schemas/one.json': { type: 'string' },
    'schemas/two.json': { type: 'integer' },
  } as const;

  it.skipIf(symlinkCapability() === null)('moves when two $ref\'d links swap the files they reach', () => {
    const capability = symlinkCapability();
    if (capability === null) throw new Error('gated by skipIf');
    writeSchemaFiles(dir(), SWAPPABLE);
    const link = (name: string, target: string): void => {
      rmSync(safePath.join(dir(), 'schemas', name), { force: true });
      createSymlink(capability, target, safePath.join(dir(), 'schemas', name), 'file');
    };
    link('a.json', 'one.json');
    link('b.json', 'two.json');
    const before = digestOf();
    link('a.json', 'two.json');
    link('b.json', 'one.json');
    // The same files, the same bytes, read under the same real locations: only the edges moved.
    expect(digestOf()).not.toBe(before);
  });

  it('moves when a package\'s exports remap the files two $refs reach', () => {
    // Two trees, never one rewritten: Node caches a package.json per process, as one `vat` run does.
    const treeExporting = (name: string, a: string, b: string): string => {
      const tree = safePath.join(dir(), name);
      writeSchemaFiles(tree, {
        'schemas/root.json': { type: 'object', properties: { a: { $ref: 'pkg/a' }, b: { $ref: 'pkg/b' } } },
        'node_modules/pkg/one.json': SWAPPABLE['schemas/one.json'],
        'node_modules/pkg/two.json': SWAPPABLE['schemas/two.json'],
        'node_modules/pkg/package.json': { name: 'pkg', exports: { './a': a, './b': b } },
      });
      return tree;
    };
    const before = digestOf('schemas/root.json', PERMISSIVE, treeExporting('before', './one.json', './two.json'));
    // Control: the same exports in a tree of its own digest alike, so only the remap can move it.
    expect(digestOf('schemas/root.json', PERMISSIVE, treeExporting('same', './one.json', './two.json'))).toBe(before);
    expect(digestOf('schemas/root.json', PERMISSIVE, treeExporting('after', './two.json', './one.json'))).not.toBe(before);
  });

  it.skipIf(symlinkCapability() === null)('moves when two files of the same bytes swap the package their one $ref reaches', () => {
    const capability = symlinkCapability();
    if (capability === null) throw new Error('gated by skipIf');
    // `x/s.json` and `y/s.json` hold the same bytes, `$ref: pkg/a`, each resolved through its own
    // `node_modules/pkg`, a link to one of two packages. Swapping the links keeps every file, its
    // bytes and its real location, and the edges' (ref text, resolved location) pairs: only which
    // referrer reaches which package moves. Two trees, never one relinked: Node caches resolutions per process.
    const pkg = (type: string) => ({ 'package.json': { name: 'pkg', exports: { './a': './a.json' } }, 'a.json': { type } });
    const treeLinking = (name: string, x: string, y: string): string => {
      const tree = safePath.join(dir(), name);
      const files: Record<string, object> = {
        'schemas/root.json': { type: 'object', properties: { x: { $ref: './x/s.json' }, y: { $ref: './y/s.json' } } },
        'schemas/x/s.json': { $ref: 'pkg/a' },
        'schemas/y/s.json': { $ref: 'pkg/a' },
      };
      for (const [each, type] of [['one', 'string'], ['two', 'integer']] as const) {
        for (const [file, content] of Object.entries(pkg(type))) files[`packages/${each}/${file}`] = content;
      }
      writeSchemaFiles(tree, files);
      for (const [referrer, target] of [['x', x], ['y', y]] as const) {
        mkdirSyncReal(safePath.join(tree, 'schemas', referrer, 'node_modules'), { recursive: true });
        createSymlink(capability, safePath.join(tree, 'packages', target), safePath.join(tree, 'schemas', referrer, 'node_modules', 'pkg'), 'dir');
      }
      return tree;
    };
    const before = digestOf('schemas/root.json', PERMISSIVE, treeLinking('before', 'one', 'two'));
    // Control: the same links in a tree of their own digest alike, so only the swap can move it.
    expect(digestOf('schemas/root.json', PERMISSIVE, treeLinking('same', 'one', 'two'))).toBe(before);
    expect(digestOf('schemas/root.json', PERMISSIVE, treeLinking('after', 'two', 'one'))).not.toBe(before);
  });

  it('does not move when the whole tree is relocated', () => {
    const one = safePath.join(dir(), 'one');
    writeSchemaFiles(one, CLOSURE);
    const two = safePath.join(dir(), 'two', 'deeper');
    cpSync(one, two, { recursive: true });
    expect(digestOf('schemas/root.json', PERMISSIVE, two)).toBe(digestOf('schemas/root.json', PERMISSIVE, one));
  });

  it('does not move between a relative and a bare-specifier spelling of the same root', () => {
    writeSchemaFiles(dir(), { ...CLOSURE, 'node_modules/pkg/root.json': { type: 'object', properties: { c: { $ref: './c.json' } } } });
    expect(digestOf('pkg/root.json')).toBe(digestOf('./node_modules/pkg/root.json'));
  });

  it('counts one read per file of the closure', () => {
    writeSchemaFiles(dir(), CLOSURE);
    __resetWorkCountersForTest();
    loadSchema('schemas/root.json', dir(), PERMISSIVE);
    expect(readWorkCounters()['schema.files.read']).toBe(4);
  });

  it('digests a schema held in memory by its content and options', () => {
    const digest = compileSchema({ type: 'string' }, PERMISSIVE).schemaSetDigest;
    expect(compileSchema({ type: 'string' }, PERMISSIVE).schemaSetDigest).toBe(digest);
    expect(compileSchema({ type: 'number' }, PERMISSIVE).schemaSetDigest).not.toBe(digest);
    expect(compileSchema({ type: 'string' }, { mode: 'strict', strictSchema: false }).schemaSetDigest).not.toBe(digest);
  });

  it('records each loaded file\'s digest of what was read', () => {
    writeSchemaFiles(dir(), CLOSURE);
    const before = loadSchema('schemas/root.json', dir(), PERMISSIVE).closure.referenced.map(({ bytesDigest }) => bytesDigest);
    writeFileSync(safePath.join(dir(), 'schemas/a.json'), JSON.stringify({ type: 'string', maxLength: 3 }));
    const after = loadSchema('schemas/root.json', dir(), PERMISSIVE).closure.referenced.map(({ bytesDigest }) => bytesDigest);
    expect(after[0]).not.toBe(before[0]);
    expect(after.slice(1)).toEqual(before.slice(1));
  });
});
