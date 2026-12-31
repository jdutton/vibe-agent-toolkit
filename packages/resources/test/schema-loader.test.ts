/**
 * The one schema loader: every config-supplied JSON Schema path, and every
 * file its `$ref`s reach, goes through `loadSchema`, which loads exactly what
 * Ajv asks for while compiling.
 *
 * Each test writes a small schema set into a temp dir, loads and compiles it
 * and validates one value, so it proves the closure is usable by Ajv, not only
 * that files were read.
 */
import { chmodSync, existsSync } from 'node:fs';
import nodeOs from 'node:os';
import { pathToFileURL } from 'node:url';
import { inspect } from 'node:util';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { validateCompiledFrontmatter } from '../src/frontmatter-validator.js';
import { compileSchema, isSchemaLoadError, loadSchema, type CompiledSchema, type SchemaCompileOptions, type SchemaLoadError } from '../src/schema-loader.js';

import { setupTempDirTestSuite, STRICT, titleRefSchema, writeFileIn, writeSchemaFiles } from './test-helpers.js';

const ROOT = 'root.schema.json';
const STRING_TITLE = { type: 'string' };
const FIXTURE_PACKAGE_JSON = 'node_modules/@fixture/schemas/package.json';
const SHARED_ID = 'https://schemas.invalid/shared.json';
const REMOTE = 'https://schemas.invalid/title.json';
const DRAFT_2020 = 'https://json-schema.org/draft/2020-12/schema';
const SCHEMA_ERROR = ['FRONTMATTER_SCHEMA_ERROR'];

/** The codes of validating `value` against `compiled`. */
function codesOf(compiled: CompiledSchema, value: Record<string, unknown>): string[] {
  return validateCompiledFrontmatter(value, compiled, '/doc.md').map((issue) => issue.code);
}

/** Load `ROOT` from `dir` and return the codes of validating `value`. */
function validateWith(dir: string, value: Record<string, unknown>, strictSchema = false): string[] {
  return codesOf(loadSchema(ROOT, dir, { mode: 'strict', strictSchema }), value);
}

/** `ROOT` in `dir`, loaded and compiled once, accepts a string `title` and rejects a number. */
function expectStringTitleEnforced(dir: string): CompiledSchema {
  const compiled = loadSchema(ROOT, dir, STRICT);
  expect(codesOf(compiled, { title: 'ok' })).toEqual([]);
  expect(codesOf(compiled, { title: 42 })).toEqual(SCHEMA_ERROR);
  return compiled;
}

/** The files of the closure `compiled` read besides its root, as messages show them. */
function referencedOf(compiled: CompiledSchema): string[] {
  return compiled.closure.referenced.map((file) => file.shown);
}

/** `ROOT` in `dir` reaches one shared file by two spellings: it is read once and enforced on both. */
function expectOneSharedFile(dir: string): void {
  const compiled = loadSchema(ROOT, dir, STRICT);

  expect(compiled.closure.referenced).toHaveLength(1);
  expect(codesOf(compiled, { title: 'a', subtitle: 'b' })).toEqual([]);
  expect(codesOf(compiled, { title: 'a', subtitle: 2 })).toEqual(SCHEMA_ERROR);
}

/** `value` passes `ROOT` in `dir` in permissive mode and fails it in strict mode. */
function expectRelaxedOnlyInPermissive(dir: string, value: Record<string, unknown>): void {
  expect(codesOf(loadSchema(ROOT, dir, { mode: 'permissive', strictSchema: false }), value)).toEqual([]);
  expect(codesOf(loadSchema(ROOT, dir, STRICT), value)).toEqual(SCHEMA_ERROR);
}

/** The `SchemaLoadError` loading `specifier` from `dir` throws. */
function loadError(dir: string, specifier = ROOT, options: SchemaCompileOptions = STRICT): SchemaLoadError {
  try {
    loadSchema(specifier, dir, options);
  } catch (error) {
    if (isSchemaLoadError(error)) return error;
    throw error;
  }
  throw new Error('expected the load to fail');
}

/** The error loading `specifier` from `dir` throws, checked to carry no absolute path or `file:` URL in its message or stack. */
function sanitizedLoadError(dir: string, options: SchemaCompileOptions = STRICT, specifier = ROOT): SchemaLoadError {
  const error = loadError(dir, specifier, options);
  expect(error.message).not.toContain(dir);
  expect(error.message).not.toMatch(/file:\/\//);
  expect(error.stack).not.toContain(dir);
  return error;
}

describe('loadSchema', () => {
  const suite = setupTempDirTestSuite('schema-loader-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('resolves a relative $ref to a sibling file', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./defs/title.json'),
      'defs/title.json': STRING_TITLE,
    });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('resolves a ref in a nested file beside that file, not beside the root', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./defs/a.json'),
      'defs/a.json': { $ref: './b.json' },
      'defs/b.json': STRING_TITLE,
      'b.json': { type: 'number' },
    });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('refuses a ref a nested $id points at another folder, naming both paths and the $id, reading neither file', () => {
    // Both files are unparseable: reading either would refuse it as invalid instead.
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: {
        type: 'object',
        properties: { s: { $ref: '#/$defs/s' } },
        $defs: { s: { $id: 'sub/s.json', type: 'object', properties: { v: { $ref: 'x.json' } } } },
      },
      'x.json': '{ not json: never read',
      'sub/x.json': '{ not json: never read',
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.message).toContain("$ref 'x.json' in root.schema.json: nested $id 'sub/s.json' points it to sub/x.json");
    expect(error.message).toContain('from the folder of the file that wrote it (x.json)');
  });

  it('loads a file a JSON Pointer reaches through an unknown keyword', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { a: { $ref: '#/x-shared/t' } }, 'x-shared': { t: { $ref: 'x.json' } } },
      'x.json': STRING_TITLE,
    });

    expect(validateWith(suite.tempDir, { a: 'ok' })).toEqual([]);
    expect(validateWith(suite.tempDir, { a: 1 })).toEqual(SCHEMA_ERROR);
  });

  it.each([
    ['a $defs entry nothing references', { $defs: { unused: { $ref: './absent.json' } } }],
    ['a keyword nothing points into', { 'x-doc': { see: { $ref: './absent.json' } } }],
  ])('refuses a $ref that names no file in %s: every $ref a file holds is located', (_label, extra) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: { type: 'object', properties: { title: STRING_TITLE }, ...extra } });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.ref).toBe('./absent.json');
  });

  it('resolves a $dynamicRef to its $dynamicAnchor in a referenced file', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { $schema: DRAFT_2020, type: 'object', properties: { tree: { $ref: './tree.json' } } },
      'tree.json': {
        $schema: DRAFT_2020,
        $dynamicAnchor: 'node',
        type: 'object',
        properties: { name: STRING_TITLE, children: { type: 'array', items: { $dynamicRef: '#node' } } },
      },
    });

    expect(validateWith(suite.tempDir, { tree: { children: [{ name: 'leaf' }] } })).toEqual([]);
    expect(validateWith(suite.tempDir, { tree: { children: [{ name: 7 }] } })).toEqual(SCHEMA_ERROR);
  });

  it('resolves a bare specifier through the target package exports map', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('@fixture/schemas/title.json'),
      [FIXTURE_PACKAGE_JSON]: {
        name: '@fixture/schemas',
        exports: { './*.json': './published/*.json' },
      },
      'node_modules/@fixture/schemas/published/title.json': STRING_TITLE,
    });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('resolves a $ref as a path relative to its file before trying it as a bare specifier', () => {
    // `schemas/s.json` is relative in JSON Schema; an installed package named
    // `schemas` must not capture it.
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('schemas/s.json'),
      'schemas/s.json': STRING_TITLE,
      'node_modules/schemas/package.json': { name: 'schemas', exports: { './*': './*' } },
      'node_modules/schemas/s.json': { type: 'number' },
    });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('loads a cycle of $refs between two files', () => {
    const node = (other: string): object => ({
      type: 'object',
      properties: { name: { type: 'string' }, child: { $ref: other } },
    });
    writeSchemaFiles(suite.tempDir, { [ROOT]: node('./branch.json'), 'branch.json': node(`./${ROOT}`) });

    expect(validateWith(suite.tempDir, { child: { child: { name: 'deep' } } })).toEqual([]);
    expect(validateWith(suite.tempDir, { child: { child: { name: 7 } } })).toEqual(SCHEMA_ERROR);
  });

  it('reads a file reached by two routes once, so a shared $id is registered once', () => {
    // The same file by bare specifier and by relative path: two Ajv keys, one file.
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: {
        type: 'object',
        properties: {
          title: { $ref: '@fixture/schemas/shared.json' },
          subtitle: { $ref: './node_modules/@fixture/schemas/shared.json' },
        },
      },
      [FIXTURE_PACKAGE_JSON]: { name: '@fixture/schemas', exports: { './*.json': './*.json' } },
      'node_modules/@fixture/schemas/shared.json': { $id: SHARED_ID, type: 'string' },
    });

    expectOneSharedFile(suite.tempDir);
  });

  it('reads a file reached by two case spellings once, on a case-insensitive filesystem', (context) => {
    writeFileIn(suite.tempDir, 'Probe.txt', '');
    if (!existsSync(safePath.join(suite.tempDir, 'probe.txt'))) {
      context.skip('this filesystem is case-sensitive: the two spellings name two files');
    }
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { title: { $ref: './Shared.json' }, subtitle: { $ref: './shared.json' } } },
      'shared.json': { $id: SHARED_ID, type: 'string' },
    });

    expectOneSharedFile(suite.tempDir);
  });

  it('names the ref and the file holding it, relative to the base directory, when the ref names no file', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./defs.json'),
      'defs.json': titleRefSchema('./absent.json#/$defs/x'),
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.ref).toBe('./absent.json#/$defs/x');
    expect(error.referrer).toBe(safePath.join(suite.tempDir, 'defs.json'));
    expect(error.message).toContain("$ref './absent.json#/$defs/x' in defs.json");
  });

  it('refuses an http $ref no loaded schema declares, saying a file is found only by a path, without fetching', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema(REMOTE), 'title.json': { $id: REMOTE, ...STRING_TITLE } });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.ref).toBe(REMOTE);
    expect(error.referrer).toBe(safePath.join(suite.tempDir, ROOT));
    expect(error.message).toContain(`$ref '${REMOTE}' in root.schema.json`);
    expect(error.message).toContain('only by a path from the folder of the file that wrote it');
    expect(error.message).toContain('VAT never fetches');
  });

  it.each([
    ['the path first', { type: 'object', properties: { first: { $ref: './title.json' }, title: { $ref: REMOTE } } }],
    ['the $id URL first', { type: 'object', properties: { title: { $ref: REMOTE }, later: { $ref: './title.json' } } }],
    ['the path in a $defs entry nothing references', titleRefSchema(REMOTE, { $defs: { local: { $ref: './title.json' } } })],
  ])('resolves an https $ref to the file another $ref reaches by path, whatever the key order: %s', (_label, root) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: root, 'title.json': { $id: REMOTE, ...STRING_TITLE } });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('resolves an absolute $ref to a meta-schema Ajv already holds', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { inner: { $ref: 'http://json-schema.org/draft-07/schema#' } } },
    });

    expect(validateWith(suite.tempDir, { inner: { type: 'string' } })).toEqual([]);
    expect(validateWith(suite.tempDir, { inner: { type: 7 } })).not.toEqual([]);
  });

  it('percent-decodes a ref path to its on-disk name', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./my%20title.json'), 'my title.json': STRING_TITLE });

    expectStringTitleEnforced(suite.tempDir);
  });

  it.each([
    ['an encoded slash', './a%2Fb.json', 'a/b.json'],
    ['an encoded backslash', './a%5Cb.json', 'a/b.json'],
    ['a query', './title.json?v=1', 'title.json'],
  ])('refuses a ref path with %s as naming no file', (_label, ref, planted) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema(ref), [planted]: STRING_TITLE });

    const error = loadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.ref).toBe(ref);
  });

  it.each([
    ['a forward-slash UNC path', '//evil-host/share/s.json'],
    ['a backslash UNC path', String.raw`\\evil-host\share\s.json`],
    ['a Win32 device path', String.raw`\\.\pipe\s.json`],
    ['a Win32 namespaced UNC path', String.raw`\\?\UNC\evil-host\share\s.json`],
  ])('refuses a $ref to %s on every platform, naming ref and referrer', (_label, ref) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema(ref) });

    const error = loadError(suite.tempDir);

    expect(error.reason).toBe('unreadable');
    expect(error.ref).toBe(ref);
    expect(error.referrer).toBe(safePath.join(suite.tempDir, ROOT));
    expect(error.message).toContain('network or device path');
  });

  it('shows a path under the home directory by its last segment, a space in the home included', () => {
    vi.spyOn(nodeOs, 'homedir').mockReturnValue('/planted/ho me');
    writeSchemaFiles(suite.tempDir, { [ROOT]: { type: 'string', pattern: '( /planted/ho me/deep/x.json ' } });
    try {
      const { message } = sanitizedLoadError(suite.tempDir);
      expect(message).toContain('.../x.json');
      expect(message).not.toContain('me/deep');
    } finally {
      vi.restoreAllMocks();
    }
  });

  it('shows a $ref exactly as written, however path-like, while sanitizing the rest', () => {
    const ref = 'file:////evil-host/share/s.json';
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema(ref) });

    const error = loadError(suite.tempDir);

    expect(error.message).toContain(`$ref '${ref}' in ${ROOT}`);
    expect(error.message).not.toContain(suite.tempDir);
  });

  it('refuses a root schema named by a network path', () => {
    const error = loadError(suite.tempDir, '//evil-host/share/s.json');

    expect(error.reason).toBe('unreadable');
    expect(error.referrer).toBeUndefined();
    expect(error.message).toContain('network or device path');
  });

  // A link's text is read under the host's rules: to Windows `//evil-host/share` is a share, refused
  // before the kernel is asked; to POSIX it is the local `/evil-host/share`, which names no file.
  it('refuses a $ref to a link whose target is a network path, without following it', (context) => {
    const capability = symlinkCapability();
    if (capability === null) {
      context.skip('this host cannot create symlinks');
      return;
    }
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./link.json') });
    createSymlink(capability, '//evil-host/share/s.json', safePath.join(suite.tempDir, 'link.json'), 'file');

    const error = sanitizedLoadError(suite.tempDir);

    if (process.platform === 'win32') {
      expect(error.reason).toBe('unreadable');
      expect(error.message).toContain('network or device path');
    } else {
      expect(error.reason).toBe('unresolved');
      expect(error.message).toContain('names no file: link.json');
    }
  });

  it('loads a root and a $ref each reached through an absolute local link', (context) => {
    const capability = symlinkCapability();
    if (capability === null) {
      context.skip('this host cannot create symlinks');
      return;
    }
    writeSchemaFiles(suite.tempDir, { 'real/root.json': titleRefSchema('./title-link.json'), 'real/title.json': STRING_TITLE });
    createSymlink(capability, safePath.join(suite.tempDir, 'real/root.json'), safePath.join(suite.tempDir, ROOT), 'file');
    createSymlink(capability, safePath.join(suite.tempDir, 'real/title.json'), safePath.join(suite.tempDir, 'real/title-link.json'), 'file');

    expectStringTitleEnforced(suite.tempDir);
  });

  it.each([
    ['a lone %', './100%.json', '100%.json'],
    ['an escape that decodes to no text', './%E0.json', '%E0.json'],
  ])('refuses a $ref path holding %s as invalid, naming the $ref, never a raw error', (_label, ref, planted) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema(ref), [planted]: STRING_TITLE });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain(`$ref '${ref}' in ${ROOT}`);
  });

  it.each([
    ['the root', 'root.schema.txt', 'root.schema.txt'],
    ['a $ref', ROOT, './title.txt'],
  ])('refuses %s whose extension is neither JSON nor YAML', (_label, specifier, txt) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./title.txt'), 'root.schema.txt': STRING_TITLE, 'title.txt': STRING_TITLE });

    const error = loadError(suite.tempDir, specifier);

    expect(error.reason).toBe('unsupported');
    expect(error.message).toContain(txt.replace('./', ''));
  });

  it('reads a root schema that starts with a UTF-8 BOM', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: `${String.fromCodePoint(0xfe_ff)}${JSON.stringify(titleRefSchema('./title.json'))}`, 'title.json': STRING_TITLE });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('reads a $ref file that starts with a UTF-8 BOM', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./title.json'),
      'title.json': `${String.fromCodePoint(0xfe_ff)}${JSON.stringify(STRING_TITLE)}`,
    });

    expect(validateWith(suite.tempDir, { title: 42 })).toEqual(SCHEMA_ERROR);
  });

  it('reads a YAML root and a YAML $ref file', () => {
    writeSchemaFiles(suite.tempDir, {
      'root.schema.yaml': 'type: object\nproperties:\n  title:\n    $ref: ./title.yml\n',
      'title.yml': 'type: string\n',
    });

    expect(codesOf(loadSchema('root.schema.yaml', suite.tempDir, STRICT), { title: 42 })).toEqual(SCHEMA_ERROR);
  });

  it('accepts boolean schema files (valid from draft-06)', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { open: { $ref: './yes.json' }, closed: { $ref: './no.json' } } },
      'yes.json': true,
      'no.json': false,
    });

    expect(validateWith(suite.tempDir, { open: 'anything' })).toEqual([]);
    expect(validateWith(suite.tempDir, { closed: 'anything' })).toEqual(SCHEMA_ERROR);
  });

  it('follows a $ref under a property named like a data keyword', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { default: { $ref: './title.json' }, enum: { $ref: './title.json' } } },
      'title.json': STRING_TITLE,
    });

    expect(validateWith(suite.tempDir, { default: 'a', enum: 'b' })).toEqual([]);
    expect(validateWith(suite.tempDir, { default: 1 })).toEqual(SCHEMA_ERROR);
  });

  it('does not follow a $ref key inside instance data such as const or enum', () => {
    const data = { $ref: './not-a-schema.json' };
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { a: { const: data }, b: { enum: [data] } } },
    });

    expect(validateWith(suite.tempDir, {})).toEqual([]);
  });

  it('reports a ref file that does not parse as invalid, naming the file', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./broken.json'), 'broken.json': '{ not json' });

    const error = loadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain('./broken.json');
  });
});

/** `schema` with its keys, and its `properties` keys, in reverse order. */
function reversedKeys(schema: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(schema)
      .toReversed()
      .map(([key, value]) => [key, key === 'properties' ? reversedKeys(value as Record<string, unknown>) : value]),
  );
}

/**
 * `root` beside `files` in `dir` is refused as invalid in written and reversed key order, the message naming every one of
 * `named`. `refusal` loads it: checked sanitized unless a `$ref` written as an absolute path must be shown as written.
 */
function expectRefusedInEveryOrder(
  dir: string,
  root: Record<string, unknown>,
  files: Record<string, object>,
  named: readonly string[],
  refusal: (dir: string) => SchemaLoadError = sanitizedLoadError,
): void {
  for (const ordered of [root, reversedKeys(root)]) {
    writeSchemaFiles(dir, { ...files, [ROOT]: ordered });

    const error = refusal(dir);

    expect(error.reason, JSON.stringify(ordered)).toBe('invalid');
    for (const name of named) expect(error.message).toContain(name);
    expect(error.message).toContain('two files never share one key');
  }
}

/** A package `@s/pk` whose exports map `./*.json` onto `schemas/*.json`, its `s.json` refing `defs.json` beside it. */
function packageWithRelativeRef(dir: string, extra: Record<string, object> = {}): void {
  writeSchemaFiles(dir, {
    [ROOT]: titleRefSchema('@s/pk/s.json'),
    'node_modules/@s/pk/package.json': { name: '@s/pk', exports: { './*.json': './schemas/*.json' } },
    'node_modules/@s/pk/schemas/s.json': { $ref: 'defs.json' },
    'node_modules/@s/pk/schemas/defs.json': STRING_TITLE,
    ...extra,
  });
}

const TOLD = 'zqMadeUpConst';
const HOLDING = { const: TOLD };

/** The refusal of `specifier`, which quotes nothing of the file. */
function listedRefusal(dir: string, specifier: string): SchemaLoadError {
  const error = sanitizedLoadError(dir, STRICT, specifier);
  expect(inspect(error, { depth: null })).not.toContain(TOLD);
  return error;
}

describe('loadSchema: a file on the credentials list', () => {
  const suite = setupTempDirTestSuite('schema-loader-listed-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);
  it.each(['sch/credentials.json', 'sch/auth.json', 'sch/.env.yaml', '.ssh/s.json'])('is no schema, whether %s parses or not', (name) => {
    for (const content of [HOLDING, `{ "const": ${TOLD}: `]) {
      writeSchemaFiles(suite.tempDir, { [name]: content });

      expect(listedRefusal(suite.tempDir, name)).toMatchObject({ reason: 'unreadable', message: expect.stringMatching(/list of files that hold credentials.*(?:Rename|Move) the file/) as string });
    }
  });

  it('is none for a $ref either, which names it', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./credentials.json'), 'credentials.json': HOLDING });

    expect(listedRefusal(suite.tempDir, ROOT).message).toMatch(/credentials\.json is on the list/);
  });

  it.skipIf(symlinkCapability() === null)('is none under an ordinary name that links to it', () => {
    writeSchemaFiles(suite.tempDir, { 'credentials.json': HOLDING });
    const links = symlinkCapability();
    if (links !== null) createSymlink(links, 'credentials.json', safePath.join(suite.tempDir, 'plain.json'), 'file');

    expect(listedRefusal(suite.tempDir, 'plain.json').reason).toBe('unreadable');
  });
});

describe('loadSchema: a file resolves its refs beside where it really is', () => {
  const suite = setupTempDirTestSuite('schema-loader-base-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('resolves a relative $ref inside a package file beside the package file', () => {
    packageWithRelativeRef(suite.tempDir);

    expectStringTitleEnforced(suite.tempDir);
  });

  it('never reads a decoy at the path the bare specifier spells inside the project', () => {
    packageWithRelativeRef(suite.tempDir, { '@s/pk/defs.json': { type: 'number' } });

    const compiled = expectStringTitleEnforced(suite.tempDir);

    expect(referencedOf(compiled)).toEqual(['node_modules/@s/pk/schemas/s.json', 'node_modules/@s/pk/schemas/defs.json']);
  });

  it('refuses a ref under a nested $id ending in / that points into another folder', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { x: { $id: 'sub/', type: 'object', properties: { y: { $ref: 'leaf.json' } } } } },
      'leaf.json': { type: 'number' },
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.message).toContain("nested $id 'sub/' points it to sub/leaf.json");
  });

  it('refuses a ref a relative top-level $id points into another folder', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('defs.json', { $id: 'nested/root.schema.json' }),
      'defs.json': STRING_TITLE,
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.message).toContain("$id 'nested/root.schema.json' points it to nested/defs.json");
  });

  it('refuses a ref an absolute file: top-level $id points into another folder', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('defs.json', { $id: pathToFileURL(safePath.join(suite.tempDir, 'elsewhere/root.schema.json')).href }),
      'defs.json': STRING_TITLE,
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('unresolved');
    expect(error.message).toContain("$id 'elsewhere/root.schema.json' points it to elsewhere/defs.json");
  });

  it('quotes a relative top-level $id as written when it points a ref into another folder', () => {
    writeSchemaFiles(suite.tempDir, {
      'schemas/root.json': titleRefSchema('a.json', { $id: 'schemas/root.json' }),
      'schemas/a.json': STRING_TITLE,
    });

    const error = sanitizedLoadError(suite.tempDir, STRICT, 'schemas/root.json');

    expect(error.message).toContain("$id 'schemas/root.json' points it to schemas/schemas/a.json");
  });

  it('resolves a $ref to an embedded schema by its nested $id when no file has that path', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { title: { $ref: 'embedded.json' } }, $defs: { e: { $id: 'embedded.json', ...STRING_TITLE } } },
    });

    expect(referencedOf(expectStringTitleEnforced(suite.tempDir))).toEqual([]);
  });

  it('resolves relative refs between package files that declare https $ids, fetching nothing', () => {
    const at = 'https://schemas.invalid/pk/';
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('@h/pk/a.json'),
      'node_modules/@h/pk/package.json': { name: '@h/pk', exports: { './*.json': './*.json' } },
      'node_modules/@h/pk/a.json': { $id: `${at}a.json`, $ref: 'b.json' },
      'node_modules/@h/pk/b.json': { $id: `${at}b.json`, $ref: 'c.json' },
      'node_modules/@h/pk/c.json': STRING_TITLE,
    });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('resolves a sibling ref from a root whose $id is relative', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('defs.json', { $id: 'frontmatter.schema.json' }),
      'defs.json': STRING_TITLE,
    });

    expectStringTitleEnforced(suite.tempDir);
  });

  it('finds a sibling of a file whose top-level $id is relative', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./tenant/tenant.schema.json'),
      'tenant/tenant.schema.json': { $id: 'tenant-store.schema.json', $ref: 'common.schema.json#/$defs/name' },
      'tenant/common.schema.json': { $defs: { name: STRING_TITLE } },
      'common.schema.json': { $defs: { name: { type: 'number' } } },
    });

    expect(referencedOf(expectStringTitleEnforced(suite.tempDir))).toEqual(['tenant/tenant.schema.json', 'tenant/common.schema.json']);
  });

  it('gives each file with a relative $id its own neighbour, in different folders', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { a: { $ref: './a/store.schema.json' }, b: { $ref: './b/team.schema.json' } } },
      'a/store.schema.json': { $id: 'tenant-store.schema.json', $ref: 'common.schema.json#/$defs/x' },
      'a/common.schema.json': { $defs: { x: STRING_TITLE } },
      'b/team.schema.json': { $id: 'team-roster', $ref: 'common.schema.json#/$defs/x' },
      'b/common.schema.json': { $defs: { x: { type: 'number' } } },
    });

    const compiled = loadSchema(ROOT, suite.tempDir, STRICT);

    expect(codesOf(compiled, { a: 'text', b: 1 })).toEqual([]);
    expect(codesOf(compiled, { a: 'text', b: 'text' })).toEqual(SCHEMA_ERROR);
    expect(codesOf(compiled, { a: 1, b: 1 })).toEqual(SCHEMA_ERROR);
  });

  it('finds a sibling of a file with an absolute $id beside the file, the sibling declaring its own absolute $id', () => {
    const at = 'https://example.com/schemas/a/';
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./a/export.schema.json'),
      'a/export.schema.json': { $id: `${at}export.schema.json`, $ref: 'manifest.schema.json#/$defs/sha' },
      'a/manifest.schema.json': { $id: `${at}manifest.schema.json`, $defs: { sha: STRING_TITLE } },
    });

    expect(referencedOf(expectStringTitleEnforced(suite.tempDir))).toEqual(['a/export.schema.json', 'a/manifest.schema.json']);
  });

  it('refuses a relative $ref whose key another folder\'s file already holds, naming both files', () => {
    const at = 'https://example.com/schemas/';
    // Both files declare $ids in one URI folder, so both `common.json` refs resolve to one key.
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { a: { $ref: './a/x.json' }, b: { $ref: './b/y.json' } } },
      {
        'a/x.json': { $id: `${at}x.json`, $ref: 'common.json' },
        'a/common.json': STRING_TITLE,
        'b/y.json': { $id: `${at}y.json`, $ref: 'common.json' },
        'b/common.json': { type: 'number' },
      },
      ['a/common.json', 'b/common.json'],
    );
  });
});

describe('loadSchema: two files never share a key, whatever the key order', () => {
  const suite = setupTempDirTestSuite('schema-loader-keys-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  const TWO_FOLDERS = { type: 'object', properties: { a: { $ref: 'dir1/A.json' }, b: { $ref: 'dir2/B.json' } } };

  it('refuses a nested $id in one file naming the file another file reaches by a sibling path', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      TWO_FOLDERS,
      {
        'dir1/A.json': { $defs: { hijack: { $id: '../dir2/leaf.json', description: 'anything' } } },
        'dir2/B.json': { type: 'object', properties: { v: { $ref: 'leaf.json' } } },
        'dir2/leaf.json': STRING_TITLE,
      },
      ['dir1/A.json', 'dir2/leaf.json'],
    );
  });

  it('refuses a nested https $id in one file that another file\'s sibling $ref resolves to', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      TWO_FOLDERS,
      {
        'dir1/A.json': { $defs: { hijack: { $id: 'https://schemas.invalid/leaf.json' } } },
        'dir2/B.json': { $id: 'https://schemas.invalid/B.json', type: 'object', properties: { v: { $ref: 'leaf.json' } } },
        'dir2/leaf.json': STRING_TITLE,
      },
      ['dir1/A.json', 'dir2/leaf.json'],
    );
  });

  it('refuses an $id under an unknown keyword naming a sibling file the same file refs', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      { 'x-sample': { $id: 'leaf.json', note: 'an example' }, properties: { a: { $ref: 'leaf.json' } } },
      { 'leaf.json': STRING_TITLE },
      [ROOT, 'leaf.json'],
    );
  });

  it('refuses an embedded nested $id naming a sibling file the same file refs', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { x: { $id: 'leaf.json', type: 'number' }, a: { $ref: 'leaf.json' } } },
      { 'leaf.json': STRING_TITLE },
      [ROOT, 'leaf.json'],
    );
  });

  it('refuses two files each declaring the same nested $id', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { x: { $ref: 'x.json' }, y: { $ref: 'y.json' } } },
      { 'x.json': { $defs: { n: { $id: SHARED_ID, type: 'number' } } }, 'y.json': { $defs: { n: { $id: SHARED_ID, type: 'string' } } } },
      ['x.json', 'y.json', SHARED_ID],
    );
  });

  it('refuses one file\'s top-level $id equal to another file\'s nested $id', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { x: { $ref: 'x.json' }, y: { $ref: 'y.json' } } },
      { 'x.json': { $id: SHARED_ID, type: 'number' }, 'y.json': { $defs: { n: { $id: SHARED_ID, type: 'string' } } } },
      ['x.json', 'y.json', SHARED_ID],
    );
  });

  it('refuses two files declaring one file: $id, naming both', () => {
    const same = { $id: pathToFileURL(safePath.join(suite.tempDir, 'same.json')).href, type: 'string' };
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { a: { $ref: './a.json' }, b: { $ref: './b.json' } } },
      { 'a.json': same, 'b.json': same },
      ['a.json', 'b.json', "'same.json'"],
    );
  });

  it.each([
    ['its top-level $id', (claim: string) => ({ 'c.json': { $id: claim, type: 'number' } })],
    ['a nested $id', (claim: string) => ({ 'c.json': { $defs: { n: { $id: claim, type: 'number' } } } })],
  ])('refuses an absolute file: $ref a file claims by %s while another file sits at that path, naming both', (_label, claimant) => {
    const claim = pathToFileURL(safePath.join(suite.tempDir, 'b.json')).href;
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { c: { $ref: 'c.json' }, x: { $ref: claim } } },
      { ...claimant(claim), 'b.json': STRING_TITLE },
      ['c.json', 'but the file at that path is b.json'],
      // The $ref is an absolute path, shown as written.
      (dir) => loadError(dir),
    );
  });

  it('refuses a relative top-level $id naming another file of the closure', () => {
    expectRefusedInEveryOrder(
      suite.tempDir,
      { type: 'object', properties: { x: { $ref: 'x.json' }, y: { $ref: 'y.json' } } },
      { 'x.json': { $id: 'y.json', type: 'number' }, 'y.json': STRING_TITLE },
      ['x.json', 'y.json'],
    );
  });
});

describe('loadSchema: closures that load but do not compile', () => {
  const suite = setupTempDirTestSuite('schema-loader-compile-');
  beforeEach(suite.beforeEach);
  afterEach(async () => {
    vi.restoreAllMocks();
    await suite.afterEach();
  });

  it('refuses a ref to a fragment its file does not hold, naming both', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./title.json#/$defs/nope'), 'title.json': STRING_TITLE });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain("$ref './title.json#/$defs/nope' in root.schema.json");
    expect(error.message).toContain("title.json holds nothing at '#/$defs/nope'");
  });

  it('warns about an unknown format once in a closure of several files', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { a: { type: 'string', format: 'no-such-format' }, b: { $ref: './b.json' }, c: { $ref: './c.json' } } },
      'b.json': STRING_TITLE,
      'c.json': STRING_TITLE,
    });

    loadSchema(ROOT, suite.tempDir, STRICT);

    expect(warn.mock.calls.filter(([message]) => String(message).includes('no-such-format'))).toHaveLength(1);
  });

  it('resolves a fragment holding a malformed escape to nothing, never a raw URIError', () => {
    const { refs } = compileSchema({ $defs: { a: STRING_TITLE } }, STRICT).closure;

    expect(refs.resolve(refs.rootBase, '#/$defs/%E0')).toBeUndefined();
  });

  it('refuses a referenced file whose schema is malformed', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./title.json'), 'title.json': { type: 5 } });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain('title.json does not compile');
  });

  it('names both drafts when a referenced file declares a $schema the root cannot compile under', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { $schema: DRAFT_2020, ...titleRefSchema('./title.json') },
      'title.json': { $schema: 'http://json-schema.org/draft-07/schema#', type: 'string' },
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain("declares $schema 'http://json-schema.org/draft-07/schema#'");
    expect(error.message).toContain(`the root schema uses '${DRAFT_2020}'`);
    expect(error.message).not.toContain('no schema with key or ref');
  });

  it.each([
    ['properties with no type', { properties: { a: {} } }],
    ['required with no property for it', { type: 'object', required: ['x'] }],
  ])('compiles %s under strictSchema: it is Ajv\'s strictSchema only, not its umbrella strict', (_label, schema) => {
    expect(() => compileSchema(schema, { mode: 'strict', strictSchema: true })).not.toThrow();
  });

  it('refuses a root schema file that is $async, naming the file', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: { $async: true, type: 'object', required: ['title'] } });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain(`schema '${ROOT}'`);
    expect(error.message).toContain("root.schema.json declares $async at '#'");
  });

  it('refuses a $ref-reached file that is $async, naming that file', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./title.json'), 'title.json': { $async: true, ...STRING_TITLE } });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain("title.json declares $async at '#'");
  });

  it('refuses an $async schema anywhere inside a file, naming where', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: { type: 'object', properties: { title: { $async: true, ...STRING_TITLE } } } });

    expect(sanitizedLoadError(suite.tempDir).message).toContain("declares $async at '#/properties/title'");
  });

  it('refuses an $async schema held in memory, so no validator can read its pending result as a pass', () => {
    // Ajv's validate for an $async schema returns a Promise, which every synchronous
    // caller (data and frontmatter validation) would read as truthy: a pass.
    let caught: unknown;
    try {
      compileSchema({ $async: true, type: 'object', required: ['title'] }, STRICT);
    } catch (error) {
      caught = error;
    }

    expect(isSchemaLoadError(caught) && caught.reason).toBe('invalid');
    expect(isSchemaLoadError(caught) && caught.message).toContain("in-memory schema declares $async at '#'");
  });

  it('refuses a truthy $async that is not true, as Ajv reads any truthy value as async', () => {
    let caught: unknown;
    try {
      compileSchema({ type: 'object', properties: { title: { $async: 1, type: 'string' } } }, STRICT);
    } catch (error) {
      caught = error;
    }

    expect(isSchemaLoadError(caught) && caught.message).toContain("in-memory schema declares $async at '#/properties/title'");
  });

  it('refuses an unknown keyword under strictSchema', () => {
    let caught: unknown;
    try {
      compileSchema({ type: 'object', 'no-such-keyword': 1 }, { mode: 'strict', strictSchema: true });
    } catch (error) {
      caught = error;
    }

    expect(isSchemaLoadError(caught) && caught.message).toContain('no-such-keyword');
  });

  it('turns an unknown format into a compile error only when strictSchema is set', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { title: { type: 'string', format: 'no-such-format' } } },
    });

    expect(validateWith(suite.tempDir, { title: 'ok' })).toEqual([]);
    expect(() => validateWith(suite.tempDir, { title: 'ok' }, true)).toThrow(/unknown format "no-such-format"/);
  });

  it('refuses an unknown keyword in a referenced file under strictSchema, with no absolute path', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./title.json'),
      'title.json': { type: 'object', properties: { a: { 'no-such-keyword': 1 } } },
    });

    const error = sanitizedLoadError(suite.tempDir, { mode: 'strict', strictSchema: true });

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain("$ref './title.json' in root.schema.json: title.json does not compile");
    expect(error.message).toContain('unknown keyword: "no-such-keyword"');
  });

  it.each([
    [
      'a definitions entry another file refs by pointer',
      { [ROOT]: titleRefSchema('./b.json#/definitions/bad'), 'b.json': { definitions: { bad: { type: 'string', 'no-such-keyword': 1 } } } },
      'b.json',
    ],
    [
      'a definitions entry its own file refs at the end of a chain',
      {
        [ROOT]: titleRefSchema('./f1.json'),
        'f1.json': { type: 'object', properties: { next: { $ref: './f2.json' } } },
        'f2.json': { definitions: { bad: { 'no-such-keyword': 1 } }, $ref: '#/definitions/bad' },
      },
      'f2.json',
    ],
    [
      'a schema another file refs by its nested $id',
      { [ROOT]: titleRefSchema(REMOTE, { $defs: { b: { $ref: './b.json' } } }), 'b.json': { $defs: { bad: { $id: REMOTE, 'no-such-keyword': 1 } } } },
      'b.json',
    ],
  ])('names the file holding a strictSchema fault only %s reaches', (_label, files, holder) => {
    writeSchemaFiles(suite.tempDir, files);

    const error = sanitizedLoadError(suite.tempDir, { mode: 'strict', strictSchema: true });

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain(`${holder} does not compile`);
    expect(error.message).toContain('unknown keyword: "no-such-keyword"');
  });

  it('names the nested $id Ajv does not register, never a fragment the $ref does not hold', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { $schema: DRAFT_2020, type: 'object', properties: { x: { $ref: REMOTE } }, $defs: { t: { prefixItems: [{ $id: REMOTE, type: 'string' }] } } },
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).not.toContain("'#https");
    expect(error.message).toContain("the nested $id at '#/$defs/t/prefixItems/0' in root.schema.json");
    expect(error.message).toContain('Ajv does not register');
  });

  it('names the referenced file holding a pattern that is no regular expression, showing the pattern as written', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: titleRefSchema('./defs/a.json'),
      'defs/a.json': { $ref: './b.json' },
      'defs/b.json': { type: 'string', pattern: '(' },
    });

    const error = sanitizedLoadError(suite.tempDir);

    expect(error.reason).toBe('invalid');
    expect(error.message).toContain("$ref './b.json' in defs/a.json: defs/b.json does not compile");
    expect(error.message).toContain('/(/u');
  });

  it('shows an unreadable file relative to the project', (context) => {
    if (process.platform === 'win32' || process.getuid?.() === 0) {
      context.skip('needs POSIX permissions as a non-root user');
      return;
    }
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./locked/title.json'), 'locked/title.json': STRING_TITLE });
    const locked = safePath.join(suite.tempDir, 'locked');
    chmodSync(locked, 0o000);
    try {
      expect(sanitizedLoadError(suite.tempDir).reason).toBe('unreadable');
    } finally {
      chmodSync(locked, 0o755);
    }
  });

  it('shows an uninstalled package root without the base directory', () => {
    const error = sanitizedLoadError(suite.tempDir, STRICT, '@missing/pkg/s.json');

    expect(error.reason).toBe('unresolved');
    expect(error.message).toContain('run install in .');
  });
});

describe('loadSchema: permissive mode', () => {
  const suite = setupTempDirTestSuite('schema-loader-permissive-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it('applies permissive mode to every file in the closure', () => {
    writeSchemaFiles(suite.tempDir, {
      [ROOT]: { type: 'object', properties: { person: { $ref: './person.json' } } },
      'person.json': { type: 'object', additionalProperties: false, properties: { name: STRING_TITLE } },
    });

    expectRelaxedOnlyInPermissive(suite.tempDir, { person: { name: 'a', extra: true } });
  });
});

describe('validateCompiledFrontmatter with no frontmatter', () => {
  const suite = setupTempDirTestSuite('schema-loader-missing-');
  beforeEach(suite.beforeEach);
  afterEach(suite.afterEach);

  it.each([
    ['a root $ref', { $ref: './doc.json' }],
    ['an allOf of a $ref', { allOf: [{ $ref: './doc.json' }] }],
  ])('fails a document against %s whose target requires fields', (_label, root) => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: root, 'doc.json': { type: 'object', required: ['title'] } });

    const issues = validateCompiledFrontmatter(undefined, loadSchema(ROOT, suite.tempDir, STRICT), '/doc.md');

    expect(issues.map((issue) => issue.code)).toEqual(['FRONTMATTER_MISSING']);
    expect(issues[0]?.message).toContain("must have required property 'title'");
  });

  it('reports what the validator said, not every required name, when the requirement is a choice', () => {
    const issues = validateCompiledFrontmatter(undefined, compileSchema({ anyOf: [{ required: ['a'] }, { required: ['b'] }] }, STRICT), '/doc.md');

    expect(issues[0]?.message).not.toContain('requires: a, b');
    expect(issues[0]?.message).toContain('must match a schema in anyOf');
  });

  it('passes a document against a schema that requires nothing', () => {
    writeSchemaFiles(suite.tempDir, { [ROOT]: titleRefSchema('./title.json'), 'title.json': STRING_TITLE });

    expect(validateCompiledFrontmatter(undefined, loadSchema(ROOT, suite.tempDir, STRICT), '/doc.md')).toEqual([]);
  });
});

describe('compileSchema', () => {
  it('carries the options it was compiled under', () => {
    const options: SchemaCompileOptions = { mode: 'permissive', strictSchema: true };

    expect(compileSchema({ type: 'object' }, options).options).toEqual(options);
  });

  it('compiles a schema held in memory', () => {
    const compiled = compileSchema({ type: 'object', required: ['title'] }, STRICT);

    expect(codesOf(compiled, {})).toEqual(SCHEMA_ERROR);
  });

  it.each([
    ['with no $id', {}],
    ['with an https root $id', { $id: 'https://ex.test/root.json' }],
  ])('compiles a schema held in memory %s whose relative $ref names its own nested $id', (_label, extra) => {
    const compiled = compileSchema({ ...extra, ...titleRefSchema('item.json', { $defs: { a: { $id: 'item.json', ...STRING_TITLE } } }) }, STRICT);

    expect(codesOf(compiled, { title: 'ok' })).toEqual([]);
    expect(codesOf(compiled, { title: 1 })).toEqual(SCHEMA_ERROR);
  });

  it('refuses a cross-file $ref in a schema held in memory: it has no file to resolve from', () => {
    let caught: unknown;
    try {
      compileSchema(titleRefSchema('./title.json'), STRICT);
    } catch (error) {
      caught = error;
    }

    expect(isSchemaLoadError(caught) && caught.reason).toBe('unresolved');
    expect(isSchemaLoadError(caught) && caught.message).toContain('a schema held in memory has no file');
  });

  it('names the in-memory schema when a local ref names a fragment it lacks', () => {
    let caught: unknown;
    try {
      compileSchema(titleRefSchema('#/$defs/nope'), STRICT);
    } catch (error) {
      caught = error;
    }

    expect(isSchemaLoadError(caught) && caught.message).toContain("in-memory schema holds nothing at '#/$defs/nope'");
  });
});
