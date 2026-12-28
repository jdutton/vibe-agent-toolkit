/**
 * `ts__exports.space` and `ts__files.globalAugmentation` from the `ts` instance's extractor: whether
 * an export is a type, a value or both as one file's syntax states it, null where it does not. The
 * expected spaces are written out, and each is then checked against what TypeScript's own binder
 * declares for the same text, so a table that disagrees with TypeScript fails. What a JavaScript
 * module hands on from another file the binder cannot say: `ts-export-space-importer.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import type { ExtractedTsExport } from '../src/projection/ts-extractor.js';
import type { TsVariant } from '../src/schemas/projection-ts.js';
import type ts from '../src/vendor/typescript.cjs';

import { extractTsRows, loadTypeScriptBeforeAll, tsRowsOf, vendoredTypeScript } from './helpers/ts-rows.js';

loadTypeScriptBeforeAll();

type Space = ExtractedTsExport['space'];

/** One text and the `[name, space]` of each export row it yields, in order. */
interface SpaceCase {
  readonly text: string;
  readonly spaces: readonly (readonly [string | null, Space])[];
  readonly variant?: TsVariant;
  /** Set for a class expression exported whole: an alias to the binder, yet `both` by its own syntax. */
  readonly classExpression?: true;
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
  { text: "export declare namespace N { import a = M.x; import b from 'm'; export {}; }", spaces: [['N', 'type']] },
  { text: "export declare namespace N { module 'm' {} global {} }", spaces: [['N', 'type']] },
  { text: "export declare namespace N { module 'm'; }", spaces: [['N', 'both']] },
  { text: 'export declare namespace N { function f(): void; }', spaces: [['N', 'both']] },
  { text: 'export namespace N { ; }', spaces: [['N', 'both']] },
  // A value of its own settles it, whatever else it names, before or after.
  { text: 'interface I {}\nexport declare namespace N { export { I }; const a: number; }', spaces: [['N', 'both']] },
  { text: 'interface I {}\nexport declare namespace N { namespace M { const a: number; } export { I }; }', spaces: [['N', 'both']] },
];

/** A namespace with no value of its own that names something to follow: null, with what the binder makes of it by following. */
const NAMESPACES_TO_FOLLOW: readonly { readonly text: string; readonly followed: Space }[] = [
  { text: 'interface I {}\nexport declare namespace N { export { I }; }', followed: 'type' },
  { text: 'declare const a: number;\nexport declare namespace N { export { a }; }', followed: 'both' },
  { text: 'interface I {}\nexport declare namespace N { namespace M { export { I }; } }', followed: 'type' },
  // Type-only does not settle it: TypeScript follows the name, and a class makes the namespace a value.
  { text: 'interface I {}\nexport declare namespace N { export type { I }; }', followed: 'type' },
  { text: 'declare class C {}\nexport declare namespace N { export type { C }; }', followed: 'both' },
  { text: 'declare class C {}\nexport declare namespace N { export { type C }; }', followed: 'both' },
  { text: 'export declare namespace N { export import a = M.x; }', followed: 'both' },
  { text: "export declare namespace N { export * from 'm'; }", followed: 'both' },
  { text: 'interface I {}\nexport declare namespace N { export default I; }', followed: 'both' },
];

const TYPE_ONLY: readonly SpaceCase[] = [
  { text: 'class C {}\nexport type { C };\nexport { type C as D };', spaces: [['C', 'type'], ['D', 'type']] },
  { text: "export type { a } from 'm';\nexport { type b, c } from 'm';", spaces: [['a', 'type'], ['b', 'type'], ['c', null]] },
  { text: "export type * as ns from 'm';", spaces: [['ns', 'type']] },
  { text: "export import type r = require('m');", spaces: [['r', 'type']] },
];

const UNKNOWN: readonly SpaceCase[] = [
  { text: 'interface I {}\nconst a = 1;\nexport { I, a as b };', spaces: [['I', null], ['b', null]] },
  { text: "export { a, default } from 'm';", spaces: [['a', null], ['default', null]] },
  { text: "export * as ns from 'm';", spaces: [['ns', null]] },
  { text: "namespace N { export type T = 1; }\nexport import T = N.T;\nexport import r = require('m');", spaces: [['T', null], ['r', null]] },
  { text: 'interface I {}\nexport default I;', spaces: [['default', null]] },
  // A dotted name can be a type: TypeScript makes it an alias, as it does a bare name.
  { text: 'namespace N { export interface I {} }\nexport default N.I;', spaces: [['default', null]] },
  { text: 'interface I {}\nexport = I;', spaces: [[null, null]] },
  { text: 'namespace N { export interface I {} }\nexport = N.I;', spaces: [[null, null]] },
];

/** The forms the binder gives no symbol of the row's own: a star, and a UMD global. */
const UNBOUND: readonly SpaceCase[] = [
  { text: "export * from 'm';", spaces: [[null, null]] },
  { text: "export type * from 'm';", spaces: [[null, 'type']] },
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
  { text: 'export = class {};', spaces: [[null, 'both']], classExpression: true },
];

const JAVASCRIPT: readonly SpaceCase[] = [
  { text: 'exports.a = 1;\nmodule.exports.b = function () {};', spaces: [['a', 'value'], ['b', 'value']], variant: 'js' },
  { text: 'module.exports = { a: 1 };', spaces: [[null, 'value']], variant: 'js' },
  // A name can be a class, whose type goes with it: TypeScript makes each of these an alias.
  { text: 'class C {}\nexports.C = C;\nexports.D = N.D;', spaces: [['C', null], ['D', null]], variant: 'js' },
  { text: 'class C {}\nmodule.exports = C;', spaces: [[null, null]], variant: 'js' },
  { text: 'exports.C = class {};', spaces: [['C', 'both']], variant: 'js', classExpression: true },
  { text: 'module.exports = class {};', spaces: [[null, 'both']], variant: 'js', classExpression: true },
  { text: 'exports.a = exports.b = c;', spaces: [['a', 'value'], ['b', null]], variant: 'js' },
  { text: 'export const a = 1;\nexport class C {}\nexport default function () {}', spaces: [['a', 'value'], ['C', 'both'], ['default', 'value']], variant: 'js' },
  // TypeScript-only syntax in a js file is read as written.
  { text: 'export interface I {}', spaces: [['I', 'type']], variant: 'js' },
];

/** Every case the binder has a symbol for. */
const BOUND_CASES = [...DECLARATIONS, ...AMBIENT, ...NAMESPACES, ...TYPE_ONLY, ...UNKNOWN, ...EXPRESSIONS, ...JAVASCRIPT];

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

/** The space of rows the binder makes an alias: unknown, unless type-only by its own syntax or a class expression. */
function aliasSpace(one: SpaceCase, rows: readonly ExtractedTsExport[]): Space {
  if (one.classExpression === true) return 'both';
  return rows.every((row) => row.typeOnly) ? 'type' : null;
}

describe('ts__exports.space', () => {
  it.each([...BOUND_CASES, ...UNBOUND])('$text', (one) => {
    expect(spacesOf(one)).toEqual(one.spaces);
  });

  it.each(BOUND_CASES)('agrees with the binder: $text', (one) => {
    expect.hasAssertions();
    const bound = boundExportsOf(one);
    const named = Map.groupBy(tsRowsOf(one.text, one.variant).exports, (row) => row.name ?? 'export=');
    for (const [name, group] of named) {
      const binding = bound.get(name);
      expect(mergedSpace(group), name).toBe(binding === 'alias' ? aliasSpace(one, group) : binding);
    }
  });

  it.each(NAMESPACES_TO_FOLLOW)('leaves a namespace that names something to follow unknown: $text', ({ text, followed }) => {
    const one: SpaceCase = { text, spaces: [['N', null]] };
    expect(spacesOf(one)).toEqual(one.spaces);
    expect(boundExportsOf(one).get('N')).toBe(followed);
  });

  it('reads a long chain of namespaces, each naming the next, without following it', () => {
    const count = 5000;
    const links = Array.from({ length: count }, (_, index) => `export declare namespace N${String(index)} { export { N${String(index + 1)} }; }`);
    // The chain ends in a class, so following it would answer `both`.
    const text = [...links, `declare class N${String(count)} {}`].join('\n');
    const rows = tsRowsOf(text).exports;
    expect(rows).toHaveLength(count);
    expect(new Set(rows.map((row) => row.space))).toEqual(new Set([null]));
  });

  it('finds the value at the end of an `=` chain once, however many targets it has', () => {
    const typescript = vendoredTypeScript();
    const stepsOver = (targets: number): number => {
      let steps = 0;
      const counting: typeof typescript = {
        ...typescript,
        isBinaryExpression: (node): node is ts.BinaryExpression => {
          steps += 1;
          return typescript.isBinaryExpression(node);
        },
      };
      const extraction = extractTsRows(counting, { text: `${'module.exports = '.repeat(targets)}{};`, variant: 'js' }, DEFAULT_PARSE_LIMITS);
      expect(extraction.outcome === 'rows' && extraction.rows.exports.map((row) => row.space)).toEqual(Array.from({ length: targets }, () => 'value'));
      return steps;
    };
    // Eight times the targets: about 8 times the steps, where a walk per target takes about 64.
    expect(stepsOver(400) / stepsOver(50)).toBeLessThan(16);
  });

  it('sets no parent link on the tree the other rows are read from', () => {
    const typescript = vendoredTypeScript();
    const parsed: ts.SourceFile[] = [];
    const capturing: typeof typescript = {
      ...typescript,
      createSourceFile: (...args) => {
        const file = typescript.createSourceFile(...args);
        parsed.push(file);
        return file;
      },
    };
    const text = 'interface I {}\nexport namespace N { export type T = 1; }\nexport declare namespace M { export { I }; }';
    const extraction = extractTsRows(capturing, { text, variant: 'ts' }, DEFAULT_PARSE_LIMITS);
    expect(extraction.outcome === 'rows' && extraction.rows.exports.map((row) => row.space)).toEqual(['type', null]);
    const nodes: ts.Node[] = [...parsed];
    // The list grows as it is read: every node of the tree, in turn.
    for (const node of nodes) {
      typescript.forEachChild(node, (child) => {
        nodes.push(child);
      });
    }
    expect(nodes.length).toBeGreaterThan(10);
    expect(nodes.filter((node) => (node as { parent?: ts.Node }).parent !== undefined)).toEqual([]);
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

describe('ts__files.globalAugmentation: a `global` block by syntax, accepted there or not', () => {
  it.each<{ text: string; held: boolean; variant?: TsVariant }>([
    { text: 'export {};\ndeclare global { interface Window { a: 1 } }', held: true },
    { text: "declare module 'm' {\n  global { interface Window { a: 1 } }\n}", held: true },
    { text: "declare module 'm' {\n  global { const a: 1; }\n}", held: true, variant: 'dts' },
    { text: 'export {};\nglobal { const a: 1; }', held: true, variant: 'dts' },
    { text: 'export {};\ndeclare global {}', held: true, variant: 'tsx' },
    // TypeScript refuses one in a file that is not a module (TS2669); it is still held.
    { text: 'declare global { interface Window { a: 1 } }', held: true },
    { text: "declare module 'm' { const a: 1; }", held: false },
    { text: 'declare namespace global { const a: 1; }', held: false },
    { text: 'global.a = 1;\nconst text = "declare global {}"; // declare global {}', held: false },
    // Inside a namespace is neither place, so it is not reported.
    { text: 'export {};\ndeclare namespace N { global { const a: 1; } }', held: false },
    { text: "declare module 'm' { namespace N { global { const a: 1; } } }", held: false },
    // Nor is a block, a statement's body or a label.
    { text: 'export {};\n{ declare global {} }', held: false },
    { text: 'export {};\nif (1) declare global {}', held: false },
    { text: 'export {};\nlabel: global {}', held: false },
    { text: "declare module 'm' { { global {} } }", held: false },
  ])('$text ($variant): $held', ({ text, held, variant }) => {
    expect(tsRowsOf(text, variant).files[0].globalAugmentation).toBe(held);
  });
});
