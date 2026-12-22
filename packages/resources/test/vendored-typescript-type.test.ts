/**
 * The loader's result has no I/O member, whatever shape of code holds it. The compiler is the check:
 * `bun run typecheck` compiles this file, and an `@ts-expect-error` over a line that compiles is
 * itself an error. The bodies never run, so the run below only shows the file is collected.
 *
 * Planted regression: give `loadVendoredTypeScript()` the type `typeof ts` again. Every
 * `@ts-expect-error` below is then unused, and the typecheck fails at each.
 */

import { describe, expect, it } from 'vitest';

import type ts from '../src/vendor/typescript.cjs';
import * as loader from '../src/vendored-typescript.js';
import { loadVendoredTypeScript, type VendoredTypeScript } from '../src/vendored-typescript.js';

class PublicField {
  constructor(readonly compiler: VendoredTypeScript) {}
}

interface Input {
  readonly typescript?: VendoredTypeScript;
}

function takesCallback(callback: (typescript: VendoredTypeScript) => unknown): (typescript: VendoredTypeScript) => unknown {
  return callback;
}

/** The narrowing cannot be dropped on the way into a function that asks for the whole module. */
function takesWhole(typescript: typeof ts): string {
  return typescript.version;
}

async function namespaceImport(): Promise<unknown> {
  // @ts-expect-error -- `sys` is not on the loader's result
  return (await loader.loadVendoredTypeScript()).sys;
}

async function aliasedLoader(): Promise<unknown> {
  const get = loadVendoredTypeScript;
  // @ts-expect-error -- nor through another name for the loader
  return (await get()).sys;
}

async function dynamicImport(): Promise<unknown> {
  // @ts-expect-error -- nor through a loader imported late
  return (await (await import('../src/vendored-typescript.js')).loadVendoredTypeScript()).sys;
}

function publicField(loaded: VendoredTypeScript): unknown {
  // @ts-expect-error -- nor off a public constructor property
  return new PublicField(loaded).compiler.sys;
}

function inferredReturn(make: () => Input): unknown[] {
  const { typescript } = make();
  return [
    // @ts-expect-error -- nor off a field of what a call returns
    make().typescript?.sys,
    // @ts-expect-error -- nor off that field, destructured
    typescript?.sys,
  ];
}

function arrayOfHolders(all: readonly Input[]): unknown[] {
  // @ts-expect-error -- nor off a field of an array element
  return all.map((input) => input.typescript?.sys);
}

function arrayOfModules(all: readonly VendoredTypeScript[]): unknown[] {
  const read: unknown[] = [];
  // @ts-expect-error -- nor off an array element
  for (const typescript of all) read.push(typescript.sys);
  return read;
}

function inferredCallbackParameter(): unknown {
  // @ts-expect-error -- nor off a callback parameter with no annotation of its own
  return takesCallback((typescript) => typescript.sys);
}

function wholeModuleParameter(loaded: VendoredTypeScript): string {
  // @ts-expect-error -- a function that asks for the whole module does not get it from the loader
  return takesWhole(loaded);
}

/** What is built on `sys`, and the other ways to name a member. */
function otherReads(loaded: VendoredTypeScript): unknown[] {
  // @ts-expect-error -- nor by destructuring
  const { sys } = loaded;
  return [
    sys,
    // @ts-expect-error -- nor by element access
    loaded['sys'],
    // @ts-expect-error -- a program builds its host on `sys`
    loaded.createProgram,
    // @ts-expect-error -- and so does the config-file reader
    loaded.readConfigFile,
  ];
}

/** The control: every shape above compiles when it reads a pure member. */
async function pureMembers(loaded: VendoredTypeScript, make: () => Input, all: readonly VendoredTypeScript[], whole: typeof ts): Promise<unknown[]> {
  const get = loadVendoredTypeScript;
  const { createSourceFile } = loaded;
  const narrowed: VendoredTypeScript = whole;
  return [
    createSourceFile('a.ts', '', loaded.ScriptTarget.ESNext),
    (await loader.loadVendoredTypeScript()).version,
    (await get()).version,
    (await (await import('../src/vendored-typescript.js')).loadVendoredTypeScript()).version,
    new PublicField(loaded).compiler.version,
    make().typescript?.version,
    all.map((typescript) => typescript.version),
    takesCallback((typescript) => typescript.version),
    loaded['forEachChild'],
    narrowed.version,
  ];
}

describe('the type of the loaded TypeScript', () => {
  it.each([
    namespaceImport, aliasedLoader, dynamicImport, publicField, inferredReturn, arrayOfHolders, arrayOfModules,
    inferredCallbackParameter, wholeModuleParameter, otherReads, pureMembers,
  ])('%o is judged by the typecheck', (shape) => {
    expect(shape).toBeTypeOf('function');
  });
});
