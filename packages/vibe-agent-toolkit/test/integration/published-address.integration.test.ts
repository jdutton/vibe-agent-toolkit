/**
 * `vibe-agent-toolkit/authoring` as an adopter's compiler and Node meet it: through the package's own
 * `exports` and built output, from a package outside this workspace.
 *
 * Integration tier: it reads the build and runs the TypeScript compiler.
 */

import { cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, mkdirSyncReal, normalizedTmpdir, resolveFromImportMeta, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

const PACKAGE = resolveFromImportMeta(import.meta.url, '../..');
const MODULE_FILES = ['paired-marks.map.ts', 'types.ts', 'now-only.ts'];

const linking = symlinkCapability();
let adopter = '';

beforeAll(() => {
  adopter = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-authoring-'));
  mkdirSyncReal(safePath.join(adopter, 'node_modules'));
  if (linking !== null) createSymlink(linking, PACKAGE, safePath.join(adopter, 'node_modules/vibe-agent-toolkit'), 'junction');
  writeFileSync(safePath.join(adopter, 'package.json'), '{ "name": "acme", "private": true, "type": "module" }\n');
  for (const name of MODULE_FILES) cpSync(safePath.join(PACKAGE, 'test/modules', name), safePath.join(adopter, name));
});

afterAll(() => {
  rmSync(adopter, { recursive: true, force: true });
});

/** An adopter's options. Library declarations are checked too: a type the package cannot reach is then an error, not a silent `any`. */
const OPTIONS: ts.CompilerOptions = {
  strict: true, noEmit: true, exactOptionalPropertyTypes: true, noUncheckedIndexedAccess: true, skipLibCheck: false, types: [],
  target: ts.ScriptTarget.ES2024, module: ts.ModuleKind.ESNext, moduleResolution: ts.ModuleResolutionKind.Bundler,
};

/** What the compiler refuses of the adopter's modules, as `<file>: <message>`. */
const refused = (host: ts.CompilerHost, more: ts.CompilerOptions = {}): string[] =>
  ts.getPreEmitDiagnostics(ts.createProgram(MODULE_FILES.map((name) => safePath.join(adopter, name)), { ...OPTIONS, ...more }, host))
    .map(({ file, messageText }) => `${file === undefined ? 'options' : basename(file.fileName)}: ${ts.flattenDiagnosticMessageText(messageText, ' ')}`);

describe.skipIf(linking === null)('vibe-agent-toolkit/authoring', () => {
  it('compiles a map, and refuses what the types refuse, from a package linked to this one', () => {
    expect(refused(ts.createCompilerHost(OPTIONS))).toStrictEqual([]);
  });

  it('has the same types where the project allows no default import of TypeScript', () => {
    expect(refused(ts.createCompilerHost(OPTIONS), { allowSyntheticDefaultImports: false, ignoreDeprecations: '6.0' })).toStrictEqual([]);
  });

  it('depends on the TypeScript whose trees a map is given, and on the types VAT\'s own Markdown is built with', () => {
    const manifest = (folder: string): { dependencies: object; devDependencies: Record<string, string> } => JSON.parse(readFileSync(safePath.join(PACKAGE, folder, 'package.json'), 'utf8')) as never;
    const { typescript, '@types/mdast': mdast } = manifest('../resources').devDependencies;
    // The version of TypeScript that `resources` pins is the one it vendors.
    expect(manifest('.').dependencies).toMatchObject({ typescript, '@types/mdast': mdast });
  });

  /** A compiler that finds no module `name`. */
  const lacking = (name: string): ts.CompilerHost => {
    const host = ts.createCompilerHost(OPTIONS);
    host.resolveModuleNameLiterals = (literals, from, redirected, options) => literals.map(({ text }) =>
      (text === name ? { resolvedModule: undefined } : ts.resolveModuleName(text, from, options, host, undefined, redirected)));
    return host;
  };

  it('says that `TsApi` lacks its tests where `typescript` is out of the package\'s reach', () => {
    expect(refused(lacking('typescript'))).toStrictEqual(expect.arrayContaining([
      expect.stringMatching(/^authoring\.d\.ts: Cannot find module 'typescript'/) as unknown,
      expect.stringMatching(/^types\.ts: Property 'isClassDeclaration' does not exist on type 'TsApi'/) as unknown,
    ]));
  });

  it('lets a wrong type of Markdown node by, and says so only in the package, where `mdast` is out of its reach', () => {
    const refusals = refused(lacking('mdast'));
    expect(refusals).toContainEqual(expect.stringMatching(/^authoring\.d\.ts: Cannot find module 'mdast'/));
    // Neither the tree as a number nor the wrong type of node, both refused above, is refused here.
    expect(refusals.filter((refusal) => refusal === "types.ts: Unused '@ts-expect-error' directive.")).toHaveLength(2);
  });

  it('is found by Node, beside the manifest the launcher looks for, and offers its two functions', async () => {
    const require = createRequire(safePath.join(adopter, 'package.json'));
    const authoring: unknown = await import(pathToFileURL(require.resolve('vibe-agent-toolkit/authoring')).href);

    expect(Object.keys(authoring as object)).toStrictEqual(['defineMap', 'defineReduce']);
    expect(require('vibe-agent-toolkit/package.json')).toMatchObject({ name: 'vibe-agent-toolkit' });
    expect(() => require.resolve('vibe-agent-toolkit/bin/vat')).toThrow(expect.objectContaining({ code: 'ERR_PACKAGE_PATH_NOT_EXPORTED' }));
  });
});
