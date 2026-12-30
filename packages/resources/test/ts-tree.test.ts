/** What a map of a TypeScript file is given: TypeScript's own tree, which no map can change under the next. */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { describe, expect, it } from 'vitest';

import type { ReadScript } from '../src/modules/closed-typescript.js';
import { mapFile, type MapOutcome } from '../src/modules/map-file.js';
import { DEFAULT_PARSE_LIMITS, type ParseLimits } from '../src/parse-limits.js';
import type ts from '../src/vendor/typescript.cjs';
import { loadVendoredTypeScript } from '../src/vendored-typescript.js';

import { dataAnswering, jobsHere, loadedAs, scripts, withLateFailures } from './helpers/map-modules.js';
import { unfrozenIn } from './helpers/unfrozen.js';

const KINDS: readonly TsKind[] = ['ts', 'tsx', 'dts', 'js'];

/** What each map says, whose `bodies` answer in turn for one `file`. */
async function answered(bodies: readonly string[], text: string, kind: TsKind = 'ts', limits: Partial<ParseLimits> = {}, read?: () => ReadScript): Promise<readonly MapOutcome[]> {
  const maps = await Promise.all(bodies.map((body) => loadedAs(kind, dataAnswering(body, KINDS))));
  return mapFile(jobsHere(undefined, undefined, limits, read), maps, { kind, text, byteLength: Buffer.byteLength(text) }, { keepPrinted: true });
}
async function said(body: string, text: string, kind: TsKind = 'ts'): Promise<unknown> {
  const [outcome] = await answered([body], text, kind);
  if (outcome?.state !== 'facts') throw new Error(JSON.stringify(outcome));
  return JSON.parse(String(outcome.rows['answers']?.[0]?.['value']));
}

/** Every node of the tree, by the walk a map makes. */
const ALL = '(() => { const all = []; const visit = (node) => { all.push(node); node.forEachChild(visit); }; visit(file.tree); return all; })()';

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
/** What the parser never makes of a file it reads whole, though these kinds are numbered among the others. */
const NEVER_PARSED = ['SyntheticExpression', 'MissingDeclaration', 'ImportTypeAssertionContainer', 'Bundle'];

describe('a map of a TypeScript file', () => {
  it('is given the tree TypeScript parses, its parents linked, and what reads it', async () => {
    const body = `(() => { const { tree, ts, kind } = file; const [first] = tree.statements;
      return JSON.stringify([kind, ts.SyntaxKind[first.kind], first.members[0].getText(), ts.canHaveModifiers(first.members[0]) && first.members[0].modifiers.map((each) => each.getText()),
        ${ALL}.every((node) => node === tree || node.parent.getSourceFile() === tree), tree.text === file.text, first.getStart(), file.positionAt(first.members[0].getStart()).line, ts.getLeadingCommentRanges(file.text, 0).length]); })()`;
    expect(await said(body, '// one\nclass A {\n  static readonly b = 1;\n}\n')).toStrictEqual(['ts', 'ClassDeclaration', 'static readonly b = 1;', ['static', 'readonly'], true, true, 7, 3, 1]);
  });

  it.each<readonly [TsKind, string, string]>([
    ['ts', 'let a = <T>b;', 'TypeAssertionExpression'],
    ['tsx', 'let a = <T></T>;', 'JsxElement'],
    ['dts', 'declare const a: 1;', 'DeclareKeyword'],
    ['js', 'let a = <T></T>;', 'JsxElement'],
  ])('reads `%s` as TypeScript does: %s', async (kind, text, expected) => {
    expect(await said(`JSON.stringify(${ALL}.map((node) => file.ts.SyntaxKind[node.kind]))`, text, kind)).toContain(expected);
    expect(await said('JSON.stringify(file.tree.isDeclarationFile)', text, kind)).toBe(kind === 'dts');
  });

  it('counts lines as VAT does wherever it asks', async () => {
    const text = 'a;\u2028b;\r\nc;\rd;';
    expect(await said('JSON.stringify(file.tree.statements.map((node) => [file.tree.getLineAndCharacterOfPosition(node.getStart()).line + 1, file.positionAt(node.getStart()).line]))', text)).toStrictEqual([[1, 1], [1, 1], [2, 2], [3, 3]]);
  });

  it('is given no way to parse, to print or to reach a file', async () => {
    expect(await said("JSON.stringify(['createSourceFile', 'createPrinter', 'sys', 'createProgram', 'isJSDoc', 'isParameter'].filter((name) => name in file.ts))", '')).toStrictEqual([]);
    // TypeScript parses an empty file afresh when it is updated.
    const update = "(() => { try { return file.tree.update('let zz;', { span: { start: 0, length: 0 }, newLength: 7 }).text; } catch (error) { return error.name; } })()";
    expect(await said(`JSON.stringify(${update})`, '')).toBe('TypeError');
  });

  it('may ask every node all that reads one, though some answers are kept on the node', async () => {
    // `isExternalModuleNameRelative` reads text.
    const failing = `Object.entries(file.ts).filter(([name, ask]) => typeof ask === 'function' && name !== 'isExternalModuleNameRelative' && ${ALL}.some((node) => { try { ask(node); return false; } catch { return true; } })).map(([name]) => name)`;
    expect(await said(`JSON.stringify(${failing})`, 'class A { static b = 1; accessor c = 2; }')).toStrictEqual([]);
  });
});

describe('nothing a map is given can be changed', () => {
  const given = (text: string, kind: TsKind) => {
    const made = scripts()(text, kind, DEFAULT_PARSE_LIMITS);
    if (made.outcome !== 'script') throw new Error(JSON.stringify(made));
    const { tree, ts, names: { declarationsOf, globalStatus } } = made.script;
    return { tree: tree as ts.Node, api: Object.freeze({ __proto__: null, ...ts, ts, declarationsOf, globalStatus }) };
  };

  it('by rule, whatever the kind of node', async () => {
    const swept = ([['ts', TEXT], ['tsx', JSX], ['dts', DTS], ['js', JS]] as const).map(([kind, text]) => {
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

  it.each([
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
  ])('%s: the write throws, and the next map says what it says alone', async (_what, write) => {
    const text = '/// <reference path="./a.d.ts" />\nclass A {}\nclass B {}\n';
    const spells = `JSON.stringify([file.tree.referencedFiles.length, file.tree.getLineStarts().length, file.tree.statements.map((node) => [node.name.text, node.getText(), file.ts.isClassDeclaration(node), file.ts.SyntaxKind[node.kind]]),
      file.tree.getChildren().map((node) => [node.pos, node.getChildren().length, node.getChildren()[0]?.getText() ?? ''])])`;
    const [writer, after] = await answered([`(() => { try { ${write}; return 'written'; } catch (error) { return error.name; } })()`, spells], text);
    const [alone] = await answered([spells], text);
    expect(writer).toMatchObject({ rows: { answers: [{ value: 'TypeError' }] } });
    expect(after).toStrictEqual(alone);
    expect(alone?.state).toBe('facts');
  });
});

describe('what TypeScript refuses, no map gets', () => {
  it('newer or broken syntax, by the code and the place `ts` gives', async () => {
    expect(await answered(['1', '2'], 'let a = 1;\nlet b = = 2;\n')).toStrictEqual(Array(2).fill({ state: 'defective', code: 'TS_PARSE_ERROR', message: 'TS1109 at line 2, column 9', at: null, thrown: null, printed: [] }));
  });

  it('nesting past what VAT reads', async () => {
    expect(await answered(['1'], `${'['.repeat(20)}${']'.repeat(20)}`, 'ts', { outputDepth: 10 })).toMatchObject([{ state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', message: 'The file is 20 levels deep or more, past what VAT reads' }]);
  });
});

describe('a promise of a map\'s', () => {
  it.each(['file.ts.isStatement', '(node) => file.ts.isStatement(node)', 'file.declarationsOf', 'file.globalStatus'])('goes on after `then(%s)`, and what fails there fails the map', async (handler) => {
    const waits = `(async () => { const node = async () => file.tree.statements[0].expression; for (let n = 0; n < 3; n += 1) await node().then(${handler}); throw new Error('late'); })()`;
    const waiting = await loadedAs('ts', dataAnswering(`(${waits}, 'x')`, KINDS));
    expect(await withLateFailures((next) => mapFile(jobsHere(undefined, next), [waiting], { kind: 'ts', text: 'a;', byteLength: 2 }, { keepPrinted: false }))).toMatchObject([{ state: 'defective', code: 'MAP_FAILED', thrown: 'Error: late' }]);
  });
});

describe('an error of TypeScript\'s own in a map', () => {
  it('is the map\'s, at the map\'s line', async () => {
    const [outcome] = await answered(['\nfile.ts.isIdentifier(undefined)'], 'a;');
    expect(outcome).toMatchObject({ state: 'defective', code: 'MAP_FAILED', message: 'tools/rule.ts:3: It threw an error', at: { path: 'tools/rule.ts', line: 3 }, thrown: expect.stringMatching(/^TypeError: Cannot read properties of undefined/) as unknown });
  });

  it('is printed as an error', async () => {
    const [outcome] = await answered(["(() => { try { file.ts.isIdentifier(undefined); } catch (error) { console.log(error); } return ''; })()"], 'a;');
    expect(outcome?.printed).toStrictEqual([expect.stringMatching(/^TypeError: /)]);
  });

  it('is a full stack when the stack is full, whatever hides it', async () => {
    const deep = "(() => { const walk = () => file.tree.forEachChild(walk); try { walk(); } catch {} return 'whole'; })()";
    expect(await answered([deep], 'a;')).toMatchObject([{ state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', message: expect.stringMatching(/^The map ran out of its \d+ MiB of stack/) as unknown }]);
  });
});

describe('a question about a name', () => {
  const NAMES = `${ALL}.filter((node) => file.ts.isIdentifier(node))`;

  it('is answered with nodes of the tree the map holds, by an equal answer each time', async () => {
    const text = "import { a } from 'm';\nfunction f(a: string) { return a; }\nf(a);";
    expect(await said(`JSON.stringify(${NAMES}.map((name) => { const made = file.declarationsOf(name); return [name.text, file.globalStatus(name), made.length, made.every((each) => ${ALL}.includes(each)), made === file.declarationsOf(name)]; }))`, text))
      .toStrictEqual([['a', null, 1, true, true], ['f', null, 1, true, true], ['a', null, 1, true, true], ['a', 'hidden', 1, true, true], ['f', 'hidden', 1, true, true], ['a', 'imported', 1, true, true]]);
  });

  it('is answered over a tree of each kind of file, whatever a name stands in', async () => {
    for (const [kind, text] of [['ts', TEXT], ['tsx', JSX], ['dts', DTS], ['js', JS]] as const) {
      expect(await said(`JSON.stringify(${NAMES}.every((name) => (file.declarationsOf(name) === null) <= (file.globalStatus(name) === null)))`, text, kind)).toBe(true);
    }
  });

  /** As {@link scripts}, but TypeScript throws in every question. */
  const throwing: ReadScript = (text, kind, limits) => {
    const made = scripts()(text, kind, limits);
    if (made.outcome !== 'script') return made;
    const { isIdentifier } = made.script.ts as { readonly isIdentifier: (node?: object) => boolean };
    let threw: { readonly error: unknown } | undefined;
    const ask = (): never => {
      try {
        isIdentifier();
      } catch (error) {
        threw = { error };
        throw error;
      }
      throw new Error('It read nothing');
    };
    return { outcome: 'script', script: { ...made.script, names: { declarationsOf: ask, globalStatus: ask, threw: () => threw } } };
  };
  it.each([
    ['', '\nfile.declarationsOf(file.tree.statements[0].expression)', []],
    [', though the map caught it, and keeps what that printed', "(() => { console.log('asking'); try {\nfile.declarationsOf(file.tree.statements[0].expression); } catch {} return 'whole'; })()", ['asking']],
    [', though a helper the map did not wait for caught it', "(() => { (async () => { await null; try {\nfile.globalStatus(file.tree.statements[0].expression); } catch {} })(); return 'whole'; })()", []],
  ])('that TypeScript throws in fails the map alone%s', async (_how, asks, printed) => {
    expect(await answered(["'before'", asks, "'after'"], 'a;', 'ts', {}, () => throwing)).toMatchObject([
      { state: 'facts', rows: { answers: [{ value: 'before' }] } },
      { state: 'defective', code: 'MAP_FAILED', message: 'tools/rule.ts:3: It threw an error', thrown: expect.stringMatching(/^TypeError: /) as unknown, printed },
      { state: 'facts', rows: { answers: [{ value: 'after' }] } },
    ]);
  });
});
