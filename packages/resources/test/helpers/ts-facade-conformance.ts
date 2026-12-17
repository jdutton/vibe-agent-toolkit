/**
 * The conformance harness for the TypeScript facade. It holds a facade to its one claim, that every
 * member it admits answers from its arguments and touches nothing else, by observation:
 *
 * - **Traps.** {@link loadTrappedTypeScript} loads a SECOND instance of the vendored module with its
 *   `require` proxied so that `fs` and `os` throw once loading ends, and every `sys` property replaced
 *   by a throwing getter. A member that reaches the file system, the environment or `sys` fails with
 *   kind `trap`, naming it.
 * - **Every admitted member runs.** The harness enumerates the facade's own keys (and its internals')
 *   and looks each up in {@link CORPUS}. A key the corpus has no entry for fails as `not-exercised`;
 *   a non-function value is read through, every own property, so a `sys` object fails on its first
 *   getter. There is no list of members to refuse: a bad member is rejected because running it traps,
 *   mutates or was never run.
 * - **Fresh against shared.** Each member runs once on a fresh copy of the tree and once in sequence
 *   on one shared tree; the outputs must match (`mismatch`).
 * - **Nothing mutated.** Before any member runs the whole node graph is serialized, every own field of
 *   every node. After each member the graph is serialized again and compared with the pristine
 *   snapshot (a fresh copy's own, and the shared tree as the previous member left it, which began as
 *   the pristine one), so a mutation is caught by the member that made it, whatever the order (`mutated`).
 *   The one thing left out is {@link CACHE_FIELDS}: a field TypeScript fills lazily to answer the
 *   same thing faster, named here with the line that fills it.
 * - **A host is required.** A corpus entry for a resolution entry point also carries `withoutHost`;
 *   the facade must throw its own `TsFacadeError` naming "host" (`no-host`), not let TypeScript throw
 *   a `TypeError` from reading a missing one.
 *
 * A member that takes a file it is meant to FILL (`parseJsonSourceFileConfigFileContent` writes
 * `extendedSourceFiles` and `configFileSpecs` on its source file) is given a file its corpus entry
 * parsed itself, outside the tree: filling it is the member's output, which the fresh-against-shared
 * comparison still serializes in full.
 */

import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { compileFunction } from 'node:vm';

import type ts from '../../src/vendor/typescript.cjs';

/** The error a trap throws: the member reached something a pure answer must not. */
export class SystemTrap extends Error {
  constructor(what: string) {
    super(`reached ${what}`);
    this.name = 'SystemTrap';
  }
}

/** Fields TypeScript fills lazily, to answer the same question faster. Each names the line that fills it (6.0.3 `typescript.cjs`). */
const CACHE_FIELDS: ReadonlyMap<string, string> = new Map([
  ['jsDocCache', 'typescript.cjs:15313, getJSDocCommentsAndTags: `node.jsDoc.jsDocCache = tags`, which `getJSDocTags` reads through'],
  ['lineMap', 'typescript.cjs:11710, getLineStarts: `sourceFile.lineMap || (sourceFile.lineMap = computeLineStarts(sourceFile.text))`'],
]);

/** A loose view of a facade or an internals object: the harness reads keys it does not know. */
type Loose = Record<string, any>;

/** The vendored file, for loading a second instance of it. */
const VENDORED_FILE = fileURLToPath(new URL('../../src/vendor/typescript.cjs', import.meta.url));

/**
 * Load a second instance of the vendored TypeScript whose `fs`, `os` and `sys` throw once it has
 * loaded. Loading needs the real ones: the module builds `sys` from them as it evaluates.
 *
 * @returns The trapped module
 */
export function loadTrappedTypeScript(): typeof ts {
  const nodeRequire = createRequire(VENDORED_FILE);
  let loading = true;
  const proxied = (id: string): unknown => {
    const name = id.replace(/^node:/, '');
    const real: unknown = nodeRequire(id);
    if (name !== 'fs' && name !== 'os') return real;
    return new Proxy(real as object, {
      get(target, key, receiver) {
        const value: unknown = Reflect.get(target, key, receiver);
        if (loading || typeof value !== 'function') return value;
        return () => { throw new SystemTrap(`${name}.${String(key)}`); };
      },
    });
  };
  const source = readFileSync(VENDORED_FILE, 'utf8');
  const wrapper = compileFunction(source, ['require', 'module', 'exports', '__filename', '__dirname'], { filename: VENDORED_FILE });
  const holder: { exports: unknown } = { exports: {} };
  wrapper(proxied, holder, holder.exports, VENDORED_FILE, VENDORED_FILE.slice(0, VENDORED_FILE.lastIndexOf('/')));
  loading = false;
  const instance = holder.exports as typeof ts;
  const sys = instance.sys as unknown as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(sys)) {
    Object.defineProperty(sys, key, { configurable: true, get: () => { throw new SystemTrap(`sys.${key}`); } });
  }
  return instance;
}

/** The tree the members are driven over: source files parsed once per copy. */
interface Tree {
  /** A module file: imports with a resolution mode, a re-export, a type reference directive, a JSDoc'd statement, an ambient module. */
  readonly file: ts.SourceFile;
  /** The first string literal in `file`: a module specifier. */
  readonly literal: ts.Node;
  /** The last statement of `file`, which carries JSDoc. */
  readonly documented: ts.Node;
  /** The node graph's roots, for the snapshot. */
  readonly roots: readonly object[];
}

const MODULE_TEXT = [
  '/// <reference types="dep" />',
  'import { b } from "./b.js" with { "resolution-mode": "import" };',
  'export * from "./c";',
  'declare module "ambient" {}',
  '/** @deprecated use b */',
  'export const a = b;',
  '',
].join('\n');

/** @returns A fresh tree, parsed by the trapped instance itself (building is harness work, not a member under test) */
function buildTree(instance: typeof ts): Tree {
  const file = instance.createSourceFile('/vat-root/a.ts', MODULE_TEXT, {
    languageVersion: instance.ScriptTarget.Latest,
    impliedNodeFormat: instance.ModuleKind.ESNext,
    setExternalModuleIndicator: (sourceFile: ts.SourceFile) => { (sourceFile as unknown as Loose)['externalModuleIndicator'] = true; },
  }, true);
  const found: { node?: ts.Node } = {};
  const search = (node: ts.Node): void => {
    if (found.node === undefined && node.kind === instance.SyntaxKind.StringLiteral) found.node = node;
    if (found.node === undefined) instance.forEachChild(node, search);
  };
  search(file);
  return { file, literal: found.node as ts.Node, documented: file.statements.at(-1) as ts.Node, roots: [file] };
}

/** An in-memory file system the resolution members read through their host. */
const FILES: ReadonlyMap<string, string> = new Map([
  ['/vat-root/a.ts', MODULE_TEXT],
  ['/vat-root/b.ts', 'export const b = 1;\n'],
  ['/vat-root/c/index.ts', 'export const c = 1;\n'],
  ['/vat-root/package.json', '{"name":"root","type":"module"}'],
  ['/vat-root/node_modules/dep/package.json', '{"name":"dep","version":"1.0.0","types":"index.d.ts"}'],
  ['/vat-root/node_modules/dep/index.d.ts', 'export declare const d: number;\n'],
]);

/** Every directory above a file in {@link FILES}. */
const DIRECTORIES: ReadonlySet<string> = new Set([
  '/vat-root', '/vat-root/c', '/vat-root/node_modules', '/vat-root/node_modules/dep',
]);

const HOST: ts.ModuleResolutionHost & ts.ParseConfigHost = {
  fileExists: (path) => FILES.has(path),
  readFile: (path) => FILES.get(path),
  directoryExists: (path) => DIRECTORIES.has(path),
  realpath: (path) => path,
  getCurrentDirectory: () => '/vat-root',
  getDirectories: () => [],
  useCaseSensitiveFileNames: true,
  readDirectory: () => ['/vat-root/a.ts', '/vat-root/b.ts'],
};

/** One directory's entries for `matchFiles`. */
const ENTRIES: Readonly<Record<string, { files: string[]; directories: string[] }>> = {
  '/vat-root': { files: ['a.ts', 'b.ts', 'notes.md'], directories: ['c', 'node_modules'] },
  '/vat-root/c': { files: ['index.ts'], directories: [] },
};

/** What an entry is given. */
interface Context {
  readonly f: Loose;
  readonly i: Loose;
  readonly instance: typeof ts;
  readonly tree: Tree;
}

/** A corpus entry: what to call, and for a resolution entry point, the same call with no host. */
interface Entry {
  readonly run: (context: Context) => unknown;
  readonly withoutHost?: (context: Context) => unknown;
}

/** An entry that only calls. */
const call = (run: (context: Context) => unknown): Entry => ({ run });

const NODE16 = (instance: typeof ts): ts.CompilerOptions => ({ module: instance.ModuleKind.Node16, moduleResolution: instance.ModuleResolutionKind.Node16 });
const BUNDLER = (instance: typeof ts): ts.CompilerOptions => ({ moduleResolution: instance.ModuleResolutionKind.Bundler });

/** A config as `getOutputFileNames` and `getCommonSourceDirectoryOfConfig` read it. */
const CONFIG = { options: { configFilePath: '/vat-root/tsconfig.json', outDir: '/vat-root/out', rootDir: '/vat-root' }, fileNames: ['/vat-root/a.ts', '/vat-root/c/index.ts'], errors: [] };

/**
 * What each member is driven with, keyed by the member (`internals.<name>` for an internal). Members
 * no facade admits today are here too, so a facade that does admit one is driven rather than excused:
 * `sys`, `createProgram`, `getDefaultLibFilePath` (whose closure reaches `sys`), `createCompilerHost`
 * is deliberately absent, `setTextRange` (writes a node), `getLineAndCharacterOfPosition` (fills a cache).
 */
const CORPUS: Readonly<Record<string, Entry>> = {
  version: call(({ f }) => f['version']),
  ModuleKind: call(({ f }) => f['ModuleKind']),
  createSourceFile: call(({ f, instance }) => f['createSourceFile']('/vat-root/new.ts', 'export const n = 1;\n', { languageVersion: instance.ScriptTarget.Latest }, true)),
  getModeForUsageLocation: call(({ f, instance, tree }) => f['getModeForUsageLocation'](tree.file, tree.literal, NODE16(instance))),
  isExternalModule: call(({ f, tree }) => f['isExternalModule'](tree.file)),
  getJSDocTags: call(({ f, tree }) => f['getJSDocTags'](tree.documented)),
  forEachChild: call(({ f, tree }) => f['forEachChild'](tree.file, (node: ts.Node) => node)),
  isStringLiteralLike: call(({ f, tree }) => f['isStringLiteralLike'](tree.literal)),
  isExternalModuleNameRelative: call(({ f }) => [f['isExternalModuleNameRelative']('./a'), f['isExternalModuleNameRelative']('dep')]),
  resolveTripleslashReference: call(({ f }) => f['resolveTripleslashReference']('b.ts', '/vat-root/a.ts')),
  createModuleResolutionCache: call(({ f, instance }) => f['createModuleResolutionCache']('/vat-root', (name: string) => name, BUNDLER(instance))),
  createTypeReferenceDirectiveResolutionCache: call(({ f, instance }) => f['createTypeReferenceDirectiveResolutionCache']('/vat-root', (name: string) => name, BUNDLER(instance))),
  resolveModuleName: {
    run: ({ f, instance }) => ['./b', 'dep', './c'].map((name) => f['resolveModuleName'](name, '/vat-root/a.ts', BUNDLER(instance), HOST)),
    withoutHost: ({ f, instance }) => f['resolveModuleName']('./b', '/vat-root/a.ts', BUNDLER(instance), undefined),
  },
  resolveTypeReferenceDirective: {
    run: ({ f, instance }) => f['resolveTypeReferenceDirective']('dep', '/vat-root/a.ts', BUNDLER(instance), HOST),
    withoutHost: ({ f, instance }) => f['resolveTypeReferenceDirective']('dep', '/vat-root/a.ts', BUNDLER(instance), undefined),
  },
  getOutputFileNames: call(({ f }) => f['getOutputFileNames'](CONFIG, '/vat-root/a.ts', false)),
  parseJsonText: call(({ f }) => f['parseJsonText']('/vat-root/tsconfig.json', '{"compilerOptions":{"outDir":"out"}}')),
  parseJsonSourceFileConfigFileContent: call(({ f, instance }) => {
    const config = instance.parseJsonText('/vat-root/tsconfig.json', '{"compilerOptions":{"outDir":"out","strict":true},"include":["*.ts"]}');
    return f['parseJsonSourceFileConfigFileContent'](config, HOST, '/vat-root', undefined, '/vat-root/tsconfig.json');
  }),
  'internals.getImpliedNodeFormatForFileWorker': call(({ i, instance }) => i['getImpliedNodeFormatForFileWorker']('/vat-root/a.ts', undefined, HOST, NODE16(instance))),
  'internals.getSetExternalModuleIndicator': call(({ i, instance }) => {
    const file = instance.createSourceFile('/vat-root/m.ts', 'export {};\n', { languageVersion: instance.ScriptTarget.Latest });
    i['getSetExternalModuleIndicator']({})(file);
    return (file as unknown as Loose)['externalModuleIndicator'];
  }),
  'internals.getDefaultResolutionModeForFileWorker': call(({ i, instance, tree }) => i['getDefaultResolutionModeForFileWorker'](tree.file, NODE16(instance))),
  'internals.getEmitScriptTarget': call(({ i }) => i['getEmitScriptTarget']({})),
  'internals.getSupportedExtensions': call(({ i }) => i['getSupportedExtensions']({ allowJs: true })),
  'internals.getSupportedExtensionsWithJsonIfResolveJsonModule': call(({ i }) => i['getSupportedExtensionsWithJsonIfResolveJsonModule']({ resolveJsonModule: true }, [['.ts']])),
  'internals.isDeclarationFileName': call(({ i }) => [i['isDeclarationFileName']('a.d.ts'), i['isDeclarationFileName']('a.ts')]),
  'internals.hasExtension': call(({ i }) => [i['hasExtension']('a.ts'), i['hasExtension']('a')]),
  'internals.fileExtensionIs': call(({ i }) => i['fileExtensionIs']('a.ts', '.ts')),
  'internals.tryParsePatterns': call(({ i }) => i['tryParsePatterns']({ '@x/*': ['y/*'] })),
  'internals.matchPatternOrExact': call(({ i }) => i['matchPatternOrExact'](i['tryParsePatterns']({ '@x/*': ['y/*'] }), '@x/a')),
  'internals.getResolutionDiagnostic': call(({ i }) => i['getResolutionDiagnostic']({}, { extension: '.ts' }, { isDeclarationFile: false })),
  'internals.getAllowJSCompilerOption': call(({ i }) => i['getAllowJSCompilerOption']({ allowJs: true })),
  'internals.resolutionExtensionIsTSOrJson': call(({ i }) => i['resolutionExtensionIsTSOrJson']('.ts')),
  'internals.matchFiles': call(({ i }) => i['matchFiles']('/vat-root', ['.ts'], ['node_modules'], ['**/*'], true, '/vat-root', undefined,
    (path: string) => ENTRIES[path] ?? { files: [], directories: [] }, (path: string) => path)),
  'internals.getCommonSourceDirectoryOfConfig': call(({ i }) => i['getCommonSourceDirectoryOfConfig'](CONFIG, false)),
  'internals.optionDeclarations': call(({ i }) => i['optionDeclarations']),
  'internals.getRootLength': call(({ i }) => ['/a', 'C:/a', '//s/x', 'a'].map((path) => i['getRootLength'](path))),
  'internals.getNormalizedAbsolutePath': call(({ i }) => i['getNormalizedAbsolutePath']('../x', '/vat-root/a')),
  'internals.getRelativePathFromDirectory': call(({ i }) => i['getRelativePathFromDirectory']('/vat-root', '/vat-root/a/b', false)),
  'internals.containsPath': call(({ i }) => i['containsPath']('/vat-root', '/vat-root/a', '/vat-root', false)),
  'internals.combinePaths': call(({ i }) => i['combinePaths']('/vat-root', 'a', '../b')),
  'internals.normalizePath': call(({ i }) => i['normalizePath']('/vat-root/a/../b')),
  // Members no facade admits today.
  sys: call(({ f }) => f['sys']),
  createProgram: call(({ f }) => f['createProgram'](['/vat-root/a.ts'], {})),
  createSolutionBuilderHost: call(({ f }) => f['createSolutionBuilderHost'](undefined)),
  getDefaultLibFilePath: call(({ f }) => f['getDefaultLibFilePath']({})),
  setTextRange: call(({ f, tree }) => f['setTextRange'](tree.documented, { pos: 1, end: 2 })),
  getLineAndCharacterOfPosition: call(({ f, tree }) => f['getLineAndCharacterOfPosition'](tree.file, 40)),
};

/** What a facade failed. */
export type FailureKind = 'not-exercised' | 'trap' | 'threw' | 'mutated' | 'mismatch' | 'no-host';

/** One failure: its kind, the member, and the evidence. */
export interface Failure {
  readonly kind: FailureKind;
  readonly member: string;
  readonly detail: string;
}

/** Every own property, getters read, as one string: cycles by visit number, caches left out. */
export function serialize(value: unknown): string {
  const seen = new Map<object, number>();
  const walk = (node: unknown): unknown => {
    if (typeof node === 'function') return `[Function ${node.name}]`;
    if (typeof node === 'bigint' || typeof node === 'symbol') return String(node);
    if (node === undefined) return '[undefined]';
    if (typeof node !== 'object' || node === null) return node;
    const before = seen.get(node);
    if (before !== undefined) return `[#${before}]`;
    seen.set(node, seen.size);
    if (node instanceof Map) return { map: [...node].map(([key, entry]) => [walk(key), walk(entry)]) };
    if (node instanceof Set) return { set: [...node].map(walk) };
    const fields: Record<string, unknown> = {};
    for (const key of Object.getOwnPropertyNames(node)) {
      if (!CACHE_FIELDS.has(key)) fields[key] = walk(Reflect.get(node, key));
    }
    return fields;
  };
  return JSON.stringify(walk(value));
}

/** @returns The first field at which two serializations differ, for a message */
function firstDifference(before: string, after: string): string {
  let index = 0;
  while (index < before.length && before[index] === after[index]) index += 1;
  return `at ${index}: ${JSON.stringify(before.slice(Math.max(0, index - 40), index + 40))} became ${JSON.stringify(after.slice(Math.max(0, index - 40), index + 40))}`;
}

/** The members a facade offers: its own keys, and its internals' as `internals.<name>`. */
function membersOf(facade: Loose): string[] {
  const keys = Object.keys(facade).filter((key) => key !== 'internals');
  return [...keys, ...Object.keys(facade['internals'] ?? {}).map((key) => `internals.${key}`)];
}

/** What one member did: its serialized output, the tree's serialization after it, or the error. */
type Outcome = { readonly ok: true; readonly output: string; readonly after: string } | { readonly ok: false; readonly error: unknown };

function runMember(facade: Loose, instance: typeof ts, tree: Tree, entry: Entry): Outcome {
  try {
    const output = serialize(entry.run({ f: facade, i: facade['internals'], instance, tree }));
    return { ok: true, output, after: serialize(tree.roots) };
  } catch (error) {
    return { ok: false, error };
  }
}

/**
 * Hold a facade to the conformance claim.
 *
 * @param facade - The facade (or a planted facade) under test
 * @param instance - The trapped module its members were taken from; the harness builds its trees with it
 * @returns Every failure, deduplicated by kind and member; empty when the facade conforms
 */
export function conformanceFailures(facade: object, instance: typeof ts): Failure[] {
  const subject = facade as Loose;
  const failures = new Map<string, Failure>();
  const fail = (kind: FailureKind, member: string, detail: string): void => {
    failures.set(`${kind} ${member}`, { kind, member, detail });
  };
  const shared = buildTree(instance);
  /** The shared tree as the last member left it: a mutation is blamed on the member after which it first shows. */
  let previous = serialize(shared.roots);
  const refusedOnce = (member: string, error: unknown): void => {
    fail(error instanceof SystemTrap ? 'trap' : 'threw', member, String(error));
  };
  for (const member of membersOf(subject)) {
    const entry = CORPUS[member];
    if (entry === undefined) {
      fail('not-exercised', member, 'the corpus has no entry that runs it');
      continue;
    }
    const fresh = buildTree(instance);
    const freshPristine = serialize(fresh.roots);
    const alone = runMember(subject, instance, fresh, entry);
    const together = runMember(subject, instance, shared, entry);
    if (!alone.ok || !together.ok) {
      refusedOnce(member, (alone.ok ? (together as { error: unknown }).error : alone.error));
      continue;
    }
    if (alone.after !== freshPristine) fail('mutated', member, firstDifference(freshPristine, alone.after));
    else if (together.after !== previous) fail('mutated', member, firstDifference(previous, together.after));
    previous = together.after;
    if (alone.output !== together.output) fail('mismatch', member, firstDifference(alone.output, together.output));
    if (entry.withoutHost !== undefined) checkHostRequired(subject, instance, shared, member, entry.withoutHost, fail);
  }
  return [...failures.values()];
}

/** The no-host call must throw the facade's own error naming "host", before TypeScript is called. */
function checkHostRequired(
  facade: Loose, instance: typeof ts, tree: Tree, member: string, withoutHost: (context: Context) => unknown,
  fail: (kind: FailureKind, member: string, detail: string) => void,
): void {
  try {
    withoutHost({ f: facade, i: facade['internals'], instance, tree });
    fail('no-host', member, 'a call with no host returned');
  } catch (error) {
    const named = error instanceof Error && error.name === 'TsFacadeError' && error.message.includes('host') && error.message.includes(member);
    if (!named) fail('no-host', member, `a call with no host threw ${String(error)} instead of the facade's own error naming ${member} and "host"`);
  }
}

/**
 * A facade that admits what `facade` admits and more: for each plant, an object a test hands to
 * {@link conformanceFailures} to see it rejected.
 *
 * @param facade - The real facade
 * @param additions - Extra members, by key (`internals.<name>` for an internal), taken from the trapped instance
 * @returns A plain facade over the same members plus the additions
 */
export function plantedFacade(facade: object, additions: Readonly<Record<string, unknown>>): object {
  const base = facade as Loose;
  const planted: Loose = {};
  for (const key of Object.keys(base)) if (key !== 'internals') planted[key] = base[key];
  const internals: Loose = {};
  for (const key of Object.keys(base['internals'])) internals[key] = base['internals'][key];
  for (const [key, value] of Object.entries(additions)) {
    if (key.startsWith('internals.')) internals[key.slice('internals.'.length)] = value;
    else planted[key] = value;
  }
  planted['internals'] = internals;
  return planted;
}
