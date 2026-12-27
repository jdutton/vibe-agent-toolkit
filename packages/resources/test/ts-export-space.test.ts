/**
 * `ts__exports.space` and `ts__files.globalAugmentation` from the `ts` instance's extractor: whether
 * an export is a type, a value or both as one file's syntax states it, null where it does not. The
 * expected spaces are written out, and each is then checked against what TypeScript's own binder
 * declares for the same text, so a table that disagrees with TypeScript fails.
 */

import { describe, expect, it } from 'vitest';

import type { ExtractedTsExport } from '../src/projection/ts-extractor.js';
import type { TsVariant } from '../src/schemas/projection-ts.js';
import type ts from '../src/vendor/typescript.cjs';

import { loadTypeScriptBeforeAll, tsRowsOf, vendoredTypeScript } from './helpers/ts-rows.js';

loadTypeScriptBeforeAll();

type Space = ExtractedTsExport['space'];

/** One text and the `[name, space]` of each export row it yields, in order. */
interface SpaceCase {
  readonly text: string;
  readonly spaces: readonly (readonly [string | null, Space])[];
  readonly variant?: TsVariant;
}

const DECLARATIONS: readonly SpaceCase[] = [
  { text: 'export interface I {}', spaces: [['I', 'type']] },
  { text: 'export type T = 1;', spaces: [['T', 'type']] },
  { text: 'export const a = 1, { b, c: [d] } = o;', spaces: [['a', 'value'], ['b', 'value'], ['d', 'value']] },
  { text: 'export const K = class {};', spaces: [['K', 'value']] },
  { text: 'export function f() {}', spaces: [['f', 'value']] },
  { text: 'export class C {}', spaces: [['C', 'both']] },
  { text: 'export abstract class A {}', spaces: [['A', 'both']] },
  { text: 'export enum E { a }', spaces: [['E', 'both']] },
  { text: 'export const enum E { a }', spaces: [['E', 'both']] },
  { text: 'export default interface I {}', spaces: [['default', 'type']] },
  { text: 'export default class {}', spaces: [['default', 'both']] },
  { text: 'export default abstract class A {}', spaces: [['default', 'both']] },
  { text: 'export default function () {}', spaces: [['default', 'value']] },
  { text: 'export default async function f() {}', spaces: [['default', 'value']] },
  // One name exported as a type and as a value: a row each, and neither says `both`.
  { text: 'export const A = 1;\nexport type A = 1;', spaces: [['A', 'value'], ['A', 'type']] },
  { text: 'export default function f() {}\nexport default interface f {}', spaces: [['default', 'value'], ['default', 'type']] },
];

const AMBIENT: readonly SpaceCase[] = [
  { text: 'export declare const a: number;', spaces: [['a', 'value']] },
  { text: 'export declare function f(): void;', spaces: [['f', 'value']] },
  { text: 'export declare class C {}', spaces: [['C', 'both']] },
  { text: 'export declare enum E { a }', spaces: [['E', 'both']] },
  { text: 'export declare const enum E { a }', spaces: [['E', 'both']] },
  { text: 'export declare interface I {}', spaces: [['I', 'type']] },
  { text: 'export declare type T = 1;', spaces: [['T', 'type']] },
  { text: 'export declare namespace N { type T = 1; }', spaces: [['N', 'type']] },
  { text: 'export declare namespace N { const a: number; }', spaces: [['N', 'both']] },
];

const NAMESPACES: readonly SpaceCase[] = [
  { text: 'export namespace N {}', spaces: [['N', 'type']] },
  { text: 'export namespace N { export interface I {} export type T = 1; }', spaces: [['N', 'type']] },
  { text: 'export namespace N { export namespace M { export type T = 1; } }', spaces: [['N', 'type']] },
  { text: 'export namespace N.M { export type T = 1; }', spaces: [['N', 'type']] },
  { text: 'export namespace N { const a = 1; }', spaces: [['N', 'both']] },
  { text: 'export namespace N { export namespace M { export const a = 1; } }', spaces: [['N', 'both']] },
  { text: 'export namespace N.M { export function f() {} }', spaces: [['N', 'both']] },
  { text: 'export namespace N { export const enum E { a } }', spaces: [['N', 'both']] },
  // An export list inside the namespace is read through the file's own statements, before or after it.
  { text: 'interface I {}\nexport declare namespace N { export { I }; }', spaces: [['N', 'type']] },
  { text: 'export declare namespace N { export { M }; }\ndeclare namespace M { export { I }; }\ninterface I {}', spaces: [['N', 'type']] },
  { text: 'declare const a: number;\nexport declare namespace N { export { a }; }', spaces: [['N', 'both']] },
];

const TYPE_ONLY: readonly SpaceCase[] = [
  { text: 'class C {}\nexport type { C };\nexport { type C as D };', spaces: [['C', 'type'], ['D', 'type']] },
  { text: "export type { a } from 'm';\nexport { type b, c } from 'm';", spaces: [['a', 'type'], ['b', 'type'], ['c', null]] },
  { text: "export type * from 'm';", spaces: [[null, 'type']] },
  { text: "export type * as ns from 'm';", spaces: [['ns', 'type']] },
  { text: "export import type r = require('m');", spaces: [['r', 'type']] },
];

const UNKNOWN: readonly SpaceCase[] = [
  { text: 'interface I {}\nconst a = 1;\nexport { I, a as b };', spaces: [['I', null], ['b', null]] },
  { text: "export { a, default } from 'm';", spaces: [['a', null], ['default', null]] },
  { text: "export * from 'm';", spaces: [[null, null]] },
  { text: "export * as ns from 'm';", spaces: [['ns', null]] },
  { text: "namespace N { export type T = 1; }\nexport import T = N.T;\nexport import r = require('m');", spaces: [['T', null], ['r', null]] },
  { text: 'interface I {}\nexport default I;', spaces: [['default', null]] },
  // A dotted name can be a type: TypeScript makes it an alias, as it does a bare name.
  { text: 'namespace N { export interface I {} }\nexport default N.I;', spaces: [['default', null]] },
  { text: 'interface I {}\nexport = I;', spaces: [[null, null]] },
  { text: 'namespace N { export interface I {} }\nexport = N.I;', spaces: [[null, null]] },
  { text: 'export as namespace X;\nexport {};', spaces: [['X', null]], variant: 'dts' },
];

const EXPRESSIONS: readonly SpaceCase[] = [
  { text: 'export default 1 + 2;', spaces: [['default', 'value']] },
  { text: 'export default f();', spaces: [['default', 'value']] },
  { text: 'export default f().a;', spaces: [['default', 'value']] },
  { text: "export default N['a'];", spaces: [['default', 'value']] },
  { text: 'export default (a);', spaces: [['default', 'value']] },
  { text: 'export default (class {});', spaces: [['default', 'value']] },
  { text: 'export = { a: 1 };', spaces: [[null, 'value']] },
  { text: 'export = class {};', spaces: [[null, 'both']] },
];

const JAVASCRIPT: readonly SpaceCase[] = [
  { text: 'exports.a = 1;\nmodule.exports.b = function () {};', spaces: [['a', 'value'], ['b', 'value']], variant: 'js' },
  { text: 'module.exports = { a: 1 };', spaces: [[null, 'value']], variant: 'js' },
  { text: "module.exports = require('m');", spaces: [[null, 'value']], variant: 'js' },
  // A name can be a class, whose type goes with it: TypeScript makes each of these an alias.
  { text: 'class C {}\nexports.C = C;\nexports.D = N.D;', spaces: [['C', null], ['D', null]], variant: 'js' },
  { text: 'class C {}\nmodule.exports = C;', spaces: [[null, null]], variant: 'js' },
  { text: 'exports.C = class {};', spaces: [['C', 'both']], variant: 'js' },
  { text: 'module.exports = class {};', spaces: [[null, 'both']], variant: 'js' },
  { text: 'exports.a = exports.b = c;', spaces: [['a', 'value'], ['b', null]], variant: 'js' },
  { text: 'export const a = 1;\nexport class C {}\nexport default function () {}', spaces: [['a', 'value'], ['C', 'both'], ['default', 'value']], variant: 'js' },
  // TypeScript-only syntax in a js file is read as written.
  { text: 'export interface I {}', spaces: [['I', 'type']], variant: 'js' },
];

const CASES = [...DECLARATIONS, ...AMBIENT, ...NAMESPACES, ...TYPE_ONLY, ...UNKNOWN, ...EXPRESSIONS, ...JAVASCRIPT];

function spacesOf({ text, variant }: SpaceCase): readonly (readonly [string | null, Space])[] {
  return tsRowsOf(text, variant).exports.map((row) => [row.name, row.space]);
}

/** The binder, outside the public typings, and the symbol it gives a file. */
interface Binder {
  bindSourceFile(file: ts.SourceFile, options: ts.CompilerOptions): void;
}

/** What TypeScript's binder declares an export as: a space, or `alias` for a name it must follow elsewhere. */
type Bound = Space | 'alias';

/** Each export the binder declares for a text, by its symbol's name (`export=` for a whole-module one). */
function boundExportsOf({ text, variant = 'ts' }: SpaceCase): ReadonlyMap<string, Bound> {
  const typescript = vendoredTypeScript();
  const names = { ts: 'a.ts', dts: 'a.d.ts', tsx: 'a.tsx', js: 'a.js' } as const;
  const file = typescript.createSourceFile(names[variant], text, typescript.ScriptTarget.Latest);
  (typescript as unknown as Binder).bindSourceFile(file, {});
  const { exports } = (file as unknown as { symbol: ts.Symbol }).symbol;
  const flags = typescript.SymbolFlags;
  const spaceOf = (symbol: ts.Symbol): Bound => {
    if ((symbol.flags & flags.Alias) !== 0) return 'alias';
    const value = (symbol.flags & flags.Value) !== 0;
    // `module.exports = 1` is bound as a property AND a module, only so that members can merge into it.
    const type = (symbol.flags & flags.Property) === 0 && (symbol.flags & (flags.Type | flags.Namespace)) !== 0;
    if (value && type) return 'both';
    return value ? 'value' : 'type';
  };
  return new Map([...(exports ?? [])].map(([name, symbol]) => [String(name), spaceOf(symbol)]));
}

/** The one space every row of a name amounts to: a type row and a value row are both. */
function mergedSpace(rows: readonly ExtractedTsExport[]): Space {
  const spaces = new Set(rows.map((row) => row.space));
  return spaces.size === 1 ? rows[0]?.space ?? null : 'both';
}

describe('ts__exports.space', () => {
  it.each(CASES)('$text', (one) => {
    expect(spacesOf(one)).toEqual(one.spaces);
  });

  it.each(CASES)('agrees with the binder: $text', (one) => {
    const bound = boundExportsOf(one);
    const rows = tsRowsOf(one.text, one.variant).exports.filter((row) => row.kind !== 'star' && row.kind !== 'globalNamespace');
    const named = Map.groupBy(rows, (row) => row.name ?? 'export=');
    for (const [name, group] of named) {
      const space = mergedSpace(group);
      const binding = bound.get(name);
      if (binding === 'alias') {
        // An alias may be a type: it is unknown, type-only by its own syntax, or a class expression.
        expect(space, name).not.toBe('value');
      } else {
        expect(space, name).toBe(binding);
      }
    }
  });

  it('leaves a whole-module object of shorthand names unknown: TypeScript aliases each name', () => {
    const one: SpaceCase = { text: 'class C {}\nmodule.exports = { C };', spaces: [[null, null]], variant: 'js' };
    expect(boundExportsOf(one)).toEqual(new Map([['C', 'alias']]));
    expect(spacesOf(one)).toEqual(one.spaces);
    expect(spacesOf({ ...one, text: 'module.exports = exports = { C };' })).toEqual([[null, null]]);
    expect(spacesOf({ ...one, text: 'module.exports = {};' })).toEqual([[null, 'value']]);
  });

  it('gives a type declared only in a JSDoc comment no row, and a value it shares a name with no type', () => {
    const typedef: SpaceCase = { text: '/** @typedef {number} T */\nexport const a = 1;', spaces: [['a', 'value']], variant: 'js' };
    expect(boundExportsOf(typedef)).toEqual(new Map([['T', 'type'], ['a', 'value']]));
    expect(spacesOf(typedef)).toEqual(typedef.spaces);
    const jsEnum: SpaceCase = { text: '/** @enum {number} */\nexport const E = { a: 1 };', spaces: [['E', 'value']], variant: 'js' };
    expect(boundExportsOf(jsEnum)).toEqual(new Map([['E', 'both']]));
    expect(spacesOf(jsEnum)).toEqual(jsEnum.spaces);
  });
});

describe('ts__files.globalAugmentation', () => {
  it.each<{ text: string; held: boolean; variant?: TsVariant }>([
    { text: 'export {};\ndeclare global { interface Window { a: 1 } }', held: true },
    { text: "declare module 'm' {\n  global { interface Window { a: 1 } }\n}", held: true },
    { text: "declare module 'm' {\n  global { const a: 1; }\n}", held: true, variant: 'dts' },
    { text: 'export {};\nglobal { const a: 1; }', held: true, variant: 'dts' },
    { text: 'export {};\ndeclare global {}', held: true, variant: 'tsx' },
    { text: "declare module 'm' { const a: 1; }", held: false },
    { text: 'declare namespace global { const a: 1; }', held: false },
    { text: 'global.a = 1;\nconst text = "declare global {}"; // declare global {}', held: false },
    // Where TypeScript refuses one, it augments nothing.
    { text: 'export {};\ndeclare namespace N { global { const a: 1; } }', held: false },
    { text: "declare module 'm' { namespace N { global { const a: 1; } } }", held: false },
  ])('$text ($variant): $held', ({ text, held, variant }) => {
    expect(tsRowsOf(text, variant).files[0].globalAugmentation).toBe(held);
  });
});
