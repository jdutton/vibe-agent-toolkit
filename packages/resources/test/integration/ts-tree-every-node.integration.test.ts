/**
 * What a map of a TypeScript file is given (`ts-tree.test.ts` has what it says): nothing in it can be changed, over one of
 * every kind of node, and a question about a name is answered wherever the name stands. Integration tier: it follows
 * whatever each node leads to, and maps one tree many times.
 */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { beforeAll, describe, expect, it } from 'vitest';

import type { MapOutcome } from '../../src/modules/map-file.js';
import { DEFAULT_PARSE_LIMITS } from '../../src/parse-limits.js';
import type ts from '../../src/vendor/typescript.cjs';
import { loadVendoredTypeScript } from '../../src/vendored-typescript.js';
import { scripts } from '../helpers/map-modules.js';
import { answered } from '../helpers/ts-tree-answers.js';
import { unfrozenIn } from '../helpers/unfrozen.js';

/** With {@link JSX}, {@link DTS} and {@link JS}: one of every kind of node the parser makes. TypeScript gives a comment only to what follows it on a line of its own. */
const TEXT = `#!/usr/bin/env node
/// <reference path="./other.d.ts" />
/// <reference types="node" />
// @ts-check
import def, { type A, b as c } from './a.js' with { type: 'json' };
import * as all from './b.js';
import old = require('./c.js');
import part = all.part;
export * as ns from './b.js';
/** Doc {@link A} @see b
 * @param {string} x - why */
@dec() export abstract class Box<T extends object = {}> extends Base implements A {
  static readonly #count: number = 1; declare y?: string;
  constructor(private readonly x: string, ...rest: unknown[]) { super(); }
  static { Box.#count; }
  protected override async *run(this: Box<T>, { a = 1, ...others }: A, [, z]: [n?: number, ...string[]]): AsyncGenerator<T> { yield* await this!.x satisfies any as never; }
  get size(): number { return 0; } set size(v) {} ;
}
type M<K> = { readonly [P in keyof K as \`x\${string & P}\`]?: K[P] extends infer U ? U : never } | (() => void) | typeof import('./c.js') | [A?] | A[] | (new () => A);
interface I extends A { (x: 1): asserts x is 1; new (): I; [key: string]: unknown; m?(): this; p: typeof def }
enum E { One = 1 << 2, Two = 'two' } namespace N.M { export const v = 1n; } declare global { var g: unique symbol; }
label: for (const [i, { j }] of Object.entries({ i: { j: 1 }, ['k']: 2, ...def, def, b() {} })) { if (i) continue label; else break; }
for (let i = 0, j; i < 1; i++) while (false) do { debugger; } while (!1);
for (const k in all) with (k) ;
switch (c) { case 1: default: try { throw new Error(\`a\${1}b\${2}c\`); } catch ({ message }) { void message; } finally { delete ns['x']; } }
const f = <T,>(x: T) => x ?? (/r/g).exec?.('a')?.[0] ?? function () { return new.target ? import.meta : tag\`t\`; };
const g = [, ...[class {}], typeof f, <A>f, f<A>, 1, \`t\`];
export default f; export { c as 'd' };
`;
const JSX = 'const a = <b c="1" {...d}>{e} f<></><g:h /></b>;';
const DTS = 'export declare const a: 1;\nexport as namespace b;\ndeclare module "b" { export = c; }';
const JS = `/** @typedef {{ a: number, b?: string }} Shape
 * @template {object} T - why
 * @param {Shape} x @param {string} [x.a=1] - a @returns {Promise<T>} {@link Shape} {@linkcode Shape} {@linkplain Shape} @see Shape @throws {Error} no @other tag @author A <a@example.com> */
export function f(x) { return <a.b c="1" {...x}>{x} text<></></a.b>; }
/** @type {import('./a.js').B} */
let y;
/** @callback Cb
 * @param {number} n */
/** @typedef Listed
 * @property {number} n - of {@link Class#member} */
/** @enum {number} */
const Z = {};
/** @type {[*, ?, ?number, !number, number=]} */
let types;
/** @type {function(string): void} */
let call;
/** @type {module:a} */
let named;
/** @param {...number} n */
function g(n) {}
/** @satisfies {Shape} */
const s = {};
/** @import { B } from './a.js' */
/** @extends {Set<string>}
 * @implements {Shape} @deprecated no @class */
class C {
  /** @private */
  x = 1;
  /** @public @readonly */
  y = 1;
  /** @protected @override */
  z = 1;
  /** @overload
   * @param {string} a
   * @returns {void} */
  /** @this {Shape} */
  m(a) {}
}
/** @type {number} - of two nodes */
(f)(/** @type {any} */ (y));
`;
const TEXTS = [['ts', TEXT], ['tsx', JSX], ['dts', DTS], ['js', JS]] as const;
/** What the parser never makes of a file it reads whole, though these kinds are numbered among the others. */
const NEVER_PARSED = ['SyntheticExpression', 'MissingDeclaration', 'ImportTypeAssertionContainer', 'Bundle'];

const given = (text: string, kind: TsKind) => {
  const made = scripts()(text, kind, DEFAULT_PARSE_LIMITS);
  if (made.outcome !== 'script') throw new Error(JSON.stringify(made));
  const { tree, ts, names: { declarationsOf, globalStatus } } = made.script;
  return { tree: tree as ts.Node, api: Object.freeze({ __proto__: null, ...ts, ts, declarationsOf, globalStatus }) };
};

describe('nothing a map is given can be changed', () => {
  const WRITES = [
    ['a field of a node', "file.tree.statements[0].name.escapedText = 'z'"],
    ['the prototype of nodes', "Object.getPrototypeOf(file.tree.statements[0]).getText = () => 'z'"],
    ['the prototype of tokens', "Object.getPrototypeOf(file.tree.endOfFileToken).getText = () => 'z'"],
    ['a list a `SyntaxList` holds, reversed', 'file.tree.getChildren()[0].getChildren().reverse()'],
    ['a list a `SyntaxList` holds, cut', 'file.tree.getChildren()[0].getChildren().shift()'],
    ['a field of a `SyntaxList`', 'file.tree.getChildren()[0].pos = 9'],
    ['the files it refers to', 'file.tree.referencedFiles.pop()'],
    ['a list of nodes', 'file.tree.statements.pop()'],
    ['where the lines start', 'file.tree.getLineStarts().pop()'],
    ['what reads the stack of an error of TypeScript\'s', "try { file.ts.isIdentifier(undefined); } catch (error) { Object.getOwnPropertyDescriptor(error, 'stack').get.leak = 'z'; }"],
    ['what reads the tree', 'file.ts.isClassDeclaration = () => false'],
    ['the names of the kinds', 'file.ts.SyntaxKind.ClassDeclaration = 0'],
    ['what declares a name', 'file.declarationsOf(file.tree.statements[0].name).pop()'],
    ['what answers for a name', 'file.declarationsOf.call = () => null'],
    ['a built-in of TypeScript\'s', 'Object.getPrototypeOf(file.tree.statements).map = () => []'],
  ] as const;
  let alone: MapOutcome | undefined;
  /** What each write did, then what a map says after it: all over one tree, so a write that worked shows in every answer after. */
  let after: readonly MapOutcome[] = [];

  beforeAll(async () => {
    const text = '/// <reference path="./a.d.ts" />\nclass A {}\nclass B {}\n';
    const spells = `JSON.stringify([file.tree.referencedFiles.length, file.tree.getLineStarts().length, file.tree.statements.map((node) => [node.name.text, node.getText(), file.ts.isClassDeclaration(node), file.ts.SyntaxKind[node.kind]]),
      file.tree.getChildren().map((node) => [node.pos, node.getChildren().length, node.getChildren()[0]?.getText() ?? ''])])`;
    [alone] = await answered([spells], text);
    after = await answered(WRITES.flatMap(([, write]) => [`(() => { try { ${write}; return 'written'; } catch (error) { return error.name; } })()`, spells]), text);
  });

  it('by rule, whatever the kind of node', async () => {
    const swept = TEXTS.map(([kind, text]) => {
      const { tree, api } = given(text, kind);
      return unfrozenIn(tree, api);
    });
    expect(swept.map(({ open }) => open)).toStrictEqual([[], [], [], []]);
    const { SyntaxKind } = await loadVendoredTypeScript();
    const seen = new Set(swept.flatMap(({ kinds }) => [...kinds]));
    const all = Array.from({ length: SyntaxKind.LastJSDocNode - SyntaxKind.FirstNode + 1 }, (_, index) => SyntaxKind.FirstNode + index);
    expect(all.filter((kind) => !seen.has(kind)).map((kind) => SyntaxKind[kind])).toStrictEqual(NEVER_PARSED);
  });

  it('and the rule finds what freezing the nodes alone leaves open', async () => {
    const typescript = await loadVendoredTypeScript();
    const tree = typescript.createSourceFile('a.ts', '/// <reference path="./a.d.ts" />\nclass A { b = 1; }', typescript.ScriptTarget.Latest, true);
    const freeze = (node: ts.Node): void => { typescript.forEachChild(node, freeze); Object.freeze(node); };
    freeze(tree);
    expect(unfrozenIn(tree, {}).open).toStrictEqual(expect.arrayContaining(['a node.referencedFiles', 'a node.statements', 'getChildren()', 'the prototype of a node']));
  });

  it.each(WRITES.map(([what], at) => [what, at] as const))('%s: the write throws, and the next map says what it says alone', (_what, at) => {
    expect(alone?.state).toBe('facts');
    expect(after[2 * at]).toMatchObject({ rows: { answers: [{ value: 'TypeError' }] } });
    expect(after[2 * at + 1]).toStrictEqual(alone);
  });
});

describe('a question about a name', () => {
  it.each(TEXTS)('is answered over a tree of `%s`, whatever a name stands in', async (kind, text) => {
    const { isIdentifier } = await loadVendoredTypeScript();
    const { tree, api } = given(text, kind);
    const names: ts.Identifier[] = [];
    const visit = (node: ts.Node): void => {
      if (isIdentifier(node)) names.push(node);
      node.forEachChild(visit);
    };
    visit(tree);
    expect(names.length).toBeGreaterThan(0);
    expect(names.filter((name) => api.declarationsOf(name) === null && api.globalStatus(name) !== null)).toStrictEqual([]);
  });
});
