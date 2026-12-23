/**
 * The resolution host: a virtual isolated install over a root's git
 * content, its workspace link table, the output map's keys and served `package.json` texts. Every
 * answer is checked through the vendored TypeScript's own `resolveModuleName`, so the clauses are
 * the ones TypeScript actually asks.
 */

import { readFileSync } from 'node:fs';

import { beforeAll, describe, expect, it } from 'vitest';

import { rootTreeOf } from '../src/projection/root-answers.js';
import type { ResolveSubjectHost } from '../src/projection/subject-handle.js';
import { syntheticPathsOf } from '../src/projection/synthetic-root.js';
import { combineOutputMaps, type RunOutputMap } from '../src/projection/ts-output-map.js';
import { resolveTreeAnswers } from '../src/projection/ts-resolve-answers.js';
import { resolveSubjectHostOver, ResolveHostUnasked } from '../src/projection/ts-resolve-host.js';
import { workspaceLinks, type WorkspaceLinkTable } from '../src/projection/workspace-links.js';
import type { WorkspaceDependencyRow, WorkspacePackageRow } from '../src/schemas/projection-workspace.js';
import { tsFacadeOver, type TsFacade } from '../src/ts-facade.js';
import type ts from '../src/vendor/typescript.cjs';
import { loadVendoredTypeScript, type VendoredTypeScript } from '../src/vendored-typescript.js';

let typescript: VendoredTypeScript;

const ROOT = '/vat/vat-root';
const EXPORT_SOURCE = 'export const x = 1;\n';

/**
 * Four members: `a` declares `@acme/b` and `@acme/d`; `b` declares `@acme/c` and exports built
 * output under `dist`; `c` exports a source file and is declared by `b` only; `d` names built output
 * by its `types` field (the route that asks `directoryProbablyExists`), declared by `a` only.
 */
const FILES: Readonly<Record<string, string>> = {
  'package.json': JSON.stringify({ name: 'root', private: true, workspaces: ['packages/*'] }),
  'packages/a/package.json': JSON.stringify({ name: '@acme/a', dependencies: { '@acme/b': 'workspace:*', '@acme/d': 'workspace:*' } }),
  'packages/a/tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', noEmit: true }, include: ['src'] }),
  'packages/a/src/x.ts': EXPORT_SOURCE,
  'packages/b/package.json': JSON.stringify({
    name: '@acme/b',
    exports: { '.': { types: './dist/index.d.ts', default: './dist/index.js' } },
    dependencies: { '@acme/c': 'workspace:*' },
  }),
  'packages/b/tsconfig.json': JSON.stringify({ compilerOptions: { module: 'esnext', moduleResolution: 'bundler', outDir: 'dist', rootDir: 'src', declaration: true }, include: ['src'] }),
  'packages/b/src/index.ts': EXPORT_SOURCE,
  'packages/c/package.json': JSON.stringify({ name: '@acme/c', exports: { '.': './src/index.ts' } }),
  'packages/c/src/index.ts': EXPORT_SOURCE,
  'packages/d/package.json': JSON.stringify({ name: '@acme/d', types: './dist/index.d.ts' }),
  'packages/d/tsconfig.json': JSON.stringify({ compilerOptions: { outDir: 'dist', rootDir: 'src', declaration: true }, include: ['src'] }),
  'packages/d/src/index.ts': EXPORT_SOURCE,
};

function pkg(dir: string, name: string | null): WorkspacePackageRow {
  return { root: 'r', path: dir === '.' ? 'package.json' : `${dir}/package.json`, dir, name, version: null, private: null, workspaceRoot: dir === '.' };
}

function dep(from: string, name: string, target: string): WorkspaceDependencyRow {
  return { root: 'r', path: `${from}/package.json`, field: 'dependencies', name, range: 'workspace:*', targetPath: `${target}/package.json`, protocol: 'workspace' };
}

const PACKAGES = [pkg('.', 'root'), pkg('packages/a', '@acme/a'), pkg('packages/b', '@acme/b'), pkg('packages/c', '@acme/c'), pkg('packages/d', '@acme/d')];
const DEPENDENCIES = [dep('packages/a', '@acme/b', 'packages/b'), dep('packages/a', '@acme/d', 'packages/d'), dep('packages/b', '@acme/c', 'packages/c')];

let links: WorkspaceLinkTable;
let outputs: RunOutputMap;
let facade: TsFacade;
let optionsA: ts.CompilerOptions;

function outputMapOf(entries: Readonly<Record<string, readonly string[]>>): RunOutputMap {
  return combineOutputMaps([{ config: 'packages/b/tsconfig.json', entries: new Map(Object.entries(entries).map(([output, sources]) => [output, [...sources]])) }], false);
}

const BUILT = { 'packages/b/dist/index.d.ts': ['packages/b/src/index.ts'], 'packages/d/dist/index.d.ts': ['packages/d/src/index.ts'] };

beforeAll(async () => {
  typescript = await loadVendoredTypeScript();
  facade = tsFacadeOver(typescript);
  links = workspaceLinks(PACKAGES, DEPENDENCIES, false);
  outputs = outputMapOf(BUILT);
  optionsA = { module: typescript.ModuleKind.ESNext, moduleResolution: typescript.ModuleResolutionKind.Bundler };
});

interface Built {
  readonly host: ResolveSubjectHost;
  /** Every question the host reported as outside the root. */
  readonly outside: string[];
}

/** The host over the fixture, with `overrides` replacing its inputs: the one `resolveTreeAnswers` and the root's tree answer it. */
function hostOf(overrides: { outputs?: RunOutputMap; links?: WorkspaceLinkTable; listing?: readonly string[]; foldsCase?: boolean; withoutOutputDirectories?: boolean } = {}): Built {
  const foldsCase = overrides.foldsCase ?? false;
  const tree = rootTreeOf({ listing: overrides.listing ?? Object.keys(FILES), links: overrides.links ?? links, foldsCase });
  const treeAnswers = resolveTreeAnswers(tree, overrides.outputs ?? outputs, syntheticPathsOf(facade.internals, foldsCase).leavesRoot);
  const outside: string[] = [];
  const host = resolveSubjectHostOver({
    paths: syntheticPathsOf(facade.internals, foldsCase),
    foldsCase,
    fileExists: (relative) => treeAnswers.fileExists(relative) === true,
    directoryExists: (relative) => (overrides.withoutOutputDirectories === true ? tree.answers.directoryExists(relative) : treeAnswers.directoryExists(relative)) === true,
    realpath: (relative) => String(tree.answers.realpath(relative)),
    contentPath: (relative) => tree.answers.contentPath(relative) as string | null,
    packageText: (listed) => FILES[listed],
    outside: (asked) => {
      outside.push(asked);
    },
  });
  return { host, outside };
}

function resolve(specifier: string, containing: string, host: ts.ModuleResolutionHost, options: ts.CompilerOptions = optionsA): ts.ResolvedModuleFull | undefined {
  return typescript.resolveModuleName(specifier, `${ROOT}/${containing}`, options, host).resolvedModule;
}

describe('resolveSubjectHostOver through resolveModuleName', () => {
  it('resolves a declared member through exports naming dist to the output-map key, by its real path', () => {
    const resolved = resolve('@acme/b', 'packages/a/src/x.ts', hostOf().host);
    expect(resolved?.resolvedFileName).toBe(`${ROOT}/packages/b/dist/index.d.ts`);
    // originalPath is set by TypeScript's resolver but absent from the public typings
    expect((resolved as { originalPath?: string } | undefined)?.originalPath).toBe(`${ROOT}/packages/a/node_modules/@acme/b/dist/index.d.ts`);
    expect(outputs.lookup('packages/b/dist/index.d.ts')).toEqual({ kind: 'source', source: 'packages/b/src/index.ts' });
  });

  it('does not resolve a member the containing manifest does not declare', () => {
    expect(resolve('@acme/c', 'packages/a/src/x.ts', hostOf().host)).toBeUndefined();
  });

  it('keeps the linked spelling under preserveSymlinks (the step maps it afterwards)', () => {
    const { host } = hostOf();
    const resolved = resolve('@acme/b', 'packages/a/src/x.ts', host, { ...optionsA, preserveSymlinks: true });
    expect(resolved?.resolvedFileName).toBe(`${ROOT}/packages/a/node_modules/@acme/b/dist/index.d.ts`);
    expect(host.realpath(resolved?.resolvedFileName ?? '')).toBe(`${ROOT}/packages/b/dist/index.d.ts`);
  });

  it('resolves a member whose types field names built output, and the red seed: without the output directory clause directoryProbablyExists fails first and fileExists is never asked', () => {
    expect(resolve('@acme/d', 'packages/a/src/x.ts', hostOf().host)?.resolvedFileName).toBe(`${ROOT}/packages/d/dist/index.d.ts`);
    const { host: seeded } = hostOf({ withoutOutputDirectories: true });
    const asked: string[] = [];
    const watching: ts.ModuleResolutionHost = { ...seeded, fileExists: (path) => (asked.push(path), seeded.fileExists(path)) };
    expect(resolve('@acme/d', 'packages/a/src/x.ts', watching)).toBeUndefined();
    expect(asked.filter((path) => path.includes('/dist/'))).toEqual([]);
  });

  it('resolves a file of b by b\'s declarations, and the reverse', () => {
    const { host } = hostOf();
    expect(resolve('@acme/c', 'packages/b/src/index.ts', host)?.resolvedFileName).toBe(`${ROOT}/packages/c/src/index.ts`);
    expect(resolve('@acme/c', 'packages/a/src/x.ts', host)).toBeUndefined();
    expect(resolve('@acme/d', 'packages/a/src/x.ts', host)?.resolvedFileName).toBe(`${ROOT}/packages/d/dist/index.d.ts`);
    expect(resolve('@acme/d', 'packages/b/src/index.ts', host)).toBeUndefined();
  });

  it('resolves nothing third-party: an undeclared package under any node_modules does not exist', () => {
    expect(resolve('react', 'packages/a/src/x.ts', hostOf().host)).toBeUndefined();
  });
});

describe('resolveSubjectHostOver members', () => {
  it('has <D>/node_modules only with a link beneath it', () => {
    const { host } = hostOf();
    expect(host.directoryExists(`${ROOT}/packages/a/node_modules`)).toBe(true);
    expect(host.directoryExists(`${ROOT}/packages/c/node_modules`)).toBe(false);
    expect(host.directoryExists(`${ROOT}/node_modules`)).toBe(false);
    expect(hostOf({ links: workspaceLinks(PACKAGES, [], false) }).host.directoryExists(`${ROOT}/packages/a/node_modules`)).toBe(false);
  });

  it('has the @scope directory only for a scope with a link', () => {
    const { host } = hostOf();
    expect(host.directoryExists(`${ROOT}/packages/a/node_modules/@acme`)).toBe(true);
    expect(host.directoryExists(`${ROOT}/packages/a/node_modules/@other`)).toBe(false);
  });

  it('answers through a link as at its target, and a nested node_modules below a link as absent', () => {
    const { host } = hostOf();
    expect(host.fileExists(`${ROOT}/packages/a/node_modules/@acme/b/src/index.ts`)).toBe(true);
    expect(host.directoryExists(`${ROOT}/packages/a/node_modules/@acme/b/dist`)).toBe(true);
    expect(host.directoryExists(`${ROOT}/packages/a/node_modules/@acme/b/node_modules`)).toBe(false);
    expect(host.fileExists(`${ROOT}/packages/a/node_modules/@acme/b/node_modules/@acme/c/src/index.ts`)).toBe(false);
    expect(host.realpath(`${ROOT}/packages/a/node_modules/@acme/b`)).toBe(`${ROOT}/packages/b`);
    expect(host.realpath(`${ROOT}/packages/a/src/x.ts`)).toBe(`${ROOT}/packages/a/src/x.ts`);
  });

  it('holds in-root output keys as files and every directory above one, nothing else of the build', () => {
    const { host } = hostOf();
    expect(host.fileExists(`${ROOT}/packages/b/dist/index.d.ts`)).toBe(true);
    expect(host.fileExists(`${ROOT}/packages/b/dist/other.d.ts`)).toBe(false);
    expect(host.directoryExists(`${ROOT}/packages/b/dist`)).toBe(true);
    expect(host.directoryExists(`${ROOT}/packages/a/dist`)).toBe(false);
  });

  it('answers an output key outside the root absent', () => {
    const { host, outside } = hostOf({ outputs: outputMapOf({ '../shared/dist/index.d.ts': ['packages/b/src/index.ts'] }) });
    expect(host.fileExists('/shared/dist/index.d.ts')).toBe(false);
    expect(host.directoryExists('/shared/dist')).toBe(false);
    expect(outside).toEqual(['/shared/dist/index.d.ts', '/shared/dist']);
  });

  it('serves only package.json texts, through a link, from the served texts', () => {
    const { host } = hostOf();
    expect(host.readFile(`${ROOT}/packages/a/node_modules/@acme/b/package.json`)).toBe(FILES['packages/b/package.json']);
    expect(host.readFile(`${ROOT}/packages/b/package.json`)).toBe(FILES['packages/b/package.json']);
    expect(host.readFile(`${ROOT}/packages/b/src/index.ts`)).toBeUndefined();
    expect(host.readFile(`${ROOT}/packages/z/package.json`)).toBeUndefined();
  });

  it('holds git content under a node_modules that is no link as absent', () => {
    const { host } = hostOf({ listing: [...Object.keys(FILES), 'packages/c/node_modules/left-pad/index.ts'] });
    expect(host.fileExists(`${ROOT}/packages/c/node_modules/left-pad/index.ts`)).toBe(false);
    expect(host.directoryExists(`${ROOT}/packages/c/node_modules`)).toBe(false);
  });

  it('reports its root and case rule, and folds case when the file system ignores it', () => {
    const { host } = hostOf({ listing: ['packages/B/Src/Index.ts'], links: workspaceLinks([], [], true), outputs: outputMapOf({}), foldsCase: true });
    expect(host.getCurrentDirectory()).toBe(ROOT);
    expect(host.useCaseSensitiveFileNames).toBe(false);
    expect(host.fileExists(`${ROOT}/packages/b/src/index.ts`)).toBe(true);
    expect(host.directoryExists(`${ROOT}/PACKAGES/b`)).toBe(true);
  });

  it('answers an ancestor, a sibling and another drive absent, returns realpath as asked and records each as outside', () => {
    const { host, outside } = hostOf();
    for (const asked of ['/', '/node_modules', '/vat/vat-root-sibling/x', '/elsewhere', 'D:/x']) {
      expect(host.directoryExists(asked)).toBe(false);
      expect(host.realpath(asked)).toBe(asked);
    }
    expect(host.fileExists('/elsewhere/package.json')).toBe(false);
    expect(host.readFile('/elsewhere/package.json')).toBeUndefined();
    expect(outside).toHaveLength(12);
  });

  it('throws ResolveHostUnasked from getDirectories, naming itself', () => {
    const { host } = hostOf();
    expect(() => host.getDirectories(`${ROOT}/packages`)).toThrow(ResolveHostUnasked);
    expect(() => host.getDirectories(`${ROOT}/packages`)).toThrow(/getDirectories/u);
  });

  it('is disk-free: the module imports nothing from node:fs and loads no TypeScript', () => {
    const source = readFileSync(new URL('../src/projection/ts-resolve-host.ts', import.meta.url), 'utf8');
    expect(source).not.toMatch(/from\s+'(?:node:)?fs(?:\/promises)?'/);
    expect(source).not.toMatch(/vendored-typescript/);
    expect(source).not.toMatch(/vendor\/typescript/);
  });
});
