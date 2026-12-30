/**
 * Programs where a second declaration of `fetch` stands between a use and the one that answers for it. TypeScript finds a
 * use it must rewrite, one of an export or an import, by a walk of its own, which may stop at the second. Each is a module.
 */

import { usedIn, WAY_NAMES, type WAYS } from './name-programs.js';

type Language = 'ts' | 'js';
/** One module, and how it is compiled: older targets move more, and what is checked is emitted from more than its text. */
export interface GridProgram { readonly text: string; readonly kind: Language; readonly target: 'ES2015' | 'ES2019' | 'ES2022'; readonly isChecked: boolean; /** What it is made of: what declares the name, where the use stands to the second declaration, that one, and how the use is written. */ readonly outer: string; readonly place: string; readonly second: string; readonly way: keyof typeof WAYS }
type Texts = Readonly<Record<string, string>>;

const VALUE = '((q) => q)(1)';
/** What declares it in a module or a namespace. */
const EITHER = {
  exportConst: `export const fetch = ${VALUE};`, exportLet: `export let fetch = ${VALUE};`, exportVar: `export var fetch = ${VALUE};`, exportBare: 'export let fetch;', exportObject: 'export const { fetch } = { fetch: 1 };',
  exportDeep: 'export const { a: [fetch] } = { a: [1] };', exportRest: 'export const { ...fetch } = { a: 1 };', exportFunction: 'export function fetch() {}', exportClass: 'export class fetch {}', localConst: `const fetch = ${VALUE};`,
  localVar: `var fetch = ${VALUE};`, localFunction: 'function fetch() {}', localClass: 'class fetch {}',
} satisfies Texts;
const EITHER_TYPED: Texts = {
  exportEnum: 'export enum fetch { A }', exportNamespace: 'export namespace fetch { export const a = 1 }', exportMerged: 'export interface fetch {} export const fetch = 1;', exportWithType: 'export const fetch = 1; export type fetch = 1;',
  localEnum: 'enum fetch { A }',
};
/** What only the top level of a module can hold. */
const TOP = {
  exportAfter: 'const fetch = 1; export { fetch };', exportAs: 'let fetch = 1; export { fetch as other };', exportTwice: 'export const fetch = 1; export { fetch as other };', exportDefaultFunction: 'export default function fetch() {}',
  exportDefaultClass: 'export default class fetch {}', exportDefaultName: 'const fetch = 1; export default fetch;', importNamed: 'import { fetch } from "m";', importAs: 'import { b as fetch } from "m";', importDefault: 'import fetch from "m";',
  importSpace: 'import * as fetch from "m";', importExport: 'import { fetch } from "m"; export { fetch };',
} satisfies Texts;
const TOP_TYPED: Texts = {
  importRequire: 'import fetch = require("m");', exportImportRequire: 'export import fetch = require("m");', exportEquals: 'const fetch = 1; export = fetch;', importTypeMerged: 'import type { T } from "m"; export const fetch = 1 as T;',
};
/** The binder takes `fetch.a = 1` for a declaration in plain JavaScript. */
const TOP_PLAIN: Texts = {
  exportClassMember: 'export class fetch {} fetch.a = 1;', exportConstMember: 'export const fetch = () => 1; fetch.a = 1;', exportFunctionMember: 'export function fetch() {} fetch.prototype.a = 1;', localClassMember: 'class fetch {} fetch.a = 1;',
  importMember: 'import fetch from "m"; fetch.a = 1;',
};

/** The second declaration. */
const SECOND: Texts = {
  none: '', function: 'function fetch() {}', const: 'const fetch = 1;', let: 'let fetch;', var: 'var fetch = 1;', bareVar: 'var fetch;', class: 'class fetch {}', object: 'const { fetch } = { fetch: 1 };', varRest: 'var { ...fetch } = {};',
  nestedVar: 'if (0) { var fetch = 1; }', nestedConst: 'if (0) { const fetch = 1; }', nestedFunction: 'if (0) { function fetch() {} }', loop: 'for (var fetch of []);', caught: 'try {} catch (fetch) {}', expression: '(function fetch() {}); (class fetch {});',
};
const SECOND_TYPED: Texts = {
  enum: 'enum fetch { A }', constEnum: 'const enum fetch { A }', interface: 'interface fetch {}', type: 'type fetch = 1;', declare: 'declare const fetch: any;', declareFunction: 'declare function fetch(): any;', declareClass: 'declare class fetch {}',
  overload: 'function fetch(): any; function fetch() {}',
};
const SECOND_PLAIN: Texts = {
  require: 'const fetch = require("y");', nestedRequire: 'if (0) { const fetch = require("y"); }', nestedRequireMember: 'if (0) { var { fetch } = require("y"); }', loopRequire: 'for (;0;) { let fetch = require("y").fetch; }',
  thisMember: 'this && (this.fetch = 1);', exportsMember: 'exports.fetch = 1;', typedef: '/** @typedef {number} fetch */ ;', prototype: 'function q() {} q.fetch = 1; q.prototype.fetch = 1;', enumTag: '/** @enum {number} */ const q = {}; q.fetch = 1;',
};
/** What only a namespace can hold beside those. */
const SECOND_IN_SPACE: Texts = {
  namespace: 'namespace fetch { export const a = 1 }', typeNamespace: 'namespace fetch { export type A = 1 }', alias: 'import fetch = L.a;', aliasType: 'import fetch = L.T;', exportConst: 'export const fetch = 2;',
  exportFunction: 'export function fetch() {}', exportType: 'export type fetch = 1;',
};

/** Where the use, `U`, stands to the second, `D`. */
const PLACES: Texts = {
  body: 'function f() { D U; } f();', bodyBefore: 'function f() { U; D } f();', closure: 'function f() { D return () => U; } f()();', innerBlock: 'function f() { D { U; } } f();', afterBlock: 'function f() { { D } U; } f();',
  loopBody: 'function f() { for (const a of [1]) { D U; } } f();', switchCase: 'function f() { switch (1) { case 2: D default: U; } } f();', parameter: 'function f(a = U) { D } f();', parameterTwo: 'function f(a, b = U) { D } f();',
  parameterArrow: 'const f = (a = U) => { D }; f();', parameterExpression: 'const f = function (a = U) { D }; f();', parameterNamed: 'const f = function fetch(a = U) { D }; f();', parameterClosure: 'function f(a = () => U) { D a(); } f();',
  parameterInner: 'function f(a = (b = U) => b) { D a(); } f();', parameterFunction: 'function f(a = function () { U; }) { D a(); } f();', parameterClass: 'function f(a = class { static x = U; }) { D } f();',
  parameterMember: 'function f(a = { m() { U; } }) { D a.m(); } f();', parameterKey: 'function f({ [String(U)]: a }) { D } f({});', parameterPattern: 'function f({ a = U }) { D } f({});', parameterCoalesce: 'function f(a = U, b = a ?? 1) { D } f();',
  parameterChain: 'function f(a = U, b = a?.x) { D } f();', parameterRest: 'function f(a = U, { ...b } = {}) { D } f();', parameterStatic: 'function f(a = U, b = class { static x = 1; }) { D } f();', generator: 'function* f(a = U) { D } f().next();',
  async: 'async function f(a = U) { D } f().catch(String);', asyncArrow: 'const f = async (a = U) => { D }; f().catch(String);', asyncGenerator: 'async function* f(a = U) { D } f().next().catch(String);', asyncBody: 'async function f() { D U; } f().catch(String);',
  methodParameter: 'class C { m(a = U) { D } } new C().m();', constructorParameter: 'class C { constructor(a = U) { D } } new C();', constructorBoth: 'class C { x = 1; constructor(a = U) { D } } new C();',
  setterParameter: '({ set x(a) { }, m(a = U) { D } }).m();', staticParameter: 'class C { static m(a = U) { D } } C.m();', privateParameter: 'class C { static #m(a = U) { D } static x = C.#m(); }', computedMethod: 'class C { [U]() { D } }',
  computedStatic: 'class C { static [U]() { D } }', computedObject: '({ [U]() { D } });', computedGetter: '({ get [U]() { D return 1; } });', computedSetter: '({ set [U](a) { D } });', computedGenerator: '({ *[U]() { D } });',
  computedAsync: '({ async [U]() { D } });', computedField: 'class C { [U] = () => { D }; }', computedStaticField: 'class C { static [U] = (() => { D })(); }', computedProperty: '({ [U]: () => { D } });', computedClosure: '({ [(() => U)()]() { D } });',
  computedInParameter: 'function f(a = { [U]() { D } }) {} f();', computedSuper: 'class C extends Object { [U]() { D } y = 1; }', field: 'class C { x = U; constructor() { D } } new C();', staticField: 'class C { static x = U; static m() { D } }',
  staticBlock: 'class C { static { D U; } }', afterStaticBlock: 'class C { static { D } static x = U; }', heritage: 'class C extends (U, Object) { m() { D } }', forOf: 'function f() { for (const a of [U]) { D } } f();',
  forHead: 'function f() { for (let i = U; i; i = 0) { D } } f();', forIn: 'function f() { for (const a in { x: U }) { D } } f();', switchOn: 'function f() { switch (U) { default: D } } f();',
  catchBody: 'function f() { try { throw 1 } catch (e) { D U; } } f();', catchPattern: 'function f() { try { throw {} } catch ({ a = U }) { D } } f();', finally: 'function f() { try { D } finally { U; } } f();',
  label: 'function f() { x: { D U; } } f();', sibling: 'function g() { D } function f() { U; } g(); f();', outer: 'function g() { D } U;', nestedFunctionParameter: 'function g() { D function f(a = U) {} f(); } g();',
  nestedBoth: 'function g(b = 1) { D function f(a = U) { D } f(); } g();', template: 'const f = (a = `${U}`) => { D }; f();', comma: 'const f = (a = (0, U)) => { D }; f();',
  // A member of a class of that name is in no scope.
  besideMethod: 'class C { fetch() {} m(a = U) { D } } new C().m();', besideField: 'class C { fetch = 1; x = U; constructor() { D } } new C();', besideStatic: 'class C { static fetch = 1; static { U; } static m() { D } }',
  besideGetter: 'class C { get fetch() { return 1; } [U]() { D } }', withinMethod: 'class C { fetch() { D U; } } new C().fetch();',
};
const PLACES_TYPED: Texts = { besideParameterProperty: 'class C { x = U; constructor(public fetch = 1) { D } } new C();' };
const L = 'namespace L { export const a = 1; export type T = 1 }';
const PLACES_IN_SPACE: Texts = {
  inNamespace: `${L} namespace Q { D U; }`, inNamespaceFunction: `${L} namespace Q { D export function f(a = U) {} f(); }`, afterNamespace: `${L} namespace Q { D } U;`, inMergedNamespace: `${L} namespace Q { D } namespace Q { U; }`,
  enumMember: 'enum E { x = U as any }',
};
/** The first block of a namespace exports the name, and the second, where the use is, declares it again without a value: TypeScript may take that for a local. */
const FIRST_BLOCKS = ['export function fetch() {}', 'export class fetch {}', 'export enum fetch { A }', 'export const fetch = () => 1;', 'export var fetch = () => 1;', 'export const enum fetch { A }'];
const SPLIT = ['D U;', 'D namespace R { U; }', 'D export function f(a = U) {} f();', 'U; D'];
const PLACES_SPLIT: Texts = Object.fromEntries(FIRST_BLOCKS.flatMap((first) => SPLIT.map((rest) => [`${first} ${rest}`, `namespace Q { ${first} } namespace Q { ${rest} }`])));
const SECOND_WITHOUT_VALUE: Texts = {
  none: '', declareNamespace: 'export declare namespace fetch { const t: number; }', declareEnum: 'export declare enum fetch { B }', constEnumInside: 'export namespace fetch { export const enum M { A } }', typeInside: 'export namespace fetch { export type T = 1 }',
  empty: 'export namespace fetch {}', valueInside: 'export namespace fetch { export const t = 1 }', interface: 'export interface fetch {}', declareClass: 'export declare class fetch {}', declareFunction: 'export declare function fetch(): any;', declareVar: 'export declare var fetch: any;', local: 'declare namespace fetch { const t: number; }',
  enum: 'export enum fetch { C = 3 }', constEnum: 'export const enum fetch { C = 3 }',
};

const inside = (declared: Texts): string[] => Object.values(declared).flatMap((text) => ['', 'export '].map((before) => `${before}namespace N { ${text} BODY }`));
/** What declares it, around `BODY`. */
const outersOf = (kind: Language): string[] => [
  ...Object.values({ ...EITHER, ...TOP, ...(kind === 'js' ? TOP_PLAIN : { ...EITHER_TYPED, ...TOP_TYPED }) }).map((text) => `${text} BODY`),
  ...[EITHER.exportConst, EITHER.exportObject, EITHER.exportFunction, TOP.importNamed].map((text) => `BODY ${text}`),
  ...(kind === 'js' ? [] : [
    ...inside({ ...EITHER, ...EITHER_TYPED }), 'namespace N { export const fetch = 1; } namespace N { BODY }', 'namespace N { export function fetch() {} } namespace N { BODY }', 'namespace N { export const fetch = 1; export namespace M { BODY } }',
    'namespace N.M { export const fetch = 1; BODY }', 'export const fetch = 1; namespace N { BODY }',
  ]),
];
const secondsOf = (kind: Language): Texts => ({ ...SECOND, ...(kind === 'js' ? SECOND_PLAIN : SECOND_TYPED) });
/** The places, each list with the declarations it can hold. */
const placesOf = (kind: Language): (readonly [places: Texts, seconds: Texts])[] =>
  kind === 'js' ? [[PLACES, secondsOf(kind)]] : [[{ ...PLACES, ...PLACES_TYPED }, secondsOf(kind)], [PLACES_IN_SPACE, { ...secondsOf(kind), ...SECOND_IN_SPACE }], [PLACES_SPLIT, SECOND_WITHOUT_VALUE]];

const useOf = (kind: Language, way: keyof typeof WAYS): string => (kind === 'js' ? usedIn(way).replaceAll(/ as any|: any/g, '') : usedIn(way));
function moduleOf(outer: string, place: string, second: string, use: string): string {
  const text = outer.replace('BODY', () => place.replaceAll(/\bD\b/g, () => second).replace(/\bU\b/, () => use));
  return /\b(?:im|ex)port\b/.test(outer) ? text : `${text} export {};`;
}

/**
 * Every place with every second declaration, once: what is outside them, the form of the use and how it is compiled are taken by turns.
 * Each has a turn of its own, or two of them would only ever meet in some combinations: `pairsLeftOut` counts that.
 */
export function gridPrograms(kind: Language): GridProgram[] {
  const outers = outersOf(kind);
  return placesOf(kind).flatMap(([places, seconds], list) => Object.entries(places).flatMap(([place, template], row) => Object.entries(seconds).map(([name, second], column): GridProgram => {
    const outer = (row * 5 + column) % outers.length;
    const way = WAY_NAMES[(row + column + Math.floor(row / 2)) % WAY_NAMES.length] ?? 'call';
    return {
      kind, way, outer: String(outer), place: `${String(list)} ${place}`, second: `${String(list)} ${name}`, text: moduleOf(outers[outer] ?? 'BODY', template, second, useOf(kind, way)),
      target: (['ES2015', 'ES2019', 'ES2022'] as const)[(row + column) % 3] ?? 'ES2015', isChecked: (row + Math.floor(column / 2)) % 2 === 0,
    };
  })));
}
