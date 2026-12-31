/** What a name in a small file refers to, written by hand: the answers TypeScript's checker does not decide are here alone. */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';

import type ts from '../../src/vendor/typescript.cjs';

import { namesIn, type TypeScriptOfNames } from './names-in.js';

export interface NameCase {
  readonly kind?: TsKind;
  readonly text: string;
  /** By `<name>#<place>`, which of the names spelled so, `-1` for the last: the lines of what the file declares for it. */
  readonly declared?: Readonly<Record<string, readonly number[] | null>>;
  /** By the same: how it stands to the global. */
  readonly status?: Readonly<Record<string, string | null>>;
}

/** One `fetch` in a program, and its answer. */
const fetches = (status: string, texts: readonly string[], place = -1): readonly [string, NameCase][] =>
  texts.map((text) => [`${text} (${status})`, { text, status: { [`fetch#${String(place)}`]: status } }]);
const D = 'const D = (x: any) => (...a: any[]) => { x("x") }; ';
const [HIDDEN, IMPORTED, OPEN] = ['hidden', 'imported', 'possiblyGlobal'] as const;

const SCOPES: Readonly<Record<string, NameCase>> = {
  'an inner name hides an outer one': { text: 'const a = 1;\nfunction f() {\n  const a = 2;\n  return a;\n}\na;', declared: { 'a#0': [1], 'a#2': [3], 'a#3': [1] } },
  "a function and a var are hoisted, a let is its block's": { text: 'use(f, v);\nfunction f() {}\n{ var v = 1;\nlet w = 2; }\nw;\ndeclare function use(...x: unknown[]): void;', declared: { 'f#0': [2], 'v#0': [3], 'w#1': [] } },
  'a parameter, and a default that reads one before it': { text: 'const b = 0;\nconst f = (a = b,\n  c = a,\n  b = 1) => a + b + c;', declared: { 'b#1': [4], 'a#1': [2], 'b#-1': [4], 'c#-1': [3] } },
  "a default does not see the body's var": { text: 'const x = 0;\nfunction f(a = x) {\n  var x = 1;\n  return x + a;\n}', declared: { 'x#1': [1], 'x#3': [3] } },
  "a body's function, for a default in its parameters": { text: 'const p = 1;\nfunction f(a = p) {\n  function p() {} }', declared: { 'p#1': [1] } },
  "a body's var beside a parameter, for a default": { text: 'function f(p, a = p) {\n  var p; }', declared: { 'p#1': [1] } },
  "a body's var beside a parameter, in the body": { text: 'function f(p, a = p) {\n  var p; p; }', declared: { 'p#-1': [1, 2] } },
  "a function expression's own name, past its body's": { text: 'const g = function p(a = p) {\n  function p() {} };', declared: { 'p#1': [1] } },
  "a body's const, for the computed name of its method": { text: 'const k = 1;\nconst o = { [k]() {\n  const k = 2; } };', declared: { 'k#1': [1] } },
  "a body's type, for a parameter's": { text: 'type T = 1;\nfunction f(a: T) {\n  type T = 2; }', declared: { 'T#1': [1] } },
  'destructuring: the name made, not the key read': { text: 'const { a: b, ...rest } = src;\nfunction f({ c = b,\n  d: [e] }: never) { return [b, c, e, rest]; }', declared: { 'a#0': null, 'b#-1': [1], 'c#-1': [2], 'e#-1': [3], 'rest#-1': [1], 'src#0': [] } },
  'a catch clause': { text: 'const e = 1;\ntry {} catch (e) {\n  e;\n}\ne;', declared: { 'e#2': [2], 'e#3': [1] } },
  'a class, its type parameter, and a member that is no scope name': { text: 'class C<T> {\n  p: T;\n  m() { return p; }\n}\nnew C();', declared: { 'T#1': [1], 'p#1': [], 'C#1': [1] } },
  "a script's own top level": { kind: 'js', text: 'var a = 1;\nfunction f() { return a; }\nmodule.exports = a;', declared: { 'a#1': [1], 'module#0': [] } },
  'plain JavaScript is read as strict code: a function in a block stays there, and of a var and a function the function answers': { kind: 'js', text: 'if (1) { function fetch() {} }\nfetch();\nfunction g() { var a = 1;\nfunction a() {}\nreturn a; }', declared: { 'fetch#1': [], 'a#-1': [4] } },
  "a parameter that is also a property, and a var of its constructor's": { text: 'class C {\n  constructor(public x: number) {\n    var x; } }', declared: { 'x#0': [2, 3] } },
  'a parameter that is also a property is the parameter': { text: 'class C {\n  constructor(public x: number) { x; } }\ninterface C {\n  x: number }', declared: { 'x#0': [2], 'x#1': [2], 'x#2': null } },
  'a use the running program cannot find in its own function': { text: 'export {}; function g(a = p) { function p() {} return a }', declared: { 'p#0': [] } },
  'one that has to look past two functions, each with one of that name in its body': { text: 'export {}; const p = 1;\nfunction g(a = function (b = p) { function p() {} }) { function p() {} }', declared: { 'p#1': [1] } },
  'one function asked twice: its parameters, then its body': { text: 'export {}; function g(a = p) { function p() {} return p }', declared: { 'p#0': [], 'p#-1': [1] }, status: { 'p#-1': HIDDEN } },
};

const MEANINGS: Readonly<Record<string, NameCase>> = {
  'one name as a type and as a value': { text: 'interface A { x: number }\nconst A = 1;\nlet b: A = A as never;\ntype T = typeof A;', declared: { 'A#0': [1], 'A#1': [2], 'A#2': [1], 'A#3': [2], 'A#4': [2] } },
  'overloads and merged declarations are all given': { text: 'function f(a: string): void;\nfunction f(a: number): void;\nfunction f(a: unknown) {}\nf(1);\nenum E { A }\nenum E { B = A }\nE.B;', declared: { 'f#0': [1, 2, 3], 'f#-1': [1, 2, 3], 'E#-1': [5, 6], 'A#1': [5] } },
  'namespaces that merge: every declaration, from either block': { text: 'namespace N { export function f() {}\n export const z = 1; }\nnamespace N {\n export namespace f { export const q = 1; }\n f(); z; }', declared: { 'f#-1': [1, 4], 'z#-1': [2] } },
  '`import a = N` looks past a nearer type called N': { text: 'namespace Net { export const x = 1; }\nexport namespace M {\n  interface Net { q: 1 }\n  import a = Net;\n  export const z: number = a.x;\n  export type K = Net; }', declared: { 'Net#2': [1], 'Net#3': [3] } },
  '`import a = N` looks past a value called N': { text: 'function N() {}\nnamespace N { export const x = 1; }\nimport a = N;\na.x;', declared: { 'N#-1': [2] } },
  '`export default` gives whatever the name means': { text: 'interface A { a: 1 }\nexport default A;', declared: { 'A#-1': [1] } },
  'an interface that extends one, a class that extends another': { text: 'namespace N { export interface I {} }\ninterface A extends N.I {}\nclass B {}\nclass C extends B implements A {}', declared: { 'N#1': [1], 'B#1': [3], 'A#1': [2] } },
};

const IMPORTS: Readonly<Record<string, NameCase>> = {
  'an import under another name, a type import, a namespace': { text: "import { a as b, type T } from 'm';\nimport * as n from 'm';\nimport d from 'm';\nlet v: T = b(d, n.a);\nlet w: n.Q;", declared: { 'b#1': [1], 'T#1': [1], 'd#1': [3], 'n#1': [2], 'n#2': [2], 'a#-1': null } },
  'a type-only import does not answer a use that runs': { text: "import type { R } from 'm';\nimport { type H } from 'm';\nimport type * as n from 'm';\nlet r: R = new R();\nnew H(); n.a;\ntype T = typeof H;\nexport { R };", declared: { 'R#1': [1], 'R#2': [], 'H#1': [], 'n#1': [], 'H#2': [2], 'R#3': [1] }, status: { 'R#1': IMPORTED, 'R#2': OPEN, 'H#1': OPEN } },
  'a type-only import beside a value of that name': { text: "import type { A } from 'm';\nconst A = 1;\nA;\nlet a: A;", declared: { 'A#2': [2], 'A#3': [1] }, status: { 'A#2': HIDDEN, 'A#3': IMPORTED } },
  'a type-only import does not end the search for a value': { text: "import type { H } from 'm';\ndeclare global { var H: number }\nH;", declared: { 'H#-1': [2] } },
  'an import beside a declaration of its own is not only imported': { text: "import { A } from 'm'; declare namespace A { const z: 1 } A;", status: { 'A#-1': OPEN } },
  'an export under another name declares nothing': { text: 'const x = 1; export { x as fetch };\nexport interface fetch {}\nfetch;', declared: { 'fetch#-1': [] }, status: { 'fetch#-1': OPEN } },
  'an export of a type that only a comment declares': { kind: 'js', text: '/** @typedef {number} fetch */ export { fetch };', declared: { 'fetch#-1': [] } },
  'an export of a type that a comment declares in a namespace': { kind: 'js', text: '/** @typedef {number} N.T */ export { N };', declared: { 'N#-1': [] } },
  'an import beside a type of that name': { text: "import { A } from 'm';\ninterface A {}\nA();", declared: { 'A#-1': [1] }, status: { 'A#-1': IMPORTED } },
  'an export list and a shorthand property': { text: "const a = 1;\nexport { a as z };\nexport { q } from 'm';\n({ a });", declared: { 'a#1': [1], 'z#0': null, 'q#0': null, 'a#-1': [1] }, status: { 'q#0': null } },
  'an attribute of an import, by a name': { text: "const t = 'json';\nimport a from 'm' with { type: t };", declared: { 't#-1': [1] } },
};

const KEYWORDS: Readonly<Record<string, NameCase>> = {
  'JSX: a component, not an element or an attribute': { kind: 'tsx', text: 'const Box = () => null;\nconst id = 1;\nconst b = 1;\nconst x = <Box id={id}><b/></Box>;', declared: { 'Box#1': [1], 'Box#2': [1], 'id#1': null, 'id#2': [2], 'b#1': null } },
  'JSX: the closing tag of an element': { kind: 'tsx', text: 'const b = 1;\n<b></b>;', declared: { 'b#1': null, 'b#2': null }, status: { 'b#2': null } },
  'a type of another module, by its path': { text: "type T = import('m').A.B;", declared: { 'A#0': null, 'B#0': null } },
  'keywords the tree calls identifiers': { text: 'class C { m(x: typeof this) { return new.target; } }', declared: { 'this#0': null, 'target#0': null } },
  'a label': { text: 'const fetch = 1;\nfetch: for (;;) break fetch;', declared: { 'fetch#1': null, 'fetch#2': null }, status: { 'fetch#1': null, 'fetch#2': null } },
  'a member, a key, a declaration, a use': { text: 'globalThis.fetch; ({ fetch: 1 }); const fetch = 1; fetch;', status: { 'fetch#0': null, 'fetch#1': null, 'fetch#2': null, 'fetch#3': HIDDEN } },
  'a name in a comment': { kind: 'js', text: '/** @param {A} a */\nfunction f(a) { return a; }', declared: { 'a#-1': [2] } },
  'members and keys of every kind': { text: "enum E { a }\nclass C { get a() { return 1; } set a(v) {} a() {} }\nclass P { a = 1; }\ninterface I { a(): void; a: 1 }\ntype T = [a: 1];\n({ a: 1 });\nimport q from 'm' with { a: 'b' };\nexport * as a from 'm';\nexport as namespace a;", declared: Object.fromEntries(Array.from({ length: 12 }, (_, place) => [`a#${String(place)}`, null])) },
  "a parameter of a JSDoc function type": { text: 'let x: function(new: N, b: M): void;', declared: { 'new#0': null } },
  '`as const`': { text: 'let a = 1 as const;', declared: { 'const#0': null } },
};

const GLOBALS: Readonly<Record<string, NameCase>> = {
  'a global declared here, one that is not, and arguments': { text: 'export {};\ndeclare global {\n  var here: number; }\nhere;\nfetch;\nfunction f() { return arguments; }', declared: { 'here#-1': [3], 'fetch#0': [], 'arguments#0': [] }, status: { 'here#-1': OPEN, 'fetch#0': OPEN, 'arguments#0': OPEN } },
  'a global declared here beside a constant of the module': { text: 'export {};\nconst x = 1;\ndeclare global { var x: number }', declared: { 'x#0': [2], 'x#1': [3] } },
  'a global block of a module declared in a module, which adds nothing': { text: "export {}; declare module 'x' { global { var H: number } }\nH;", declared: { 'H#-1': [] } },
  "a declaration file's own, and one in a global block of a module it declares": { kind: 'dts', text: "interface Z { a: 1 }\ndeclare module 'x' {\n global { interface Z { b: 1 } }\n let q: Z; }", declared: { 'Z#0': [1, 3], 'Z#1': [1, 3], 'Z#-1': [1, 3] } },
  'a global block that adds a value to a type': { kind: 'dts', text: "interface Z {}\ndeclare module 'x' {\n global { var Z: number }\n const q: typeof Z; }", declared: { 'Z#-1': [3] } },
  'a global block that adds a type to a value': { kind: 'dts', text: "declare var Z: number;\ndeclare module 'x' {\n global { interface Z {} }\n const q: typeof Z; }", declared: { 'Z#-1': [1] } },
  'a global block inside a declared module': { kind: 'dts', text: "declare module 'x' {\n global { var zz: number; }\n const k: typeof zz; }", declared: { 'zz#1': [2] } },
  'the global type in a file that adds to it': { text: 'export {}; declare global { interface Response { a: 1 } } (r: Response) => r;', status: { 'Response#-1': OPEN } },
  'a var that replaces the global': { text: 'var fetch = mock; fetch;', status: { 'fetch#0': null, 'fetch#1': OPEN } },
  "a class expression's own name": { text: 'const C = class fetch { m() { return { fetch }; } };\nconst T = class Response { m(r: Response) {} };', declared: { 'fetch#-1': [1], 'Response#-1': [2] }, status: { 'fetch#-1': OPEN, 'Response#-1': OPEN } },
  // Whether the top level of a CommonJS file is a scope of its own is decided by what loads it.
  'CommonJS: a var taken from a `require`, which a rule finds by what declares it': { kind: 'js', text: "var fetch = require('m');\nfetch();", declared: { 'fetch#-1': [1] }, status: { 'fetch#-1': OPEN } },
  'CommonJS: a function beside `module.exports`': { kind: 'js', text: 'function fetch() {} fetch(); module.exports = 1;', status: { 'fetch#-1': OPEN } },
  'CommonJS: a var in a function, and a const': { kind: 'js', text: "function f() { var fetch = require('m'); fetch(); } const open = require('m'); open();", status: { 'fetch#-1': HIDDEN, 'open#-1': HIDDEN } },
  'an overload that no body follows': { text: 'export {}; function fetch(): any; fetch;', status: { 'fetch#-1': OPEN } },
  "a type at a script's own top level, which joins the global one": { text: 'interface Response { a: 1 } (r: Response) => r;', status: { 'Response#-1': OPEN } },
  'a constant called `arguments`, which a function has its own of': { kind: 'js', text: 'const arguments = 1; function f() { return arguments; }', declared: { 'arguments#1': [] }, status: { 'arguments#1': OPEN } },
  'JavaScript with module syntax': { kind: 'js', text: 'export {}; var fetch = 1; fetch;', status: { 'fetch#-1': HIDDEN } },
};

/** The binder has a way of its own with a `require` in JavaScript, which would lose the block. Where that way leads elsewhere, as in the last two, the status is in doubt. */
const REQUIRED: Readonly<Record<string, NameCase>> = Object.fromEntries(([
  ['a use after the block of a `require` is the global', 'async function get(url, old) {\n if (old) {\n const fetch = require("m");\n return fetch(url); }\n return fetch(url); }', { 'fetch#1': [3], 'fetch#2': [] }, { 'fetch#1': HIDDEN, 'fetch#2': OPEN }],
  ['two blocks, each with a `require`', '{ const fetch = require("a"); fetch; }\n{ const fetch = require("b"); fetch; }', { 'fetch#1': [1], 'fetch#3': [2] }, {}],
  ['a `require` in a block of a function with a parameter of that name', 'function f(fetch) {\n { const fetch = require("m"); fetch; }\n return fetch; }', { 'fetch#0': [1], 'fetch#1': [2], 'fetch#2': [2], 'fetch#3': [1] }, {}],
  ['a `require` in a block of a file that imports that name', 'import fetch from "n";\n{ const fetch = require("m"); fetch; }\nfetch;', { 'fetch#2': [2], 'fetch#3': [1] }, { 'fetch#2': OPEN, 'fetch#3': IMPORTED }],
  ['a constant after `this.a =` at the top level', 'this.fetch = 1;\nconst fetch = 2; fetch;', { 'fetch#-1': [2] }, { 'fetch#-1': OPEN }],
] as const).map(([title, text, declared, status]) => [`plain JavaScript, ${title}`, { kind: 'js' as const, text, declared, status }]));

const M = 'export {}; ';
const IN_MODULES = [
  ...fetches(OPEN, [
    'fetch;', 'declare const fetch: any; fetch;', 'declare function fetch(): any; fetch;', 'declare global { function fetch(): any } fetch;', 'declare namespace fetch { const a: 1 } fetch;',
    'namespace fetch { export type A = 1 } fetch;', 'interface fetch {} fetch;', '{ const fetch = 1; } fetch;', "import type { fetch } from 'm'; fetch;", 'namespace N { export const b = 1 } import fetch = N.b; fetch;',
    'const enum fetch { A } fetch;', '{ function fetch() {} } fetch("x")', 'const x = 1; export { x as fetch }; fetch("x")',
    'namespace N { export const fetch = 1 } namespace M { fetch("x") }',
    // TypeScript may move what a pattern declares into the body, and leave these uses where they stand.
    'function f({ fetch }: any, ...[b = fetch, c = x?.y]: any) {}', 'const f = ({ fetch, ...r }: any, b = fetch) => b;', 'function f([fetch]: any, b = () => fetch) {}', 'function f({ fetch, b }: any = { b: () => fetch }) {}',
    'for (const { ...fetch } of [fetch]);', 'for (const fetch of [fetch]);', 'for (using fetch of [() => fetch]);', 'async () => { for await (const fetch of [fetch]); }', 'for (var fetch of [fetch]);',
  ].map((text) => M + text)),
  ...fetches(OPEN, [
    'function g(a = fetch) { function fetch() {} return a } g()("x")', 'function g(a = fetch) { class fetch {} return a } g()("x")', 'function g(a = fetch) { const fetch = 1; return a } g()("x")',
    'function g(a = fetch) { var fetch = 1; return a } g()("x")', 'function g(a = fetch) { enum fetch { A } return a } g()("x")', 'const g = (a = () => fetch("x")) => { function fetch() {} return a() }; g()',
    'function g({ a = fetch }: any) { function fetch() {} return a } g({})("x")', 'class C { constructor(a = fetch) { class fetch {} (a as any)("x") } } new C()',
    'class C { [fetch("x")]() { const fetch = 1 } }', 'class C { [fetch("x")]() { function fetch() {} } }', 'class C { [fetch("x")](fetch: any) {} }', 'const o = { [fetch("x")]() { const fetch = 1 } }',
    `${D}class C { m(@D(fetch) fetch: any) {} }`, `${D}class C { @D(fetch) m(fetch: any) {} }`, `${D}class C { @D(fetch) m() { const fetch = 1 } }`, `${D}class C { m(@D(fetch) q: any) { function fetch() {} } }`,
    'switch (fetch("x") as any) { case 1: let fetch = 1 }', 'class C { a = fetch("x"); constructor(fetch: any) {} } new C(1)', 'class C { static a = fetch("x"); static fetch = 1 }',
    'enum E { A = fetch("x") as any } namespace E { export const fetch = 1 }',
  ].map((text) => M + text), 0),
  // TypeScript looks for the export or the import that a use stands for by a walk of its own, which stops at the second declaration.
  ...fetches(OPEN, [
    'export const fetch = 1; export function g(a = fetch) { function fetch() {} return a }', 'namespace N { export const fetch = 1; export function g(a = fetch) { function fetch() {} return a } }',
    'export const fetch = 1; export const o = { [fetch]() { const fetch = 1; } };', "import { fetch } from 'm'; export function g(a = fetch) { function fetch() {} return a }",
    'namespace N { export const fetch = 1 } namespace N { export function g(a = fetch) { function fetch() {} return a } }',
    // For an older target it moves the field into the constructor.
    'const fetch = 1; class C { a = fetch; constructor() { declare const fetch: any; } }',
  ].map((text) => M + text), 1),
  // It takes what a later block of a namespace declares, though nothing of it is there when the program runs, for a local.
  ...fetches(OPEN, [
    ['function fetch() {}', 'declare namespace fetch { const t: number }'], ['class fetch {}', 'declare namespace fetch { const t: number }'], ['enum fetch {}', 'declare enum fetch { B }'], ['class fetch {}', 'namespace fetch { export const enum A { B } }'],
  ].flatMap(([first, second]) => ['fetch;', 'namespace M { fetch; }'].map((use) => `${M}namespace N { export ${String(first)} } namespace N { export ${String(second)} ${use} }`))),
  ...fetches(HIDDEN, ['export interface fetch {}', 'export namespace fetch { export type A = 1 }', ''].map((second) => `${M}namespace N { export class fetch {} } namespace N { ${second} fetch; }`)),
  // Of a variable it exports it keeps no local, and rewrites the use to `N.fetch`.
  ...fetches(HIDDEN, [`${M}namespace N { export var fetch = 1; } namespace N { export declare var fetch: number; fetch; }`]),
  ...fetches(OPEN, ['interface fetch {} class C extends fetch {}'].map((text) => M + text)),
  ...fetches(HIDDEN, ['const fetch: any = 1; class C extends fetch {}'].map((text) => M + text)),
  ...fetches(OPEN, ['const fetch = 1; interface A extends fetch.a.B {}'].map((text) => M + text)),
  ...fetches(IMPORTED, ["import { fetch } from 'm'; fetch;", "import fetch from 'm'; fetch;", "import * as fetch from 'm'; fetch;", "import fetch = require('m'); fetch;", "import { fetch } from 'm'; class C { fetch() { return fetch; } }"]),
  ...fetches(HIDDEN, [
    'const fetch = 1; fetch;', 'function fetch() {} fetch;', 'class fetch {} fetch;', 'enum fetch { A } fetch;', 'const { a: { fetch } } = { a: { fetch: 1 } }; fetch;', '((fetch?: any) => { fetch; })();',
    'try { throw 1 } catch (fetch) { fetch; }', '(() => { var fetch; fetch; })();', '(function fetch() { fetch; })();', 'class fetch { m(a = fetch) {} }', 'class fetch { [fetch as any]() {} }',
    // A member of that name is in no scope.
    'const fetch = 1; class C { fetch() { return fetch; } }', 'export const fetch = 1; class C { fetch = 1; a = fetch; }', 'export const fetch = 1; export function g(a = fetch) { return a }',
    'const f = ({ fetch, a = fetch }: any) => a;', 'const f = (fetch: any, a = fetch) => a;', 'const f = ({ fetch, ...r }: any) => fetch;', 'for (const { ...fetch } of []) fetch;', 'try {} catch ({ ...fetch }) { fetch; }',
    'using fetch = null as any; fetch;', 'const { fetch } = globalThis; fetch("x")', 'const C = class { static a = 1; }; const fetch = 1; ({ fetch });',
  ].map((text) => M + text)),
];

const IN_SCRIPTS = [
  ...fetches(OPEN, ['var fetch; fetch;', 'function fetch() {} fetch;', 'enum fetch { A } (fetch as any)("x")', 'namespace fetch { export const a = 1 } (fetch as any)("x")', 'using fetch = null as any; fetch;', 'using a = null as any; const fetch = 1; fetch;', 'const x = 1; using a = null as any; const fetch = 1; fetch;', 'await using a = null as any; const fetch = 1; fetch;',
    'try {} catch ({ fetch, ...r }) { fetch; }', '{ try {} catch ({ fetch }) { fetch; } }']),
  // Code that is not strict sees a block's function outside the block.
  ...fetches(OPEN, ['let fetch = 1; function f() { { function fetch() {} } fetch; }']),
  ...fetches(HIDDEN, ['let fetch = 1; fetch;', 'class fetch {} (fetch as any)("x")', 'const fetch = 1; (fetch as any)("x")', 'function f() { var fetch; fetch; }', 'try {} catch (fetch) { fetch; }', 'namespace N { var fetch; fetch; }', 'class C { static { var fetch; fetch; } }', '() => { try {} catch ({ ...fetch }) { fetch; } }']),
  ...fetches(OPEN, [
    '{ static a = see({ fetch }); }', '{ static { ({ fetch }); } }', '{ #a() { return { fetch }; } }', '{ [fetch as any]() {} }', '{ static [fetch as any] = 1; }', '{ @D(fetch) m() {} }', '{ m(@D(fetch) a: any) {} }', '{ m() { return fetch; } }',
    '{ a = fetch; }', '{ @D(1) a = fetch; }', '{ accessor a = fetch; }', '{ m(a = fetch) {} }', 'extends (fetch as any) {}', 'extends (fetch as any) { @D(1) m() {} }', '{ static { fetch; } }', '{ [(class { m() { return 1 } }) as any]() { return fetch; } }',
  ].map((rest) => `const C = class fetch ${rest};`)),
  ...fetches(OPEN, ['const C = @D(fetch) class fetch {};'], 0),
];
const INSIDE_WITH: Readonly<Record<string, NameCase>> = { 'a parameter, inside `with`': { kind: 'js', text: 'function g(fetch) { with (globalThis) { fetch("x") } } g(1)', status: { 'fetch#1': OPEN } } };

/** Uses in types: what it is in a module. */
const AS_TYPES = ([
  [OPEN, ['(r: Response) => r;', 'const Response = 1; (r: Response) => r;', 'function f(r: Response) { type Response = 1; }', 'function f(r: Response) { class Response {} }'], 0],
  [IMPORTED, ["import { Response } from 'm'; (r: Response) => r;"], -1],
  [OPEN, ['const c = class Response { r: Response };'], -1],
  [HIDDEN, ['interface Response {} (r: Response) => r;', 'export interface Response {} (r: Response) => r;', 'export const Response = 1; export type Response = 1; (r: Response) => r;', 'type Response = 1; (r: Response) => r;', 'class Response {} (r: Response) => r;', 'enum Response { A } (r: Response) => r;', 'function f<Response>(r: Response) {}'], -1],
] as const).flatMap(([status, texts, place]) => texts.map((text): [string, NameCase] => [`${text} (${status})`, { text: M + text, status: { [`Response#${String(text.startsWith('const R') ? -1 : place)}`]: status } }]));

/** A namespace, in a type and in `import a = N`, which leaves a value behind. */
const NAMESPACES: Readonly<Record<string, NameCase>> = {
  "a namespace at a script's own top level, which joins the global one": { text: 'namespace fetch { export type Q = 1 } let x: fetch.Q;', status: { 'fetch#-1': OPEN } },
  'a namespace that is imported': { text: "import * as fetch from 'm'; let x: fetch.Q;", status: { 'fetch#-1': IMPORTED } },
  'a namespace of a module, in a type': { text: `${M}namespace fetch { export type Q = 1 } let x: fetch.Q;`, status: { 'fetch#-1': HIDDEN } },
  'a declared namespace of a module, in a type': { text: `${M}declare namespace fetch { type Q = 1 } let x: fetch.Q;`, status: { 'fetch#-1': HIDDEN } },
  ...Object.fromEntries(['declare namespace fetch { const b: 1 }', 'declare module fetch { const b: 1 }', 'namespace fetch {}', 'declare namespace fetch { const b: 1 } namespace fetch { export type Q = 1 }'].flatMap((declared) =>
    [`${M}${declared} USE`, `namespace M { ${declared} USE }`, `namespace M { export ${declared} USE }`].flatMap((text) => ['import a = fetch;', 'import a = fetch.b;'].map((use) => fetches(OPEN, [text.replace('USE', use)])[0] as readonly [string, NameCase])))),
};

/** Types in a decorated class, which `emitDecoratorMetadata` makes values of. */
const IN_DECORATED = [
  // Nothing else uses the import, so TypeScript drops it, and keeps the key for the decorator.
  ...fetches(OPEN, [
    "import type { fetch } from './mk'; export class C { @d declare [fetch]: string }", "import type { fetch } from './mk'; export abstract class C { @d abstract [fetch]: string }", "import { type fetch } from './mk'; export class C { @d declare [fetch]: string }",
    "import type { fetch } from './mn'; export class C { @d declare [fetch.k]: string }", "import type * as fetch from './mk'; export class C { @d declare [fetch.b]: string }", "import { fetch } from './mk'; export class C { @d declare [fetch]: string }",
    "import { fetch } from './mk'; export class C { @d static declare [fetch]: string }", "import { fetch } from './mk'; export abstract class C { @d abstract accessor [fetch]: string }", "import { fetch } from './mk'; export const C = class { declare [(fetch)]: string }",
  ]),
  ...fetches(IMPORTED, ["import { fetch } from './mk'; export class C { @d [fetch]: string }", "import { fetch } from './mk'; export class C { @d(fetch) declare a: string }", "import { fetch } from './mk'; export abstract class C { abstract a: string; [fetch]() {} }"]),
  ...fetches(OPEN, [
    'declare class fetch {} class C { @d(1) p!: fetch; }', 'interface fetch {} declare const fetch: { new(): fetch }; class C { @d(1) p!: fetch; }', 'declare namespace fetch { class b {} } class C { @d(1) p!: fetch.b; }',
    'declare class fetch {} class C { @d(1) m(): fetch {} }', 'declare class fetch {} class C { m(@d(1) a: 1, b: fetch) {} }', 'declare class fetch {} @d(1) class C { constructor(a: fetch) {} }', 'declare class fetch {} class C { @d(1) get p() {} set p(v: fetch) {} }',
    'declare class fetch {} class C { @d(1) p!: fetch | null; }', 'class C { @d(1) m<fetch>(a: fetch) {} }', 'interface fetch {} class C { @d(1) p!: fetch; }',
  ].map((text) => M + text)),
  ...fetches(HIDDEN, [
    'class fetch {} class C { @d(1) p!: fetch; }', 'enum fetch { A } class C { @d(1) p!: fetch; }', 'declare class fetch {} class C { p!: fetch; }', 'declare class fetch {} class C { @d(1) m() { let a: fetch; } }', 'declare class fetch {} class C { @d(1) m() {} } let a: fetch;',
  ].map((text) => M + text)),
];

export const NAME_CASES: ReadonlyMap<string, NameCase> = new Map([
  ...[SCOPES, MEANINGS, IMPORTS, KEYWORDS, GLOBALS, REQUIRED, NAMESPACES, INSIDE_WITH].flatMap((each) => Object.entries(each)), ...IN_MODULES, ...IN_SCRIPTS, ...AS_TYPES, ...IN_DECORATED,
]);

/** Where the answers for one case are not what it says. */
export function faultsOf({ kind = 'ts', text, declared = {}, status = {} }: NameCase, typescript?: TypeScriptOfNames): string[] {
  const { tree, names, at } = namesIn(kind, text, typescript);
  const placed = (key: string): ts.Identifier => {
    const [name = '', place] = key.split('#');
    return at(name, Number(place));
  };
  const linesOf = (name: ts.Identifier): readonly number[] | null => names.declarationsOf(name)?.map((each) => tree.getLineAndCharacterOfPosition(each.getStart(tree)).line + 1) ?? null;
  const faults: string[] = [];
  const check = (key: string, wanted: unknown, answer: (name: ts.Identifier) => unknown): void => {
    const got = JSON.stringify(answer(placed(key)));
    if (got !== JSON.stringify(wanted)) faults.push(`${key} is ${got}, not ${JSON.stringify(wanted)}`);
  };
  for (const [key, wanted] of Object.entries(declared)) check(key, wanted, linesOf);
  for (const [key, wanted] of Object.entries(status)) check(key, wanted, names.globalStatus);
  return faults;
}
