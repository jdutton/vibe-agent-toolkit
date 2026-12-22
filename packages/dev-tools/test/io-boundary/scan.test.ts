/**
 * Every form a file can use I/O by, planted in memory, and what the scan reports for it.
 * The real tree is held by the integration tier.
 */

import { describe, expect, it, vi } from 'vitest';

import { TEST_SUPPORT_LOAD } from '../../src/io-boundary/io-set.js';
import { Scope } from '../../src/io-boundary/lexical-scope.js';
import { inScope, jsxRefusal, publishedBins, type ScopePackage, scanSources } from '../../src/io-boundary/scan.js';

const FILE = 'packages/planted/src/a.ts';

/** `body`'s uses as `<kind> <member>`, in the scan's order. */
function usesIn(body: string, file = FILE): string[] {
  return scanSources(new Map([[file, body]])).uses.map(({ kind, member }) => `${kind} ${member}`);
}

const SYS = 'package typescript#sys';
const WHOLE = 'package typescript#*';

const HOLDER_FILE = 'packages/resources/src/projection/a.ts';
const TYPES = 'packages/resources/src/projection/types.ts';
const HELPER = 'packages/resources/src/projection/helper.ts';
const TS = "import type ts from '../vendor/typescript.cjs';\n";
const LOADED = `${TS}import { loadVendoredTypeScript } from '../vendored-typescript.js';\nconst loaded = await loadVendoredTypeScript();\n`;
const OTHERS = {
  [TYPES]: `${TS}export type Compiler = typeof ts;\nexport interface Input { readonly typescript?: typeof ts; readonly name: string }\n`,
  [HELPER]: `${TS}export function pure(typescript: typeof ts) { return typescript.version; }\nexport function loose(typescript: unknown) { return typescript; }\nexport class Rows { constructor(typescript: typeof ts, name: string) {} }\nexport async function again(): Promise<typeof ts> { return await other(); }\n`,
  'packages/resources/src/projection/barrel.ts': "export { pure as passed, Rows } from './helper.js';\nexport type { Compiler } from './types.js';\nexport * from './helper.js';\n",
};

/** The uses of `body` beside the other planted files, which have none. */
function usesBeside(body: string): string[] {
  const { uses } = scanSources(new Map(Object.entries({ ...OTHERS, [HOLDER_FILE]: body })));
  expect(uses.filter(({ file }) => file !== HOLDER_FILE)).toEqual([]);
  return uses.map(({ kind, member }) => `${kind} ${member}`);
}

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
    ['a package by require', "const { OpenAI } = require('openai');", ['package openai']],
    ['a pure package', "import { z } from 'zod';", []],
    ['a pure built-in', "import path from 'node:path'; path.join('a');", []],
    ['a relative module', "import { x } from './fs.js'; await import('./fs.js');", []],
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

describe('scanSources: the vendored TypeScript', () => {
  const RESOURCES_FILE = 'packages/resources/src/projection/a.ts';
  const VENDORED = "import ts from '../vendor/typescript.cjs';";
  const LOADER = "import { loadVendoredTypeScript } from '../vendored-typescript.js';";
  const LOADED = `${LOADER} const ts = await loadVendoredTypeScript();`;

  it.each([
    ['a member of the import', `${VENDORED} ts.sys.readFile(a);`, [SYS]],
    ['a named import', "import { sys } from '../vendor/typescript.cjs';", [SYS]],
    ['a named re-export', "export { sys as host } from '../vendor/typescript.cjs';", [SYS]],
    ['a namespace import', "import * as ts from '../vendor/typescript.cjs'; ts.default.sys;", [SYS]],
    ['import equals', "import ts = require('../vendor/typescript.cjs'); ts.sys;", [SYS]],
    ['a dynamic import', "(await import('../vendor/typescript.cjs')).default.sys;", [SYS]],
    ['a made require', "import { createRequire } from 'node:module'; createRequire(import.meta.url)('../vendor/typescript.cjs').sys;", ['builtin node:module#createRequire', SYS]],
    ['the built copy', "import ts from '../../dist/vendor/typescript.cjs'; ts.sys;", [SYS]],
    ["a member of the loader's result", `${LOADED} ts.sys;`, [SYS]],
    ['a member read where it is loaded', `${LOADER} (await loadVendoredTypeScript()).sys;`, [SYS]],
    ['the loader renamed', "import { loadVendoredTypeScript as load } from '../vendored-typescript.js'; (await load()).sys;", [SYS]],
    ['the loader off its namespace', "import * as loader from '../vendored-typescript.js'; (await loader.loadVendoredTypeScript()).sys;", [SYS]],
    ['the loader imported late', "const { sys } = await (await import('../vendored-typescript.js')).loadVendoredTypeScript(); export {};", [SYS]],
    ['a destructuring of the import', `${VENDORED} const { sys: host, createSourceFile } = ts;`, [SYS]],
    ["a destructuring of the loader's result", `${LOADER} const { sys } = await loadVendoredTypeScript();`, [SYS]],
    ['an alias', `${LOADED} const other = ts; other.sys;`, [SYS]],
    ['element access', `${LOADED} ts['sys'];`, [SYS]],
    ['optional chaining and !', `${LOADED} ts!?.sys;`, [SYS]],
    ['a promise of it kept', `${LOADER} const loading = loadVendoredTypeScript(); (await loading).sys;`, [SYS]],
    ['what is built on sys', `${LOADED} ts.createProgram(a, b); ts.readConfigFile(a, b);`, ['package typescript#createProgram', 'package typescript#readConfigFile']],
  ])('reports %s', (_form, body, expected) => {
    expect(usesIn(body, RESOURCES_FILE)).toEqual(expected);
  });

  it.each([
    ['a computed member', `${LOADED} ts[name];`],
    ['a cast', `${LOADED} (ts as unknown as Host).sys;`],
    ['the module handed on', `${LOADED} take(ts);`],
    ['a promise of it', `${LOADER} loadVendoredTypeScript().then((ts) => ts.sys);`],
    ['the loader handed on', `${LOADER} take(loadVendoredTypeScript);`],
    ['the loader called through a member', `${LOADER} (await loadVendoredTypeScript.call(null)).sys;`],
    ['the loader re-exported', "export { loadVendoredTypeScript } from '../vendored-typescript.js';"],
    ['the loader module re-exported', "export * from '../vendored-typescript.js';"],
  ])('reports the whole module for %s', (_form, body) => {
    expect(usesIn(body, RESOURCES_FILE)).toEqual([WHOLE]);
  });

  it.each([
    ['pure members', `${VENDORED} ts.createSourceFile(a, b, c); const { createSourceFile } = ts; ts['forEachChild'](a, b);`],
    ["pure members of the loader's result", `${LOADED} ts.createSourceFile(a, b, c); const { SyntaxKind } = ts;`],
    ['a named pure import', "import { createSourceFile } from '../vendor/typescript.cjs';"],
    ['its types', "import type ts from '../vendor/typescript.cjs'; let a: typeof ts.sys;"],
    ["the loader module's other exports", "import { vendoredTypeScriptVersion } from '../vendored-typescript.js'; take(vendoredTypeScriptVersion);"],
    ['a local of that name', 'function loadVendoredTypeScript() {} (await loadVendoredTypeScript()).sys;'],
  ])('is no use: %s', (_form, body) => {
    expect(usesIn(body, RESOURCES_FILE)).toEqual([]);
  });

  it("another package's file of the same name is not it", () => {
    expect(usesIn(`${VENDORED} ts.sys; ${LOADER} (await loadVendoredTypeScript()).sys;`, 'packages/planted/src/projection/a.ts')).toEqual([]);
  });

  it('lists no package for it: the file is VAT\'s own', () => {
    expect([...scanSources(new Map([[RESOURCES_FILE, `${VENDORED} ${LOADED}`]])).specifiers]).toEqual([]);
  });
});

describe('scanSources: the vendored TypeScript, by annotation', () => {
  it.each([
    ['a parameter', `${TS}function f(typescript: typeof ts) { typescript.sys; }`],
    ['an arrow parameter', `${TS}const f = (typescript: typeof ts) => typescript.sys;`],
    ['an optional parameter, by element access', `${TS}function f(typescript?: typeof ts) { typescript?.['sys']; }`],
    ['a parameter destructured', `${TS}function f({ sys }: typeof ts) {}`],
    ['a variable', `${TS}const a: typeof ts = make(); a.sys;`],
    ['a let that may be undefined', `${TS}let a: typeof ts | undefined; a?.sys;`],
    ['an inline import type', "function f(a: typeof import('../vendor/typescript.cjs')) { a.sys; }"],
    ["the typescript package's type", "import type ts from 'typescript'; function f(a: typeof ts) { a.sys; }"],
    ['an alias', `${TS}type Compiler = typeof ts; function f(a: Compiler) { a.sys; }`],
    ['an imported alias', "import type { Compiler } from './types.js'; function f(a: Compiler) { a.sys; }"],
    ['an alias through a barrel', "import type { Compiler } from './barrel.js'; function f(a: Compiler) { a.sys; }"],
    ['Readonly and Partial', `${TS}function f(a: Readonly<Partial<typeof ts>>) { a.sys; }`],
    ['an intersection', `${TS}function f(a: typeof ts & { readonly more: string }) { a.sys; }`],
    ['a promise', `${TS}async function f(a: Promise<typeof ts>) { (await a).sys; }`],
    ['an interface member', "import type { Input } from './types.js'; function f(input: Input) { input.typescript?.sys; }"],
    ['an interface member under a new name', "import type { Input } from './types.js'; function f(input: Input) { const a = input.typescript; a.sys; }"],
    ['a member or the loader', `${LOADED}import type { Input } from './types.js'; async function f(input: Input) { const a = input.typescript ?? await loadVendoredTypeScript(); a.sys; }`],
    ['a type literal member', `${TS}function f(input: { ts: typeof ts }) { input.ts.sys; }`],
    ['a public field', `${TS}class A { compiler: typeof ts; f() { this.compiler.sys; } }`],
    ['a parameter property', `${TS}class A { constructor(private readonly compiler: typeof ts) {} f() { this.compiler.sys; } }`],
    ['a cast to it', `${TS}const a = make() as unknown as typeof ts; a.sys;`],
    ['what an annotated function returns', `${TS}function f(): typeof ts { return make(); } f().sys;`],
    ['what an annotated async function returns', "import { again } from './helper.js'; (await again()).sys;"],
    ['the shape of a row collector', `${TS}export class Rows {
      readonly #typescript: typeof ts;
      constructor(typescript: typeof ts) { this.#typescript = typescript; }
      rows() { const typescript = this.#typescript; return typescript.sys.readFile('a'); }
    }`],
    ['the shape of the facade', `${TS}const NAMES = ['createSourceFile', 'sys'] as const;
    export function facadeOver(typescript: typeof ts) {
      const holder = typescript as typeof ts & Readonly<Record<string, unknown>>;
      for (const name of NAMES) take(name, holder[name]);
    }`],
  ])('reports a read off %s', (_form, body) => {
    expect(usesBeside(body)).toEqual([SYS]);
  });

  it.each([
    ['a local function', `function f(name: string, typescript: typeof ts) {} f('a', loaded);`],
    ['a local arrow', 'const f = (typescript: typeof ts) => typescript.version; f(loaded);'],
    ['an imported function', "import { pure } from './helper.js'; pure(loaded);"],
    ['a function through a barrel', "import { passed } from './barrel.js'; passed(loaded);"],
    ['a function through a star', "import { pure } from './barrel.js'; pure(loaded);"],
    ['a constructor', "import { Rows } from './helper.js'; new Rows(loaded, 'a');"],
    ['a promise parameter', 'function f(a: Promise<typeof ts>) {} f(loadVendoredTypeScript());'],
    ['a return', 'function f(): typeof ts { return loaded; }'],
    ['an async return', 'async function f(): Promise<typeof ts> { return loaded; }'],
    ['a returned promise', 'function f(): Promise<typeof ts> { return loadVendoredTypeScript(); }'],
    ['a field', 'class A { a: typeof ts = loaded; f() { this.a = loaded; } }'],
    ["another object's field", "import type { Input } from './types.js'; function f(input: Input) { input.typescript = loaded; }"],
    ['a variable', 'const a: typeof ts = loaded; let b: typeof ts | undefined; b = loaded;'],
    ['a cast that keeps it', 'const a = loaded as unknown as typeof ts & { more: string }; a.version;'],
    ['a function whose result is dropped', 'function f(a: typeof ts): typeof ts { return a; } f(loaded);'],
    ['a test for a member by name', 'if (typeof loaded[name] !== "function") throw make();'],
    ['pure members by a listed name', "const NAMES = ['version', 'createSourceFile'] as const; for (const name of NAMES) take(loaded[name]);"],
  ])('handing it to %s that says so is no use', (_form, body) => {
    expect(usesBeside(`${LOADED}${body}`)).toEqual([]);
  });

  it.each([
    ['an unknown parameter', "import { loose } from './helper.js'; loose(loaded);"],
    ['an any parameter', 'function f(a: any) {} f(loaded);'],
    ['an unannotated parameter', 'function f(a) {} f(loaded);'],
    ['a structural parameter', 'function f(a: { readonly version: string }) {} f(loaded);'],
    ['a generic parameter', 'function f<T>(a: T) {} f(loaded);'],
    ['the wrong parameter', 'function f(a: typeof ts, b: string) {} f(make(), loaded);'],
    ['a parameter after a spread', 'function f(a: string, b: typeof ts) {} f(...list, loaded);'],
    ["a package's function", "import { parse } from 'yaml'; parse(loaded);"],
    ['a function nobody declares here', 'structuredClone(loaded);'],
    ['a method', 'class A { m(a: typeof ts) {} } new A().m(loaded);'],
    ['a callback', 'loadVendoredTypeScript().then((a: typeof ts) => a.version);'],
    ['a container', 'const all = [loaded]; const o = { loaded }; new Map().set("a", loaded);'],
    ['an unannotated variable', 'let a; a = loaded;'],
    ['an unknown variable', 'let a: unknown; a = loaded;'],
    ['an unannotated field', 'class A { a = loaded; }'],
    ['an unannotated return', 'function f() { return loaded; }'],
    ['a method return', 'class A { m(): typeof ts { return loaded; } }'],
    ['a cast to a structural type', 'const a = loaded as unknown as Record<string, unknown>;'],
    ['a computed name', 'loaded[name];'],
    ['the value of an assignment', 'let a: typeof ts; take(a = loaded);'],
    ['a destructured field', "import type { Input } from './types.js'; function f({ typescript }: Input) {}"],
    ['the rest of an object that has it', "import type { Input } from './types.js'; function f({ name, ...rest }: Input) {}"],
  ])('reports the whole module lost to %s', (_form, body) => {
    expect(usesBeside(`${LOADED}${body}`)).toEqual([WHOLE]);
  });

  it('a process held under the module type is still a use', () => {
    expect(usesBeside(`${TS}const a: typeof ts = process;`)).toEqual(['value process']);
  });

  it('a type that only names something of the module is not the module', () => {
    expect(usesBeside("import ts from 'typescript'; const kinds = ts.SyntaxKind; function f(a: typeof kinds) { take(a); }")).toEqual([]);
    expect(usesBeside(`${TS}function f(a: ts.Node, b: typeof ts.version, c: { sys: string }) { a.sys; b.sys; c.sys; }`)).toEqual([]);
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
    ['globalThis cast', '(globalThis as { gc?: unknown }).gc;', ['value globalThis']],
    ['globalThis passed', "Reflect.get(globalThis, 'fetch');", ['value globalThis']],
    ['extends', 'class A extends process.Base {}', ['process Base']],
    ['a parameter decorator', 'class A { constructor(@inject(fetch) a) {} }', ['global fetch']],
  ])('%s', (_form, body, expected) => {
    expect(usesIn(body)).toEqual(expected);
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

  it('inside the io module only the primitives and env.ts may use the I/O set', () => {
    const body = "import fs from 'node:fs';";
    expect(usesIn(body, 'packages/utils/src/io/fs/text-file.ts')).toEqual(['builtin node:fs#*']);
    expect(usesIn(body, 'packages/utils/src/io/fs/tree-change/primitives.ts')).toEqual(['builtin node:fs#*']);
    expect(usesIn(body, 'packages/utils/src/primitives.ts')).toEqual(['builtin node:fs#*']);
    expect(usesIn(body, 'packages/utils/src/io/fs/primitives.ts')).toEqual([]);
    expect(usesIn(body, 'packages/utils/src/io/env.ts')).toEqual([]);
  });

  it('still lists what the primitives load, so the I/O set is closed over them', () => {
    const { specifiers } = scanSources(new Map([['packages/utils/src/io/process/primitives.ts', "import which from 'which';"]]));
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
  ];

  it('takes a published package bin that is not build output', () => {
    expect(publishedBins(packages)).toEqual(['packages/planted/bin/a', 'packages/single/bin/single']);
  });

  it('refuses a JSX source of a published package, which it cannot read, instead of skipping it', () => {
    expect(jsxRefusal(['packages/tools/src/a.tsx', 'packages/planted/test/a.tsx'], packages)).toBeUndefined();
    expect(jsxRefusal(['packages/tools/src/a.tsx', 'packages/planted/src/a.tsx', 'packages/planted/src/deep/b.jsx'], packages)).toBe(
      'io-boundary: the scan does not read JSX, so these would ship unchecked: packages/planted/src/a.tsx, packages/planted/src/deep/b.jsx; teach scan.ts and typescript-ast.ts to read them',
    );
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
    ['packages/utils/eslint/rules/a.cjs', false],
  ])('%s: %s', (file, expected) => {
    expect(inScope(file, packages)).toBe(expected);
  });
});
