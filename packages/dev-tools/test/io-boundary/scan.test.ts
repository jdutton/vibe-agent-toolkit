/**
 * Every form a file can use I/O by, planted in memory, and what the scan reports for it.
 * The real tree is held by the integration tier.
 */

import { createRequire } from 'node:module';

import * as parser from '@typescript-eslint/parser';
import { safePath } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import { Linter } from 'eslint';
import { describe, expect, it, vi } from 'vitest';

import { PROJECT_ROOT } from '../../src/common.js';
import { NETWORK, TEST_SUPPORT_LOAD } from '../../src/io-boundary/io-set.cjs';
import type * as LexicalScope from '../../src/io-boundary/lexical-scope.cjs';
import { rule } from '../../src/io-boundary/only-in-io-files.cjs';
import { inScope, jsxRefusal, publishedBins, type ScopePackage, scanSources, shippedOutOfScope } from '../../src/io-boundary/scan.js';

// The class the scanner itself holds: an import would load the test runner's own copy of the module.
const { Scope } = createRequire(import.meta.url)('../../src/io-boundary/lexical-scope.cjs') as typeof LexicalScope;

const FILE = 'packages/planted/src/a.ts';

const linter = new Linter({ cwd: PROJECT_ROOT });

/** What the lint rule says `file` uses when no file may use anything: the use each message quotes first. */
function lintedUses(body: string, file: string): string[] {
  const messages = linter.verify(body, {
    files: ['**/*.{ts,cts,mts,js,cjs,mjs}'],
    languageOptions: { parser },
    linterOptions: { reportUnusedDisableDirectives: 'off' },
    plugins: { io: { rules: { 'only-in-io-files': rule } } },
    rules: { 'io/only-in-io-files': ['error', { files: [] }] },
  }, { filename: safePath.join(PROJECT_ROOT, file) });
  return messages.map(({ fatal, message }) => (fatal === true ? message : /^`([^`]+)`/.exec(message)?.[1] ?? message));
}

/** `body`'s uses as `<kind> <member>`, in the scan's order. The lint rule must find the same ones. */
function usesIn(body: string, file = FILE): string[] {
  const uses = scanSources(new Map([[file, body]])).uses.map(({ kind, member }) => `${kind} ${member}`);
  expect(lintedUses(body, file).toSorted(compareCodeUnits)).toEqual(uses.toSorted(compareCodeUnits));
  return uses;
}

const SYS = 'package typescript#sys';
const WHOLE = 'package typescript#*';

describe('scanSources: loading a module', () => {
  it.each([
    ['named', "import { readFileSync } from 'node:fs';", ['builtin node:fs#readFileSync']],
    ['named, without node:', "import { readFileSync } from 'fs';", ['builtin node:fs#readFileSync']],
    ['named and renamed', "import { readFileSync as r } from 'node:fs';", ['builtin node:fs#readFileSync']],
    ['two names', "import { readFileSync, writeFileSync } from 'node:fs';", ['builtin node:fs#readFileSync', 'builtin node:fs#writeFileSync']],
    ['a value beside a type', "import { type Stats, lstatSync } from 'node:fs';", ['builtin node:fs#lstatSync']],
    ['namespace', "import * as fs from 'node:fs';", ['builtin node:fs#*']],
    ['deferred namespace', "import defer * as fs from 'node:fs';", ['builtin node:fs#*']],
    ['default', "import fs from 'node:fs';", ['builtin node:fs#*']],
    ['default by name', "import { default as fs } from 'node:fs';", ['builtin node:fs#*']],
    ['bare import', "import 'node:fs';", ['builtin node:fs#*']],
    ['empty import', "import {} from 'node:fs';", ['builtin node:fs#*']],
    ['named re-export', "export { readFileSync as read } from 'node:fs';", ['builtin node:fs#readFileSync']],
    ['star re-export', "export * from 'node:fs';", ['builtin node:fs#*']],
    ['namespace re-export', "export * as fs from 'node:fs';", ['builtin node:fs#*']],
    ['import equals', "import fs = require('node:fs');", ['builtin node:fs#*']],
    ['require', "const { readFileSync } = require('node:fs');", ['builtin node:fs#*']],
    ['module.require', "module.require('node:fs');", ['builtin node:fs#*']],
    ['dynamic import', "const fs = await import('node:fs');", ['builtin node:fs#*']],
    ['dynamic import by template', 'await import(`node:fs`);', ['builtin node:fs#*']],
    ['deferred dynamic import', "await import.defer('node:fs');", ['builtin node:fs#*']],
    ['getBuiltinModule', "process.getBuiltinModule('node:fs');", ['builtin node:fs#*', 'process getBuiltinModule']],
    ['a package', "import { glob } from 'glob';", ['package glob']],
    ['a package subpath', "import x from '@lancedb/lancedb/embedding';", ['package @lancedb/lancedb']],
    ['a package by require', "const { glob } = require('glob');", ['package glob']],
    ['a pure package', "import { z } from 'zod';", []],
    ['a pure built-in', "import path from 'node:path'; path.join('a');", []],
    ['a relative module', "import { x } from './fs.js'; await import('./fs.js');", []],
    ["worker_threads' values and the message port", "import { isMainThread, parentPort, resourceLimits, threadId, workerData } from 'node:worker_threads';", []],
    ['a thread started', "import { threadId, Worker } from 'node:worker_threads';", ['builtin node:worker_threads#Worker']],
    ['a channel by name, or a pair of ports', "import { BroadcastChannel, MessageChannel } from 'node:worker_threads';", ['builtin node:worker_threads#BroadcastChannel', 'builtin node:worker_threads#MessageChannel']],
  ])('%s', (_form, body, expected) => {
    expect(usesIn(body)).toEqual(expected);
  });

  it.each([
    ['import type', "import type { Stats } from 'node:fs'; import type fs from 'node:fs';"],
    ['all names type-only', "import { type Stats, type Dirent } from 'node:fs';"],
    ['export type', "export type { Stats } from 'node:fs'; export { type Dirent } from 'node:fs';"],
    ['type import equals', "import type fs = require('node:fs');"],
    ['type positions', "type A = import('node:fs').Stats; let p: NodeJS.Process; let f: typeof fetch; let q: typeof process.env;"],
    ['an interface and implements', 'interface A extends process.B { fetch: 1 } class C implements process.B {}'],
    ['a comment', "// import fs from 'node:fs'\n/** process.cwd() */"],
  ])('a type is not a use: %s', (_form, body) => {
    expect(usesIn(body)).toEqual([]);
  });

  it('a computed specifier is a load', () => {
    expect(usesIn('await import(where);')).toEqual(['load import()']);
    expect(usesIn('await import(`./${where}.js`);')).toEqual(['load import()']);
    expect(usesIn('require(where);')).toEqual(['load require()']);
    expect(usesIn('process.getBuiltinModule(where);')).toEqual(['load process.getBuiltinModule()', 'process getBuiltinModule']);
  });

  it('module resolution, and a loader handed on, are loads', () => {
    expect(usesIn("import.meta.resolve('x');")).toEqual(['load import.meta.resolve()']);
    expect(usesIn("require.resolve('x');")).toEqual(['load require.resolve()']);
    expect(usesIn('take(require);')).toEqual(['load require()']);
    expect(usesIn("require.call(null, 'node:fs');")).toEqual(['load require()']);
    expect(usesIn('take(import.meta.url, import.meta.dirname);')).toEqual([]);
  });

  it.each([
    ['the published entry', FILE, "import { plantFiles } from '@vibe-agent-toolkit/utils/testing';"],
    ['the published entry, loaded late', FILE, "await import('@vibe-agent-toolkit/utils/testing');"],
    ['a re-export', FILE, "export * from '@vibe-agent-toolkit/utils/testing';"],
    ['a relative file', 'packages/utils/src/a.ts', "import { x } from './testing/plant-files.js';"],
    ['a relative entry', 'packages/utils/src/io/fs/a.ts', "import { x } from '../../testing.js';"],
    ['the older helpers', 'packages/utils/src/a.ts', "const x = require('./test-helpers.js');"],
    ['its built entry, by path', FILE, "import { x } from '../../utils/dist/testing.js';"],
    ['a built file, by path', FILE, "await import('../../utils/dist/testing/plant-files.js');"],
    ['the built older helpers, by path', FILE, "export * from '../../utils/dist/test-helpers.js';"],
  ])("utils' test support is a load, by %s", (_form, file, body) => {
    expect(usesIn(body, file)).toEqual([`load ${TEST_SUPPORT_LOAD}`]);
  });

  it.each([
    ['its types', FILE, "import type { FaultSpec } from '@vibe-agent-toolkit/utils/testing';"],
    ["another package's testing module", 'packages/resources/src/a.ts', "import { x } from './testing/a.js'; import { y } from './testing.js';"],
  ])('not a load of it: %s', (_form, file, body) => {
    expect(usesIn(body, file)).toEqual([]);
  });

  it('follows a require made by createRequire', () => {
    const imported = "import { createRequire } from 'node:module';\n";
    const created = 'builtin node:module#createRequire';
    expect(usesIn(`${imported}const load = createRequire(import.meta.url); load('node:fs'); load.resolve('x');`)).toEqual(['builtin node:fs#*', created]);
    expect(usesIn(`${imported}createRequire(import.meta.url)('glob');`)).toEqual([created, 'package glob']);
    expect(usesIn(`${imported}const load = createRequire(import.meta.url); load(where);`)).toEqual([created, 'load require()']);
    expect(usesIn("import m from 'node:module'; const load = m.createRequire('/'); load('node:fs');")).toEqual(['builtin node:fs#*', created]);
  });
});

describe('scanSources: a module judged member by member', () => {
  it.each([
    ['a pure named import', "import { platform } from 'node:os';", []],
    ['an I/O named import', "import { tmpdir } from 'node:os';", ['builtin node:os#tmpdir']],
    ['members of a default import', "import os from 'node:os'; os.cpus(); os.homedir(); os['tmpdir']();", ['builtin node:os#homedir', 'builtin node:os#tmpdir']],
    ['members of a namespace import', "import * as os from 'node:os'; os.homedir(); os.default.tmpdir();", ['builtin node:os#homedir', 'builtin node:os#tmpdir']],
    ['a destructured namespace', "import * as os from 'node:os'; const { homedir: h } = os;", ['builtin node:os#homedir']],
    ['a namespace handed on', "import * as os from 'node:os'; take(os);", ['builtin node:os#*']],
    ['a namespace exported', "import * as os from 'node:os'; export { os };", ['builtin node:os#*']],
    ['a computed member', "import * as os from 'node:os'; os[which]();", ['builtin node:os#*']],
    ['a star re-export', "export * from 'node:os';", ['builtin node:os#*']],
    ['an awaited import', "(await import('node:os')).homedir(); const os = await import('node:os'); os.cpus();", ['builtin node:os#homedir']],
    ['a promised import', "import('node:os').then((os) => os.homedir());", ['builtin node:os#*']],
    ['a required member', "require('node:os').homedir();", ['builtin node:os#homedir']],
    ['import equals', "import os = require('node:os'); os.homedir();", ['builtin node:os#homedir']],
    ['an entity alias', "import * as os from 'node:os'; import home = os.homedir;", ['builtin node:os#*']],
    ['node:module, pure members', "import { isBuiltin, builtinModules } from 'node:module';", []],
    ['node:module, any other member', "import { register } from 'node:module';", ['builtin node:module#register']],
    ['ts.sys', "import ts from 'typescript'; ts.resolveModuleName(a, b, c, ts.sys);", ['package typescript#sys']],
    ['a config parsed through a host', "import ts from 'typescript'; ts.parseJsonConfigFileContent(a, host, b); ts.parseJsonSourceFileConfigFileContent(a, host, b);", []],
    ['ts.sys as the host of a config parse', "import ts from 'typescript'; ts.parseJsonConfigFileContent(a, ts.sys, b);", [SYS]],
    ['ts.sys as the host of a config source parse', "import ts from 'typescript'; ts.parseJsonSourceFileConfigFileContent(a, ts.sys, b);", [SYS]],
    ['ts.factory', "import ts from 'typescript'; ts.factory.createNull();", []],
  ])('%s', (_form, body, expected) => {
    expect(usesIn(body)).toEqual(expected);
  });
});

describe('scanSources: the type of the whole TypeScript module', () => {
  const HOLDER = 'packages/resources/src/projection/a.ts';
  const TS = "import type ts from '../vendor/typescript.cjs';";

  it.each([
    ['a cast', `${TS} (loaded as typeof ts).sys;`, [WHOLE]],
    ['a cast through unknown', `${TS} const a = loaded as unknown as typeof ts;`, [WHOLE]],
    ['an angle-bracket cast', `${TS} const a = <typeof ts>loaded;`, [WHOLE]],
    ['a cast to more than it', `${TS} const a = loaded as typeof ts & { more: string };`, [WHOLE]],
    ['a type argument', `${TS} const a = widen<typeof ts>(loaded);`, [WHOLE]],
    ['an alias of it', `${TS} type Compiler = typeof ts;`, [WHOLE]],
    ['a field', `${TS} interface Input { readonly typescript?: typeof ts }`, [WHOLE]],
    ['a type predicate', `${TS} function f(a: unknown): a is typeof ts { return true; }`, [WHOLE]],
    ['a cast around globalThis', `${TS} (globalThis as { t: typeof ts }).t;`, [WHOLE]],
    ['a cast around globalThis, by its import', "(globalThis as { t: typeof import('typescript') }).t.sys;", [WHOLE]],
    ['a pick of an I/O member', `${TS} type Host = Pick<typeof ts, 'sys'>;`, [WHOLE]],
    ['its namespace', "import type * as ts from '../vendor/typescript.cjs'; let a: typeof ts.default;", [WHOLE]],
    ['its default by name', "import { type default as compiler } from '../vendor/typescript.cjs'; let a: typeof compiler;", [WHOLE]],
    ['an inline import', "let a: typeof import('../vendor/typescript.cjs');", [WHOLE]],
    ['the built copy', "import type ts from '../../dist/vendor/typescript.cjs'; let a: typeof ts;", [WHOLE]],
    ["the package's type", "import type ts from 'typescript'; let a: typeof ts;", [WHOLE]],
    ['the type of an I/O member', `${TS} const a = loaded as unknown as { sys: typeof ts.sys };`, [SYS]],
    ['the type of an I/O member, inline', "let a: typeof import('../vendor/typescript.cjs').sys;", [SYS]],
    ['the type of a named I/O member', "import type { sys } from '../vendor/typescript.cjs'; let a: typeof sys;", [SYS]],
    // Under another file's name the type could not be told from any other: leaving the file is the use.
    ['a re-export of the imported type', `${TS} export type { ts };`, [WHOLE]],
    ['a re-export of it, renamed and marked by name', `${TS} export { type ts as Compiler };`, [WHOLE]],
    ['its default export', `${TS} export default ts;`, [WHOLE]],
    ['a re-export from the module', "export type { default as Compiler } from '../vendor/typescript.cjs';", [WHOLE]],
    ['a re-export of one of its types', "export type { Node } from '../vendor/typescript.cjs';", [WHOLE]],
    ['a star re-export', "export type * from '../vendor/typescript.cjs';", [WHOLE]],
    ['a namespace re-export', "export type * as Compiler from '../vendor/typescript.cjs';", [WHOLE]],
    ["a type re-export from the package", "export type { default as Compiler } from 'typescript';", [WHOLE]],
    ['an import-equals', "import type ts = require('../vendor/typescript.cjs'); const a = loaded as typeof ts;", [WHOLE]],
    ['an import-equals of the package', "import ts = require('typescript'); const a = loaded as typeof ts;", [WHOLE]],
    ['an import-equals of the package, re-exported', "import ts = require('typescript'); export type { ts };", [WHOLE]],
    ['an import-equals of the package, of its type', "import type ts = require('typescript'); const a = loaded as typeof ts;", [WHOLE]],
  ])('reports %s', (_form, body, expected) => {
    expect(usesIn(`${body} export {};`, HOLDER)).toEqual(expected);
  });

  it.each([
    'typescript/lib/typescript.js',
    'typescript/lib/typescript',
    '../vendor/typescript.d.cts',
    '../../dist/vendor/typescript.d.cts',
  ])('knows TypeScript by the specifier %s', (specifier) => {
    const imported = `import type ts from '${specifier}';`;
    const found = {
      cast: `${imported} const a = loaded as typeof ts; export {};`,
      inline: `let a: typeof import('${specifier}'); export {};`,
      reExport: `${imported} export type { ts };`,
      reExportFrom: `export type { default as Compiler } from '${specifier}';`,
      importEquals: `import type ts = require('${specifier}'); export {};`,
      nodeTypes: `${imported} export function f(a: ts.Node): ts.SyntaxKind { return a.kind; }`,
    };
    expect(Object.fromEntries(Object.entries(found).map(([form, body]) => [form, usesIn(body, HOLDER)])))
      .toEqual({ cast: [WHOLE], inline: [WHOLE], reExport: [WHOLE], reExportFrom: [WHOLE], importEquals: [WHOLE], nodeTypes: [] });
  });

  it.each([
    ['the narrowed type', "import type { VendoredTypeScript } from '../vendored-typescript.js'; function f(a: VendoredTypeScript) { a.version; }"],
    ['its other types', `${TS} let a: ts.Node; let b: typeof ts.createSourceFile; let c: import('../vendor/typescript.cjs').Node;`],
    ['a local of that name', `${TS} function f(ts: string) { let a: typeof ts; }`],
    ['an import of it for its node types', `${TS} export function f(a: ts.Node): ts.SyntaxKind { return a.kind; }`],
    ["another module's type", "import type ts from './typescript.js'; let a: typeof ts;"],
    ["another package's type", "import type ts from 'typescript-eslint'; export type { ts }; let a: typeof ts;"],
    ["a re-export of another module's type", "import type ts from './typescript.js'; export type { ts }; export type { default as b } from './typescript.js';"],
  ])('is no use: %s', (_form, body) => {
    expect(usesIn(`${body} export {};`, HOLDER)).toEqual([]);
  });

  it('is no use in the module that narrows it', () => {
    const narrows = "import type ts from './vendor/typescript.cjs'; export type VendoredTypeScript = Omit<typeof ts, 'sys'>;";
    expect(usesIn(narrows, 'packages/resources/src/vendored-typescript.ts')).toEqual([]);
    expect(usesIn(narrows, 'packages/resources/src/other.ts')).toEqual([WHOLE]);
  });

  describe('in the module that publishes it to maps', () => {
    const PUBLISHER = 'packages/vibe-agent-toolkit/src/authoring.ts';
    const BESIDE = 'packages/vibe-agent-toolkit/src/testing.ts';
    const takes = "import type * as ts from 'typescript';";
    const publishes = `${takes} export type { ts }; export type TsApi = Readonly<Pick<typeof ts, 'SyntaxKind' | 'NodeFlags'>> & { readonly [K in keyof typeof ts as K extends \`is\${string}\` ? (typeof ts)[K] extends () => boolean ? K : never : never]: (typeof ts)[K] };`;

    it('is no use where that module takes it, publishes it as `ts` and narrows it to `TsApi`, and is one in any other file', () => {
      expect(usesIn(publishes, PUBLISHER)).toEqual([]);
      expect(usesIn(publishes, BESIDE)).toEqual([WHOLE]);
    });

    it.each([
      ['a cast', 'export function read(given: unknown, p: string) { return (given as typeof ts).sys.readFile(p); }', WHOLE],
      ['another type', 'export type Whole = typeof ts;', WHOLE],
      ['another name', 'export type { ts as whole };', WHOLE],
      ['another name for the module', "export type * as whole from 'typescript';", WHOLE],
      ['no name', "export type * from 'typescript';", WHOLE],
      ['its I/O member', 'export type Sys = typeof ts.sys;', SYS],
    ])('is a use there in %s', (_form, body, use) => {
      expect(usesIn(`${publishes} ${body}`, PUBLISHER)).toEqual([use]);
    });

    it.each([
      ['`TsApi` is all of it', 'export type TsApi = typeof ts;', WHOLE],
      ['`TsApi` is all of it, in brackets', 'export type TsApi = (typeof ts);', WHOLE],
      ['`TsApi` is all of it, read-only', 'export type TsApi = Readonly<typeof ts>;', WHOLE],
      ['`TsApi` is all of it and more', 'export type TsApi = typeof ts & {};', WHOLE],
      ['`TsApi` holds it', 'export type TsApi = { all: typeof ts };', WHOLE],
      ['`TsApi` picks its I/O member', "export type TsApi = Pick<typeof ts, 'SyntaxKind' | 'sys'>;", WHOLE],
      ['`TsApi` picks the member that is all of it', "export type TsApi = Pick<typeof ts, 'SyntaxKind' | 'default'>;", WHOLE],
      ['`TsApi` picks a member no map is given', "export type TsApi = Pick<typeof ts, 'SyntaxKind' | 'factory'>;", WHOLE],
      ['`TsApi` picks by an imported `Pick`', "import type { Pick } from './pick.js'; export type TsApi = Pick<typeof ts, 'SyntaxKind'>;", WHOLE],
      ['`TsApi` picks by a global `Pick` of its own', "declare global { type Pick<T, _K> = T; } export type TsApi = Pick<typeof ts, 'SyntaxKind'>;", WHOLE],
      ['`TsApi` picks what another type names', "export type TsApi = Pick<typeof ts, Names>; type Names = 'sys';", WHOLE],
      ['`TsApi` picks from more than it', "export type TsApi = Pick<{ all: typeof ts }, 'all'>;", WHOLE],
      ['`TsApi` picks by a `Pick` of its own', "type Pick<T, _K> = T; export type TsApi = Pick<typeof ts, 'SyntaxKind'>;", WHOLE],
      ['`TsApi` has its I/O member', 'export type TsApi = { sys: typeof ts.sys };', SYS],
      ['`TsApi` has its I/O member by index', "export type TsApi = { sys: (typeof ts)['sys'] };", WHOLE],
      ['`TsApi` has every member', 'export type TsApi = { [K in keyof typeof ts]: (typeof ts)[K] };', WHOLE],
      ['`TsApi` has every member but the tests', 'export type TsApi = { [K in keyof typeof ts as K extends `is${string}` ? never : K]: (typeof ts)[K] };', WHOLE],
      ['`TsApi` has every member under another start', 'export type TsApi = { [K in keyof typeof ts as K extends `s${string}` ? K : never]: (typeof ts)[K] };', WHOLE],
      ['`TsApi` has every member under a test\'s name', 'export type TsApi = { [K in keyof typeof ts as K extends `is${string}` ? K : never]: (typeof ts)[keyof typeof ts] };', WHOLE],
      ['`TsApi` holds it under a test\'s name', 'export type TsApi = { [K in keyof typeof ts as K extends `is${string}` ? K : never]: typeof ts };', WHOLE],
      ['`TsApi` has a member of another key by that name', 'export type TsApi = { [K in keyof typeof ts as K extends `is${string}` ? K : never]: { [K in "sys"]: (typeof ts)[K] } };', WHOLE],
      ['`TsApi` is not exported', "type TsApi = Pick<typeof ts, 'SyntaxKind'>;", WHOLE],
      ['`TsApi` is a type of a function\'s', "export function f(given: unknown) { type TsApi = { all: typeof ts }; return (given as TsApi).all.sys.readFile('a'); }", WHOLE],
    ])('is a use there where %s', (_form, body, use) => {
      expect(usesIn(`${takes} ${body}`, PUBLISHER)).toEqual([use]);
    });

    it.each(['./authoring', './authoring.ts', '../dist/authoring.js', '../dist/authoring.d.ts', '../dist/authoring'])('is seen in a file that takes it by `%s`', (specifier) => {
      expect(usesIn(`import type { ts } from '${specifier}'; const a = loaded as typeof ts;`, BESIDE)).toEqual([WHOLE]);
    });

    it('is a use where a type of that module gives it to another', () => {
      const uses = scanSources(new Map([
        [PUBLISHER, `${publishes} export type Whole = typeof ts;`],
        [BESIDE, "import type { Whole } from './authoring.js'; export const read = (x: object) => (x as unknown as Whole).sys.readFile('a');"],
      ])).uses;
      expect(uses.map(({ file, member }) => [file, member])).toEqual([[PUBLISHER, 'typescript#*']]);
    });

    it.each([
      ['a file that takes it from there', "import type { ts } from './authoring.js'; const a = loaded as typeof ts;", [WHOLE]],
      ['its I/O member taken from there by name', "import type { ts } from 'vibe-agent-toolkit/authoring'; const a = loaded as { sys: typeof ts.sys }; let b: ts.Node;", [SYS]],
      ['a re-export of it', "export type { ts } from './authoring.js';", [WHOLE]],
      ['a star re-export of types', "export type * from './authoring.js';", [WHOLE]],
      ['a star re-export', "export * from './authoring.js';", [WHOLE]],
      ['a star re-export by the package\'s name', "export type * from 'vibe-agent-toolkit/authoring';", [WHOLE]],
      ['a star re-export of TypeScript', "export type * from 'typescript';", [WHOLE]],
      ['no other name of it', "export type { MapInput } from './authoring.js'; import { defineMap, type TsApi } from './authoring.js';", []],
    ])('is seen in %s', (_form, body, uses) => {
      expect(usesIn(body, BESIDE)).toEqual(uses);
    });
  });
});

describe('scanSources: process', () => {
  it.each([
    ['an I/O member', 'process.cwd();', ['process cwd']],
    ['standard input', "process.stdin.on('data', take);", ['process stdin']],
    ['a pure member', "process.exit(1); process.stdout.write('x');", []],
    ['a member nobody has classified', "process.loadEnvFile('.env');", ['process loadEnvFile']],
    ['bracket access', "process['cwd']();", ['process cwd']],
    ['optional chaining', 'process?.cwd?.();', ['process cwd']],
    ['parentheses and !', '(process)!.cwd();', ['process cwd']],
    ['globalThis.process', "globalThis.process.cwd(); globalThis['process'].chdir('/'); global.process.umask();", ['process chdir', 'process cwd', 'process umask']],
    ['a member destructured', 'const { cwd, exit, env: { HOME } } = process;', ['process cwd', 'process env:HOME']],
    ['a rest destructured', 'const { exit, ...rest } = process;', ['value process']],
    ['a destructured parameter default', 'function f({ cwd } = process) {}', ['process cwd']],
    ['node:process, default', "import p from 'node:process'; p.cwd(); p.exit();", ['process cwd']],
    ['node:process, named', "import { cwd as here, env, exit } from 'node:process'; env.HOME;", ['process cwd', 'process env:HOME']],
    ['node:process, required', "require('process').cwd();", ['process cwd']],
    ['node:process, re-exported', "export { env, cwd } from 'node:process';", ['process cwd', 'process env']],
    ['a type test', "typeof process === 'undefined';", []],
  ])('%s', (_form, body, expected) => {
    expect(usesIn(body)).toEqual(expected);
  });

  it.each([
    ['a literal read', 'process.env.HOME;', ['process env:HOME']],
    ['a bracket read', "process.env['HOME']; process.env?.[`USER`];", ['process env:HOME', 'process env:USER']],
    ['a destructured read', 'const { HOME, USER: user } = process.env;', ['process env:HOME', 'process env:USER']],
    ['a write', "process.env['X'] = '1'; (process.env.Y) = '2'; process.env.Z! = '3';", ['process env=:X', 'process env=:Y', 'process env=:Z']],
    ['a delete', "delete process.env['X'];", ['process env=:X']],
    ['a read and write', "process.env.X ??= '1';", ['process env:X', 'process env=:X']],
    ['a write whose value is read', 'process.env.X = process.env.Y;', ['process env:Y', 'process env=:X']],
    ['a computed name', 'process.env[name];', ['process env']],
    ['the whole object', 'const all = { ...process.env };', ['process env']],
    ['the whole object, destructured', 'const { env } = process;', ['process env']],
    ['a cast', '(process.env as Vars).HOME;', ['process env']],
  ])('env: %s', (_form, body, expected) => {
    expect(usesIn(body)).toEqual(expected);
  });
});

describe('scanSources: globals and whole objects', () => {
  it.each([
    ['fetch', "await fetch('https://example.com');", ['global fetch']],
    ['fetch as a value', 'take(fetch); const o = { fetch };', ['global fetch']],
    ['a constructor', "new WebSocket('wss://example.com');", ['global WebSocket']],
    ['globalThis.fetch', 'globalThis.fetch(u);', ['global fetch']],
    ["globalThis['fetch']", "globalThis['fetch'](u); globalThis?.EventSource;", ['global EventSource', 'global fetch']],
    ['fetch destructured', 'const { fetch: get } = globalThis;', ['global fetch']],
    ['a property called fetch', 'client.fetch(u); const o = { fetch: 1 }; class C { fetch() {} }', []],
    ['another global', 'globalThis.structuredClone(x);', []],
    ["the host runtime's own API", "Bun.file('x').text(); globalThis.Bun.spawnSync(['ls']);", ['global Bun']],
    ['a test for the runtime', "typeof Bun === 'undefined';", []],
    ['a channel to other threads', "new BroadcastChannel('x');", ['global BroadcastChannel']],
    ['process assigned', 'const p = process;', ['value process']],
    ['process passed', 'take(process);', ['value process']],
    ['process defaulted', 'function f(host = process) {}', ['value process']],
    ['process cast', '(process as Host).cwd();', ['value process']],
    ['process in a shorthand', 'take({ process });', ['value process']],
    ['process by a computed member', 'process[name]();', ['value process']],
    ['globalThis cast, for a name that does no I/O', '(globalThis as { gc?: unknown }).gc; (globalThis as unknown as Held).mark = 1;', []],
    ['globalThis cast, for an I/O name', '(globalThis as Held).fetch(u); (globalThis as Held).process.cwd();', ['global fetch', 'process cwd']],
    ['globalThis assigned an I/O name', '(globalThis as Held).fetch = stub; globalThis.process = other;', ['global fetch', 'value process']],
    ['a symbol of its own', "const KEY = Symbol.for('vat.x'); (globalThis as Held)[KEY] ??= 1; globalThis[KEY] = 2;", []],
    ["a symbol of someone else's", "const KEY = Symbol.for('undici.globalDispatcher.1'); (globalThis as Held)[KEY];", ['value globalThis']],
    ['a symbol made otherwise', 'const KEY = Symbol.for(name); globalThis[KEY];', ['value globalThis']],
    ['a symbol from a Symbol of its own', "function f(Symbol) { const KEY = Symbol.for('vat.x'); return globalThis[KEY]; }", ['value globalThis']],
    ['a symbol that can change', "let KEY = Symbol.for('vat.x'); globalThis[KEY];", ['value globalThis']],
    ['a string constant', "const KEY = 'fetch'; globalThis[KEY];", ['value globalThis']],
    ['a cast globalThis held or handed on', 'const held = globalThis as Held; take(globalThis as Held);', ['value globalThis']],
    ['a cast globalThis taken apart', 'const { gc } = globalThis as Held;', ['value globalThis']],
    ['globalThis passed', "Reflect.get(globalThis, 'fetch');", ['value globalThis']],
    ['extends', 'class A extends process.Base {}', ['process Base']],
    ['a parameter decorator', 'class A { constructor(@inject(fetch) a) {} }', ['global fetch']],
  ])('%s', (_form, body, expected) => {
    expect(usesIn(body)).toEqual(expected);
  });
});

describe('scanSources: the network', () => {
  it.each(NETWORK.builtins.flatMap((name) => [[name, name], [`node:${name}`, name]] as const))('reports the module %s', (specifier, name) => {
    expect(usesIn(`import * as taken from '${specifier}';`)).toEqual([`builtin node:${name}#*`]);
    expect(usesIn(`await import('${specifier}'); require('${specifier}');`)).toEqual([`builtin node:${name}#*`]);
    expect(usesIn(`import type { A } from '${specifier}'; import { type B } from '${specifier}';`)).toEqual([]);
  });

  it.each(NETWORK.globals)('reports the global %s, bare, as a member and destructured', (name) => {
    const uses = [`global ${name}`];
    expect(usesIn(`take(${name});`)).toEqual(uses);
    expect(usesIn(`globalThis.${name};`)).toEqual(uses);
    expect(usesIn(`const { ${name}: taken } = globalThis;`)).toEqual(uses);
    expect(usesIn(`function f(${name}) { ${name}(); }`)).toEqual([]);
  });

  it.each(NETWORK.packages)('refuses the package %s, whether or not anything here depends on it', (name) => {
    expect(usesIn(`import { taken } from '${name}';`)).toEqual([`package ${name}`]);
  });

});

describe('scanSources: a local name is not the global', () => {
  it.each([
    ['a const', 'const process = make(); process.cwd();'],
    ['a parameter', 'const f = (process) => process.cwd();'],
    ['a destructured parameter', 'function f({ fetch, a: [process] }) { fetch(process.cwd()); }'],
    ['an import', "import { process } from './p.js'; process.cwd();"],
    ['a function', 'function fetch() {} fetch();'],
    ['a function used before it is declared', 'fetch(); function fetch() {}'],
    ['a hoisted var', 'function f() { process.cwd(); if (a) { var process = make(); } }'],
    ['a loop variable', 'for (const process of list) process.kill();'],
    ['a caught error', 'try { a(); } catch (process) { process.kill(); }'],
    ['a class', 'const a = class fetch { x = fetch; };'],
    ['a function called require', "function require(name) {} require('node:fs');"],
  ])('%s', (_form, body) => {
    expect(usesIn(body)).toEqual([]);
  });

  it('only where it is in scope: the same file still reaches the global elsewhere', () => {
    expect(usesIn('function f(process) { process.cwd(); }\nprocess.chdir(x);')).toEqual(['process chdir']);
    expect(usesIn('{ const fetch = make(); }\nfetch(x);')).toEqual(['global fetch']);
  });

  it('an ambient declaration declares the global, not a local', () => {
    expect(usesIn('declare const process: Host; process.cwd();')).toEqual(['process cwd']);
  });
});

describe('scanSources: what it reports', () => {
  it('reports a use once per file, at its first line, sorted by file, kind and member', () => {
    const { uses } = scanSources(
      new Map([
        ['packages/planted/src/b.ts', 'process.cwd();'],
        [FILE, "import { statSync } from 'node:fs';\nprocess.cwd();\nfetch(process.cwd());"],
      ]),
    );
    expect(uses).toEqual([
      { file: FILE, kind: 'builtin', member: 'node:fs#statSync', line: 1 },
      { file: FILE, kind: 'global', member: 'fetch', line: 3 },
      { file: FILE, kind: 'process', member: 'cwd', line: 2 },
      { file: 'packages/planted/src/b.ts', kind: 'process', member: 'cwd', line: 1 },
    ]);
  });

  it('lists every non-relative module loaded at run time, however it is loaded', () => {
    const body = "import a from 'a'; import type t from 't'; export * from 'b/sub'; import c = require('c'); require('d'); import('node:path'); import './x.js'; process.getBuiltinModule('e');";
    expect([...scanSources(new Map([[FILE, body]])).specifiers]).toEqual([
      ['a', FILE], ['b/sub', FILE], ['c', FILE], ['d', FILE], ['node:path', FILE], ['e', FILE],
    ]);
  });

  it('reports the files that may use the I/O set like any other: IO_FILES is what lets them', () => {
    const file = 'packages/utils/src/io/process/primitives.ts';
    const { uses, specifiers } = scanSources(new Map([[file, "import which from 'which';"]]));
    expect(uses).toEqual([{ file, kind: 'package', member: 'which', line: 1 }]);
    expect([...specifiers.keys()]).toEqual(['which']);
  });
});

describe('scanSources: cost', () => {
  // Asking a chain's base again at every link doubles the work per link. The count is of names looked
  // up, so a regression fails on it; at this many links it is still quick enough to finish.
  it('a long call chain costs a fixed number of looks per link', () => {
    const links = 16;
    const lookup = vi.spyOn(Scope.prototype, 'lookup');
    try {
      expect(usesIn(`z${'.optional()'.repeat(links)}; process.cwd();`)).toEqual(['process cwd']);
      expect(lookup.mock.calls.length).toBeGreaterThan(0);
      expect(lookup.mock.calls.length).toBeLessThan(links * 8);
    } finally {
      lookup.mockRestore();
    }
  });
});

describe('the scan scope', () => {
  const packages: ScopePackage[] = [
    { dir: 'planted', isPrivate: false, manifest: { bin: { a: './bin/a', b: 'dist/b.js' } } },
    { dir: 'single', isPrivate: false, manifest: { bin: './bin/single' } },
    { dir: 'utils', isPrivate: false, manifest: {} },
    { dir: 'tools', isPrivate: true, manifest: { bin: './bin/tools' } },
    { dir: 'resource-compiler', isPrivate: false, manifest: {} },
  ];

  it('takes a published package bin that is not build output', () => {
    expect(publishedBins(packages)).toEqual(['packages/planted/bin/a', 'packages/single/bin/single']);
  });

  it('refuses a JSX source of a published package, which it cannot read, instead of skipping it', () => {
    expect(jsxRefusal(['packages/tools/src/a.tsx', 'packages/planted/test/a.tsx'], packages)).toBeUndefined();
    expect(jsxRefusal(['packages/tools/src/a.tsx', 'packages/planted/src/a.tsx', 'packages/planted/src/deep/b.jsx'], packages)).toBe(
      'io-boundary: the scan does not read JSX, so these would ship unchecked: packages/planted/src/a.tsx, packages/planted/src/deep/b.jsx; teach scan.ts and typescript-ast.cjs to read them',
    );
  });

  it('red: a script a manifest ships as written that no scope takes', () => {
    const manifest = { files: ['dist', 'src', 'extra.js', 'lib/', '!lib/left-out.js'], bin: './bin/a.js' };
    const files = ['dist/a.js', 'src/a.ts', 'bin/a.js', 'extra.js', 'lib/deep/b.cjs', 'lib/c.d.ts', 'lib/data.json', 'lib/left-out.js', 'test/a.ts'].map((file) => `packages/planted/${file}`);
    const missed = ['packages/planted/extra.js', 'packages/planted/lib/deep/b.cjs'];
    expect(shippedOutOfScope(files, [{ dir: 'planted', isPrivate: false, manifest }])).toEqual(missed);
    expect(shippedOutOfScope(files, [{ dir: 'planted', isPrivate: true, manifest }])).toEqual([]);
    // With no `files`, npm ships the whole directory.
    expect(shippedOutOfScope(files, [{ dir: 'planted', isPrivate: false, manifest: {} }])).toEqual(expect.arrayContaining([...missed, 'packages/planted/test/a.ts']));
  });

  it.each([
    ['packages/planted/src/a.ts', true],
    ['packages/planted/src/deep/a.cts', true],
    ['packages/planted/src/a.mts', true],
    ['packages/planted/src/a.js', true],
    ['packages/planted/bin/a', true],
    ['packages/planted/bin/other', false],
    ['packages/planted/src/types/a.d.ts', false],
    ['packages/planted/src/types/a.d.cts', false],
    ['packages/planted/src/a.json', false],
    ['packages/planted/test/a.test.ts', false],
    ['packages/tools/src/a.ts', false],
    ['packages/tools/bin/tools', false],
    ['packages/unknown/src/a.ts', false],
    ['packages/utils/src/io/fs/primitives.ts', true],
    ['packages/utils/src/testing.ts', false],
    ['packages/utils/src/testing/plant-files.ts', false],
    ['packages/utils/src/test-helpers.ts', false],
    ['packages/planted/src/testing.ts', true],
    ['packages/utils/eslint/rules/a.cjs', true],
    ['packages/utils/eslint/index.cjs', true],
    ['packages/utils/eslint/index.d.cts', false],
    ['packages/utils/test/eslint/a.ts', false],
    ['packages/planted/eslint/a.cjs', false],
    ['packages/resource-compiler/language-service.js', true],
    ['packages/resource-compiler/other.js', false],
  ])('%s: %s', (file, expected) => {
    expect(inScope(file, packages)).toBe(expected);
  });
});
