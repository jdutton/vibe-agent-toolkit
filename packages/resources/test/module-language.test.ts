/** A module means what the language says: its declarations keep their rules, and what is not set yet cannot be read. */

import { describe, expect, it } from 'vitest';

import { answering, LANGUAGE_HAS_USING, mapping } from './helpers/map-modules.js';

const EARLY = /^threw ReferenceError: Cannot access '[\w$]+' before initialization$/;
const FIXED = 'threw TypeError: Assignment to constant variable.';
type Case = readonly [what: string, body: string, head: string, said: string | RegExp, others: Readonly<Record<string, string>>];
const ALONE = {};

describe('a module', () => {
  it.each<Case>([
    ['a constant assigned', 'n = 2; return n;', 'const n = 1;', FIXED, ALONE],
    ['an exported constant assigned', 'n = 2; return n;', 'export const n = 1;', FIXED, ALONE],
    ['a constant read above its line', 'return a;', 'const a = b + 1; const b = 1;', EARLY, ALONE],
    ['a class read above its line', 'return a;', 'const a = new C(); class C {}', EARLY, ALONE],
    ['an imported name assigned', 'n = 2; return n;', "import { n } from './n.ts';", /^threw TypeError: Cannot set property n of/, { 'n.ts': 'export let n = 1;' }],
    ['a name of a whole module assigned', 'all.n = 2; return all.n;', "import * as all from './n.ts';", /^threw TypeError: Cannot set property n of/, { 'n.ts': 'export let n = 1;' }],
    ['a circle that reads a constant before it is set', 'return seen;', "import { seen } from './b.ts'; export const LIMIT = 5;", EARLY, { 'b.ts': "import { LIMIT } from './rule.ts'; export const seen = 'limit ' + LIMIT;" }],
    ['a circle that reads a default before it is set', 'return seen;', "import { seen } from './b.ts';", EARLY, { 'b.ts': "import rule from './rule.ts'; export const seen = typeof rule;" }],
    ['a circle that reads a whole module before it is set', 'return seen;', "import { seen } from './b.ts'; export const LIMIT = 5;", EARLY, { 'b.ts': "import * as rule from './rule.ts'; export const seen = 'limit ' + rule.LIMIT;" }],
    ['`this` at its top level', 'return top;', 'const top = typeof this;', 'undefined', ALONE],
    ['`require`, `exports` and `module`', 'return [typeof require, typeof exports, typeof module];', '', 'undefined,undefined,undefined', ALONE],
  ])('stops at %s', (_what, body, head, expected, others) => {
    expect(mapping(answering(body, head), others)('t')).toEqual(expected instanceof RegExp ? expect.stringMatching(expected) : expected);
  });

  it.skipIf(!LANGUAGE_HAS_USING)('stops at a constant read before it is set beside a top-level `using`', () => {
    const others = { 'b.ts': "import { LIMIT } from './rule.ts'; export const seen = 'limit ' + LIMIT;" };
    expect(mapping(answering('return seen;', "import { seen } from './b.ts'; using held = null; void held; export const LIMIT = 5;"), others)('t')).toMatch(EARLY);
  });

  it('names a default with no name as the language does when it is read early', () => {
    expect(mapping(answering('return seen;', "import { seen } from './b.ts';"), { 'b.ts': "import rule from './rule.ts'; export const seen = typeof rule;" })('t')).toBe("threw ReferenceError: Cannot access 'default' before initialization");
  });

  it('may start with a `#!` line', () => {
    expect(mapping(`#!/usr/bin/env node\n${answering('return text;')}`)('t')).toBe('t');
  });

  it.each<Case>([
    ['a circle that calls a function before its module has run', 'return seen;', "import { seen } from './b.ts'; export function two() { return 2; }", '2', { 'b.ts': "import { two } from './rule.ts'; export const seen = two();" }],
    ['a name whose value changes', 'bump(); return n;', "import { n, bump } from './n.ts';", '2', { 'n.ts': 'export let n = 1; export function bump() { n += 1; }' }],
    ['an import below its use', 'return seen;', "const seen = n; import { n } from './n.ts';", '1', { 'n.ts': 'export const n = 1;' }],
    ['a default function with no name, called in a circle', 'return seen;', "import { seen } from './b.ts';", '3', { 'b.ts': "import three from './three.ts'; export const seen = three();", 'three.ts': "import './b.ts'; export default function () { return 3; }" }],
    ['a default class with no name', 'return new D().n;', "import D from './d.ts';", '4', { 'd.ts': 'export default class { n = 4; }' }],
    ['a default imported beside a type', 'return d;', "import d, { type T } from './d.ts';", '6', { 'd.ts': 'export type T = 1; export default 6;' }],
    ['`arguments` in an arrow of a function', 'return count(1, 2);', 'function count() { return (() => arguments.length)(); }', '2', ALONE],
    ['a default over two lines', 'return d;', "import d from './d.ts';", '5', { 'd.ts': 'export default\n  5;' }],
    ['a name exported under another', "return all['two words'] + all.b;", "import * as all from './a.ts';", '3', { 'a.ts': "const a = 1, c = 2; export { a as 'two words', c as b };" }],
    ['names of a whole module', 'return Object.keys(all);', "import * as all from './a.ts';", 'a,b,c,default', { 'a.ts': "export * from './b.ts'; export const c = 1, a = 2; export default 3;", 'b.ts': 'export const b = 1, c = 9; export default 0;' }],
    ['a name passed on, and a module passed on whole', 'return a + all.b;', "import { a, all } from './pass.ts';", '3', { 'pass.ts': "import { a } from './n.ts'; export { a }; export * as all from './n.ts';", 'n.ts': 'export const a = 1, b = 2;' }],
    ['a statement that starts after an export with no semicolon', 'return seen;', 'const seen = []\nexport { seen }\n[1, 2].forEach((n) => seen.push(n))', '1,2', ALONE],
    ['a function called by an imported name, whose `this` is not the module', 'return who();', "import { who } from './who.ts';", 'undefined', { 'who.ts': 'export function who() { return typeof this; }' }],
    ['a default function of any kind with no name', 'return typeof d(2).then;', "import d from './d.ts';", 'function', { 'd.ts': 'export default async function <T>(a: T) { return a; }' }],
    ['a default abstract class with no name, and the statement after it', 'return seen;', "import D, { seen } from './d.ts'; void D;", '1', { 'd.ts': 'export let seen = 0;\nexport default abstract class<T> {}\n(seen = 1);' }],
    ['a default function and a default class with names', 'return [d(), new C().n, d.name, C.name];', "import d from './d.ts'; import C from './c.ts';", '1,2,one,Two', { 'd.ts': 'export default function one() { return 1; }', 'c.ts': 'export default class Two { n = 2; }' }],
    ['a default with no name, which is called `default`', 'return [f.name, C.name, new C().constructor.name, a.name];', "import f from './f.ts'; import C from './c.ts'; import a from './a.ts';", 'default,default,default,default', { 'f.ts': 'export default function () {}', 'c.ts': 'export default class {}', 'a.ts': 'export default () => 1;' }],
    ['names passed on under others', 'return [a, typeof make, c];', "import { a, make, c } from './pass.ts';", '2,function,2', { 'pass.ts': "export { b as a } from './n.ts'; export { defineMap as make } from 'vibe-agent-toolkit/authoring'; import { b } from './n.ts'; export { b as c };", 'n.ts': 'export const a = 1, b = 2;' }],
    ['a type and a constant of one name, exported together', 'return [Kind.a, Other.a];', "import { Kind, Other } from './k.ts';", '1,2', { 'k.ts': 'type Kind = 1; const Kind = { a: 1 }; export { Kind }; export type Other = 1; export const Other = { a: 2 };' }],
    ['a whole module, less a name that two files give', 'return Object.keys(all);', "import * as all from './all.ts';", 'c', { 'all.ts': "export * from './a.ts'; export * from './b.ts';", 'a.ts': 'export const a = 1, c = 2;', 'b.ts': 'export const a = 3;' }],
    ['an overloaded function, exported and as the default', 'return f(1) + d(2);', "import d, { f } from './f.ts';", '3', { 'f.ts': 'export function f(a: string): 1; export function f(a: number): 1; export function f(a: any) { return a; } export default function (a: string): 1; export default function (a: any) { return a; }' }],
    ['a variable declared twice, and a name declared again in a block', 'return a + b;', 'var a = 1; var a = 2; const b = 3; { const b = 4; void b; } (() => { const a = 5; void a; })();', '5', ALONE],
    ['a name of an object that is special', "return Object.keys(all) + all['__proto__'];", "import * as all from './a.ts';", '__proto__7', { 'a.ts': "const a = 7; export { a as '__proto__' };" }],
    ['a name that one file gives by two ways', 'return a;', "import { a } from './both.ts';", '1', { 'both.ts': "export * from './n.ts'; export * from './m.ts';", 'm.ts': "export * from './n.ts';", 'n.ts': 'export const a = 1;' }],
    ['`defineMap` passed on by another module', 'return typeof other;', "import { defineMap as other } from './pass.ts';", 'function', { 'pass.ts': "export { defineMap } from 'vibe-agent-toolkit/authoring';" }],
  ])('runs %s', (_what, body, head, expected, others) => {
    expect(mapping(answering(body, head), others)('t')).toBe(expected);
  });
});

/** Ordinary code that a frozen built-in could break. */
const ORDINARY: Readonly<Record<string, readonly [body: string, expected: string, head?: string]>> = {
  'an error class that sets its name': ['return new E(text);', 'E: t', "class E extends Error { constructor(m) { super(m); this.name = 'E'; } }"],
  "an error's message and name replaced": ["const e = new TypeError('x'); e.message = text; e.name = 'N'; return e;", 'N: t'],
  'words counted in an object, built-in names among them': ["const c = {}; for (const w of ['constructor', 'toString', 'valueOf']) c[w] = (Object.hasOwn(c, w) ? c[w] : 0) + 1; return JSON.stringify(c);", '{"constructor":1,"toString":1,"valueOf":1}'],
  'a toString given to an error': ["const e = new TypeError('x'); e.toString = () => text; return e;", 't'],
  'a toString given to an object': ['const o = {}; o.toString = () => text; return o;', 't'],
  'a class written with a prototype': ['return new A();', 'A', "function A() {} A.prototype.toString = function () { return 'A'; }; A.prototype.constructor = A;"],
  'generators, sorting, groups and spreads': ["return JSON.stringify([[...g()].toSorted(), Object.fromEntries(Map.groupBy('aab', (x) => x)), [...'ab'].map((x) => x + 1)]);", '[[1,2,3],{"a":["a","a"],"b":["b"]},["a1","b1"]]', 'function* g() { yield* [3, 1, 2]; }'],
  'for...in over an object': ['const k = []; for (const x in { a: 1 }) k.push(x); return k;', 'a'],
  'a default built from a JSON import': ['return [list[0], 2];', '1,2', "import list from './list.json' with { type: 'json' };"],
  'an import cycle whose functions call each other': ['return even(4);', 'true', "import { even } from './even.ts';"],
  'names passed on by another module': ['return seen.length + all.seen.length;', '0', "import { seen } from './all.ts'; import * as all from './all.ts';"],
  'using, which releases at the end': ["const log = []; { using r = { [Symbol.dispose ?? 'none']() { log.push('released'); } }; log.push('used'); } return log;", 'used,released'],
};
const HELPERS = {
  'state.ts': 'export const seen: string[] = [];', 'list.json': '[1, {}]',
  'all.ts': "export * from './state.ts';",
  'even.ts': "import { odd } from './odd.ts'; export function even(n: number): boolean { return n === 0 || odd(n - 1); }",
  'odd.ts': "import { even } from './even.ts'; export function odd(n: number): boolean { return n !== 0 && even(n - 1); }",
};

describe('ordinary code in a map', () => {
  it.each(Object.keys(ORDINARY).filter((name) => !name.startsWith('using') || LANGUAGE_HAS_USING))('runs %s', (name) => {
    const [body, expected, head] = ORDINARY[name] as readonly [string, string, string?];
    expect(mapping(answering(body, head), HELPERS)('t')).toBe(expected);
  });

  it.each(['const a = [1]; a.map = () => text;', 'JSON.parse = null;', 'Math.max = null;'])('throws where it writes to a member of a built-in: %s', (body) => {
    expect(mapping(answering(body))('t')).toContain('TypeError');
  });
});
