/** Programs that declare `fetch` and use it, one for each form of declaration in each place. `see(fetch)` is the use. */

/** What declares it. */
export const FORMS = {
  var: 'var fetch: any = 1;',
  bareVar: 'var fetch: any;',
  let: 'let fetch: any = 1;',
  const: 'const fetch: any = 1;',
  function: 'function fetch() {}',
  class: 'class fetch {}',
  enum: 'enum fetch { A }',
  constEnum: 'const enum fetch { A }',
  declareConst: 'declare const fetch: any;',
  declareVar: 'declare var fetch: any;',
  declareFunction: 'declare function fetch(): any;',
  declareClass: 'declare class fetch {}',
  declareEnum: 'declare enum fetch { A }',
  declareNamespace: 'declare namespace fetch { const a: 1 }',
  overload: 'function fetch(): any; function fetch() {}',
  namespace: 'namespace fetch { export const a = 1 }',
  typeNamespace: 'namespace fetch { export type A = 1 }',
  interface: 'interface fetch {}',
  type: 'type fetch = 1;',
  object: 'var { fetch }: any = { fetch: 1 };',
  objectConst: 'const { a: { fetch } }: any = { a: { fetch: 1 } };',
  array: 'let [fetch]: any = [1];',
  rest: 'const { ...fetch }: any = {};',
  besideRest: 'const { fetch, ...r }: any = {};',
  nested: '{ var fetch: any = 1; }',
  nestedFunction: '{ function fetch() {} }',
  nestedLet: '{ let fetch = 1; }',
  loop: 'for (var fetch of [1] as any[]);',
  loopConst: 'for (const fetch of [1]);',
  caught: 'try { throw 1 } catch (fetch) { var fetch: any = 2; }',
  alias: 'namespace L { export const a = 1 } import fetch = L.a;',
} as const;

/** Where the use stands to the declaration, `D`. */
const PLACES = {
  after: 'D see(fetch);',
  before: 'see(fetch); D',
  function: 'function f() { D see(fetch); } f();',
  functionBefore: 'function f() { see(fetch); D } f();',
  arrow: '(() => { D see(fetch); })();',
  closure: 'function f() { D return () => see(fetch); } f()();',
  parameter: 'function f(a: any = see(fetch)) { D } f();',
  parameterArrow: 'const f = (a: any = see(fetch)) => { D }; f();',
  parameterClosure: 'function f(a: any = () => see(fetch)) { D a(); } f();',
  parameterPattern: 'function f({ a = see(fetch) }: any) { D } f({});',
  parameterKey: 'function f({ [String(see(fetch))]: a }: any) { D } f({});',
  parameterInner: 'function f(a: any = (b: any = see(fetch)) => b) { D a(); } f();',
  computedMethod: 'class C { [see(fetch) as any]() { D } }',
  computedObject: '({ [see(fetch) as any]() { D } });',
  computedGetter: '({ get [see(fetch) as any]() { D return 1; } });',
  computedField: 'class C { [see(fetch) as any] = () => { D }; }',
  methodParameter: 'class C { m(a: any = see(fetch)) { D } } new C().m();',
  constructorParameter: 'class C { constructor(a: any = see(fetch)) { D } } new C();',
  setterParameter: '({ set x({ a = see(fetch) }: any) { D } }).x = {};',
  generator: 'function* g(a: any = see(fetch)) { D } g().next();',
  async: 'async function g(a: any = see(fetch)) { D } g().catch(String);',
  block: '{ D see(fetch); }',
  afterBlock: '{ D } see(fetch);',
  afterBlockInFunction: 'function f() { { D } see(fetch); } f();',
  innerBlock: 'function f() { D { see(fetch); } } f();',
  staticBlock: 'class C { static { D see(fetch); } }',
  afterStaticBlock: 'class C { static { D } static x = see(fetch); }',
  field: 'class C { x = see(fetch); constructor() { D } } new C();',
  heritage: 'class C extends (see(fetch), Object) { m() { D } }',
  switchOn: 'switch (see(fetch)) { default: D }',
  switchCase: 'switch (1 as any) { case 2: D default: see(fetch); }',
  forOf: 'for (const a of [see(fetch)]) { D }',
  forBody: 'for (const a of [1]) { D see(fetch); }',
  finally: 'try { D } finally { see(fetch); }',
  catchBody: 'try { throw 1 } catch (e) { D see(fetch); }',
  catchPattern: 'try { throw {} } catch ({ a = see(fetch) }: any) { D }',
  label: 'x: { D see(fetch); }',
  namespace: 'namespace N { D see(fetch); }',
  otherNamespace: 'namespace N { D } namespace N { see(fetch); }',
  afterNamespace: 'namespace N { D } see(fetch);',
  with: 'with (globalThis) { see(fetch); } D',
  withInside: 'with (globalThis) { D see(fetch); }',
  inWithFunction: 'function f() { D with (globalThis) { see(fetch); } } f();',
} as const;

/** What a parameter, a `catch` or a loop may declare it by. An object rest is what an older target has no form for. */
const PATTERNS = { name: 'fetch', object: '{ fetch }', array: '[fetch]', deep: '{ a: [fetch] = [1] }', rest: '{ ...fetch }', besideRest: '{ fetch, ...r }', restInArray: '[{ ...fetch }]' } as const;

/** Where such a pattern, `P`, stands to the use. TypeScript may move either into the body for an older target. */
const BINDINGS = {
  body: 'function f(P: any) { see(fetch); } f([1]);',
  later: 'function f(P: any, a: any = see(fetch)) {} f([1]);',
  laterClosure: 'function f(P: any, a: any = () => see(fetch)) { a(); } f([1]);',
  earlier: 'function f(a: any = () => see(fetch), P: any = [1]) { a(); } f();',
  laterPattern: 'function f(P: any, { a = see(fetch) }: any) {} f([1], {});',
  laterRest: 'function f(P: any, { ...a }: any = see(fetch)) {} f([1]);',
  between: 'function f({ ...a }: any, b: any = () => see(fetch), P: any = [1]) { b(); } f({});',
  restParameter: 'function f(P: any, ...[a = see(fetch), b = (0 as any)?.x]: any) {} f([1]);',
  hoisted: 'function f(P: any, a: any = see(fetch), b: any = (0 as any)?.x ?? 1) {} f([1]);',
  ownDefault: 'function f(P: any = ((q: any) => (q(), [1]))(() => see(fetch))) {} f();',
  arrow: 'const f = (P: any, a: any = see(fetch)) => a; f([1]);',
  method: 'class C { m(P: any, a: any = see(fetch)) {} } new C().m([1]);',
  constructor: 'class C { x = 1; constructor(P: any, a: any = see(fetch)) {} } new C([1]);',
  async: 'async function f(P: any, a: any = see(fetch)) {} f([1]).catch(String);',
  generator: 'function* f(P: any, a: any = see(fetch)) {} f([1]).next();',
  asyncGenerator: 'async function* f(P: any, a: any = see(fetch)) {} f([1]).next().catch(String);',
  asyncGeneratorRest: 'async function* f(P: any, ...[a = see(fetch)]: any) {} f([1]).next().catch(String);',
  caught: 'try { throw [1]; } catch (P: any) { see(fetch); }',
  caughtInBlock: '{ try { throw [1]; } catch (P: any) { (() => see(fetch))(); } }',
  caughtInFunction: 'function f() { try { throw [1]; } catch (P: any) { see(fetch); } } f();',
  over: 'for (const P of [see(fetch)] as any);',
  overLet: 'for (let P of [see(fetch)] as any);',
  overClosure: 'for (const P of ((q: any) => (q(), [[1]]))(() => see(fetch)) as any);',
  overLate: 'for (const P of (function* () { yield [1]; see(fetch); })() as any);',
  overVar: 'function f() { for (var P of [see(fetch)] as any); } f();',
  overInAsync: '(async () => { for await (const P of [see(fetch)] as any); })().catch(String);',
  overBody: 'for (const P of [[1]] as any) see(fetch);',
  overBodyInAsync: '(async () => { for await (const P of [[1]] as any) see(fetch); })().catch(String);',
  statement: 'function f() { const P: any = ((q: any) => (q(), [1]))(() => see(fetch)); } f();',
} as const;

/** Each binds the name in a way of its own, or stands where no pair of the two above does. `DECORATOR` is one that does nothing. */
const OTHERS = [
  'function f(fetch: any) { see(fetch); } f(1);',
  'function f(fetch: any, a: any = see(fetch)) {} f(1);',
  'function f(a: any = see(fetch), fetch?: any) {} f();',
  'function f(fetch: any, a: any = see(fetch)) { var fetch: any = 2; } f(1);',
  'function f(a: any = see(fetch), fetch: any = 1) { function fetch() {} } f();',
  '((fetch?: any) => see(fetch))();',
  '(({ fetch }: any) => see(fetch))({});',
  '((...fetch: any[]) => see(fetch))();',
  '({ [see(fetch) as any](fetch: any) {} });',
  'class C { [see(fetch) as any](fetch: any) {} }',
  'class C { m(fetch: any) { see(fetch); } } new C().m(1);',
  'function fetch(a: any = see(fetch)) {} fetch();',
  '(function fetch(a: any = see(fetch)) { })();',
  '(function fetch(a: any = see(fetch)) { function fetch() {} })();',
  '(function fetch() { see(fetch); })();',
  '(class fetch { static x = see(fetch); });',
  'class fetch { static x = see(fetch); }',
  'class fetch { [see(fetch) as any]() {} }',
  'const C = class { [see(fetch) as any](fetch: any) { const x = 1; } };',
  'class C { x = see(fetch); constructor(fetch: any) {} } new C(1);',
  'class C { constructor(public fetch: any) { see(fetch); } } new C(1);',
  'try { throw 1 } catch (fetch) { see(fetch); }',
  'try { throw 1 } catch (fetch) {} see(fetch);',
  'for (const fetch of [1]) see(fetch);',
  'for (const fetch of [see(fetch)]);',
  'for (let fetch = 1, a = 1; a; a = 0) see(fetch);',
  'for (var fetch of [1] as any[]); see(fetch);',
  'enum E { fetch, B = see(fetch) as any }',
  'for (using fetch of [() => see(fetch), null] as any);',
  'for (using fetch of (see(fetch), [null]) as any);',
  'for (using fetch of [null]) see(fetch);',
  '(async () => { for (await using fetch of (see(fetch), [null]) as any); })().catch(String);',
  '(async () => { for await (using fetch of (see(fetch), [null]) as any); })().catch(String);',
  'for (using fetch = ((q: any) => (q(), null))(() => see(fetch)); false;);',
  'function f(...{ fetch, ...r }: any) { see(fetch); } f();',
  'function f({ fetch, a = see(fetch), ...r }: any) {} f({});',
  'function f({ a = () => see(fetch), ...fetch }: any) { a(); } f({});',
  'function f(fetch: any) { with (globalThis) { see(fetch); } } f(1);',
  'var fetch: any = see(fetch);',
  'const o = { fetch() { see(fetch); } }; o.fetch();',
  'const o = { fetch: 1, a: see(fetch) };',
  'see(fetch);',
  'fetch: { see(fetch); }',
  "function f() { eval('var fetch = 1'); see(fetch); } f();",
  '(class fetch { [see(fetch) as any] = 1; });',
  '(class fetch { static [see(fetch) as any] = 1; });',
  '(class fetch { [see(fetch) as any]() {} });',
  '(class fetch { accessor [see(fetch) as any] = 1; });',
  'const C = class fetch { [see(fetch) as any] = 1; };',
  'const C = class fetch extends (see(fetch), Object) {};',
  'const C = class fetch extends (see(fetch), Object) { static x = 1; };',
  'const C = class fetch extends (see(fetch), Object) { [String(1)] = 1 };',
  'class fetch { [see(fetch) as any] = 1; }',
  'class fetch { static [see(fetch) as any] = 1; }',
  'function f() { class fetch { [see(fetch) as any] = 1; } } f();',
  'DECORATOR const C = @d(see(fetch)) class fetch {};',
  'DECORATOR @d(see(fetch)) class fetch {}',
  'DECORATOR const C = class fetch { @d(see(fetch)) m() {} };',
  'DECORATOR const C = @d(see(fetch)) class fetch { static x = 1; };',
  'DECORATOR const C = class fetch { @d(1) [see(fetch) as any] = 1; };',
  'DECORATOR const C = @d(1) class fetch { static x = see(fetch); };',
  'DECORATOR const C = @d(1) class fetch extends (see(fetch), Object) {};',
  'DECORATOR class C { m(@d(see(fetch)) fetch: any) {} }',
  'DECORATOR class C { @d(see(fetch)) m(fetch: any) {} }',
  'namespace N { export const fetch: any = 1; } namespace N { see(fetch); }',
  'namespace N { export function fetch() {} } namespace N { see(fetch); }',
  'namespace N { export class fetch {} } namespace N { see(fetch); }',
  'namespace N { export enum fetch { A } } namespace N { see(fetch); }',
  'namespace N { see(fetch); } namespace N { export const fetch: any = 1; }',
  'namespace N { see(fetch); export let fetch: any; }',
  'namespace N { export const { fetch }: any = {}; see(fetch) }',
  'namespace N.M { export const fetch: any = 1; } namespace N.M { see(fetch); }',
  'namespace N { export const fetch: any = 1; } namespace N.M { see(fetch); }',
  'function f() { if (0) function fetch() {} see(fetch); } f();',
  'function f() { x: function fetch() {} see(fetch); } f();',
  'function f(a: any = see(fetch)) { for (var fetch of [1] as any[]); } f();',
  'class A<T> { static x = ((fetch: any) => see(fetch))(1) }',
  'enum fetch { A = see(fetch) as any }',
  'function f() { enum fetch { A = see(fetch) as any } } f();',
  'function f() { see(fetch); enum fetch { A } } f();',
  'for (let fetch of (see(fetch), [1]));',
  'for (let i = (see(fetch), 1), fetch = 1; i; i = 0);',
  '{ using a = null as any; see(fetch); let fetch = 1; }',
  'using a = null as any; see(fetch); let fetch = 1;',
  'using a = null as any; see(fetch); class fetch {}',
  'using a = null as any; let fetch = 1; see(fetch);',
  'using a = null as any; see(fetch); const { fetch }: any = {};',
  'function f() { using a = null as any; see(fetch); const fetch = 1; } f();',
  'let fetch: any; ({ fetch = see(fetch) } = {} as any);',
  'try { see(fetch); let fetch = 1; } finally {}',
  'let fetch: any = 1; { see(fetch); }',
  'class C { static #p = 1; static m(fetch: any) { see(fetch); } } C.m(1);',
  'const o = { async *g(a: any = see(fetch)) { var fetch; } }; o.g().next().catch(String);',
  'function f({ a, ...r }: any, b: any = see(fetch)) { let fetch = 1; } f({});',
  'switch (1 as any) { case 0: function fetch() {} default: see(fetch); }',
  'function f() { switch (1 as any) { case 0: function fetch() {} default: see(fetch); } } f();',
  'function f() { see(fetch); { function fetch() {} } } f();',
  'DECORATOR (class fetch { [see(fetch)] = 1; });',
  'DECORATOR (class fetch { static [see(fetch)] = 1; });',
  'DECORATOR (class fetch { @d(see(fetch)) m() {} });',
  'DECORATOR (class fetch { @d(see(fetch)) p = 1; });',
  'DECORATOR (class fetch { @d(see(fetch)) static p = 1; });',
  'DECORATOR (class fetch { @d(() => see(fetch)) m() {} });',
  'DECORATOR (class fetch { @d(1) [see(fetch) as any]() {} });',
  'DECORATOR (class fetch { m(@d(see(fetch)) a: any) {} });',
  'DECORATOR class fetch { @d(see(fetch)) m() {} }',
  'DECORATOR (@d(see(fetch)) class fetch {});',
  'DECORATOR (class fetch { [see(fetch)]() {} });',
  'DECORATOR (class fetch { get [see(fetch) as any]() { return 1; } });',
  'DECORATOR (class fetch { x = see(fetch) });',
  'DECORATOR (class fetch<T> { constructor(@d(see(fetch)) a: any) {} });',
] as const;

/** Members of a class called `fetch`, one for each place in it a use can stand. */
const WITHIN = {
  memberDecorator: '@d(see(fetch)) a() {}',
  fieldDecorator: '@d(see(fetch)) a = 1;',
  parameterDecorator: 'a(@d(see(fetch)) p: any) {}',
  computed: '[see(fetch) as any]() {}',
  computedStatic: 'static [see(fetch) as any] = 1;',
  field: 'a = see(fetch);',
  fieldClosure: 'a = () => see(fetch);',
  staticField: 'static a = see(fetch);',
  staticFieldClosure: 'static a = (() => see(fetch))();',
  privateField: 'static #a = see(fetch);',
  decoratedField: '@d(1) a = see(fetch);',
  decoratedStatic: '@d(1) static a = see(fetch);',
  accessor: 'accessor a = see(fetch);',
  accessorStatic: 'static accessor a = see(fetch);',
  staticBlock: 'static { see(fetch); }',
  method: 'a() { see(fetch); }',
  staticMethod: 'static a() { see(fetch); }',
  decoratedMethod: '@d(1) a() { see(fetch); }',
  getter: 'get a() { return see(fetch); }',
  privateMethod: 'static #a() { return see(fetch); } static b = this.#a();',
  methodParameter: 'a(p = see(fetch)) {}',
  constructor: 'constructor() { super(); see(fetch); }',
  constructorParameter: 'constructor(p = see(fetch)) { super(); }',
  nested: 'static a = class extends (see(fetch), Object) { @d(1) y() {} };',
  nestedComputed: 'static { class N { [see(fetch) as any]() {} } }',
} as const;
/** The same, for the places outside its braces, `M`. */
const AROUND = {
  heritage: 'class fetch extends (see(fetch), Object) { M }',
  heritageClosure: 'class fetch extends mix(() => see(fetch)) { M }',
  classDecorator: '@d(see(fetch)) class fetch extends Object { M }',
} as const;
/** The members beside it that make TypeScript rewrite the class. */
const BESIDE = [
  '',
  '@d(1) z() {}',
  '@d(1) z = 1;',
  '@d(1) static z = 1;',
  '@d(1) static z() {}',
  '@d(1) accessor z = 1;',
  '@d(1) get z() { return 1; }',
  '@d(1) set z(v: any) {}',
  'z(@d(1) q: any) {}',
  'constructor(@d(1) q: any) { super(); }',
  'static z = 1;',
  'static { }',
  'accessor z = 1;',
  '#z = 1; z() { return this.#z; }',
  'static #z = 1; static z() { return this.#z; }',
] as const;

/** The other ways to write a use, marked just before the name. */
export const WAYS = {
  call: 'see((see(0), (/*U*/fetch as any)()))',
  shorthand: 'see({ /*U*/fetch }.fetch)',
  typeof: 'see(typeof /*U*/fetch)',
  tagged: 'see((see(0), (/*U*/fetch as any)`x`))',
  assign: 'see((see(0), /*U*/fetch = 1 as any))',
  assignShorthand: 'see((see(0), { /*U*/fetch } = { fetch: 1 } as any))',
  assignDefault: 'see((see(0), { /*U*/fetch = 1 as any } = {} as any))',
  assignKey: 'see((see(0), { a: /*U*/fetch } = { a: 1 } as any))',
  assignArray: 'see((see(0), [/*U*/fetch] = [1] as any))',
  increment: 'see((see(0), (/*U*/fetch as any)++))',
  patternDefault: '(({ q = /*U*/fetch }: any) => see(q))({})',
  keyDefault: '((q: any) => { ({ a: q = /*U*/fetch } = {} as any); see(q); })(0)',
  spread: 'see({ .../*U*/fetch as any })',
  optional: 'see((see(0), (/*U*/fetch as any)?.()))',
} as const;

/** Uses of `R` in types, for the compiler to settle. */
export const TYPES = [
  'type A<T> = T extends infer R ? /*U*/R : 1;',
  'type A<T> = T extends infer R ? 1 : /*U*/R;',
  'type A<T> = T extends (infer R extends /*U*/R) ? 1 : 2;',
  'type A = { [R in /*U*/R]: 1 };',
  "type A = { [R in 'a']: /*U*/R };",
  'function f<R>(a: /*U*/R) {}',
  'function f<R extends /*U*/R>() {}',
  'function f<T = /*U*/R, R = 1>() {}',
  'class C<R> { static x: /*U*/R; }',
  'class C<R> { static m(a: /*U*/R) {} }',
  'class C<R> { [k as /*U*/R]() {} }',
  'class C<R> extends B</*U*/R> {}',
  'const c = class R { x!: /*U*/R; };',
  'const c = class R { [k as /*U*/R] = 1; };',
  'const c = class R extends B</*U*/R> {};',
  'class C { @d</*U*/R>() m<R>() {} }',
  '@d</*U*/R>() class C<R> {}',
  'const c = @d</*U*/R>() class R {};',
  'function f(a: /*U*/R) { interface R {} }',
  'function f(): /*U*/R { type R = 1; }',
  'function f(a = (x: /*U*/R) => x) { type R = 1; }',
  'namespace N { export interface R {} } namespace N { let x: /*U*/R; }',
  'namespace N { interface R {} } namespace N { let x: /*U*/R; }',
  'enum E { R } namespace E { let x: /*U*/R; }',
  'enum E { R, B = 1 as any as /*U*/R }',
  '{ type R = 1; } let x: /*U*/R;',
  '{ let x: /*U*/R; type R = 1; }',
  'interface I<R> { a: /*U*/R } interface I<R> {}',
  'type F = <R>(a: /*U*/R) => void;',
  'const o = { [k as /*U*/R]<R>() {} };',
  'let x: /*U*/R.Q; namespace R { export type Q = 1 }',
  'let x: /*U*/R.Q; interface R {}',
  'function f(a: /*U*/R.Q) { namespace R {} }',
  'class C { m<R>(@d</*U*/R>() a: any) {} }',
  'switch (1 as /*U*/R) { default: type R = 1; }',
  "declare module 'm' { interface R {} let x: /*U*/R; }",
  'declare namespace N { interface R {} } let x: /*U*/R;',
  'function f(this: /*U*/R) { class R {} }',
] as const;

export interface NameProgram {
  readonly form: string;
  readonly place: string;
  /** What to do where the program uses the name, beside the plain use. */
  readonly way: keyof typeof WAYS;
  readonly isModule: boolean;
  readonly text: string;
}

const USE = 'see(fetch)';
const DECORATOR = 'const d = (x?: any): any => () => {};';
const BEFORE_CLASS = `${DECORATOR} const mix = (f: any): any => { f(); return Object; };`;
/** Reaches each member that is called `a`. */
const AFTER_CLASS = "const C: any = fetch; const c = new C(); c.a; typeof c.a === 'function' && c.a(); typeof C.a === 'function' && C.a();";
export const WAY_NAMES = Object.keys(WAYS) as (keyof typeof WAYS)[];
/** What every set of them varies, for `pairsLeftOut`. */
export const WAYS_AND_KIND = { way: ({ way }: NameProgram): string => way, isModule: ({ isModule }: NameProgram): string => String(isModule) };
/** The two uses a program makes, told apart by `at`. */
export const usedIn = (way: keyof typeof WAYS): string => `(at(0), see(/*U*/fetch), at(1), ${WAYS[way]})`;

/**
 * Every use is written plainly and in one other way, which `turn` takes in turn.
 *
 * @throws When `template` holds no use
 */
function programOf(form: string, place: string, template: string, turn: number, isModule: boolean): NameProgram {
  if (!template.includes(USE)) throw new Error(`No use in ${template}`);
  const way = WAY_NAMES[turn % WAY_NAMES.length] ?? 'call';
  return { form, place, way, isModule, text: (isModule ? 'export {}; ' : '') + template.replace(USE, () => usedIn(way)) };
}
/** Each text as a module and as a script. */
const bothOf = (form: string, place: string, template: string, turn: number): NameProgram[] => [true, false].map((isModule, index) => programOf(form, place, template, turn + index * 7, isModule));

/** Every form in every place, so that each form and each place meets each way. */
export const placedPrograms = (): NameProgram[] => [
  ...Object.entries(PLACES).flatMap(([place, template], row) => Object.entries(FORMS).flatMap(([form, declared], column) =>
    bothOf(form, place, template.replace(/\bD\b/, () => declared), row + column))),
  ...Object.entries(BINDINGS).flatMap(([place, template], row) => Object.entries(PATTERNS).flatMap(([pattern, written], column) =>
    bothOf(`${pattern} pattern`, place, template.replace(/\bP\b/, () => written), row + column))),
  ...OTHERS.flatMap((template, index) => bothOf('other', template, template.replace('DECORATOR', DECORATOR), index)),
];

/** A class called `fetch`, decorated or not, by where in it the use stands and what stands beside that: a script and a module by turns, since a class of either hides the global. `form` is the first and `place` the second. */
export const classPrograms = (): NameProgram[] => {
  const templates = [...Object.entries(AROUND), ...Object.entries(WITHIN).map(([place, member]) => [place, `class fetch extends Object { ${member} M }`] as const)];
  const inOne = (decorator: string, place: string, text: string, row: number): NameProgram[] =>
    BESIDE.filter((beside) => !(beside.startsWith('constructor') && place.startsWith('constructor'))).map((beside, column) =>
      programOf(`${decorator}${place}`, beside, `${BEFORE_CLASS} ${decorator}${text.replace(/\bM\b/, () => beside)} ${AFTER_CLASS}`, row + column, (column + Math.floor(row / 2)) % 2 === 0));
  return ['', '@d(1) '].flatMap((decorator, turn) =>
    templates.filter(([, text]) => decorator === '' || !text.startsWith('@')).flatMap(([place, text], row) => inOne(decorator, place, text, row + turn)));
};

type Marked = Omit<NameProgram, 'way'>;
const eachModule = (form: string, place: string, text: string): Marked[] => [true, false].map((isModule) => ({ form, place, isModule, text: `${isModule ? 'export {}; ' : ''}${text}` }));

/** A namespace that may be there when the program runs or not, by what `import a = fetch` makes of it. */
const SPACES = [
  'namespace fetch { export const b: any = 1 }', 'namespace fetch { export type b = 1 }', 'namespace fetch {}', 'declare namespace fetch { const b: any }', 'declare module fetch { const b: any }',
  'declare namespace fetch.b { const c: any }', 'declare namespace fetch { const b: any } namespace fetch { export type c = 1 }', 'enum fetch { b }', 'class fetch { static b = 1 } declare namespace fetch { const c: any }',
];
export const aliasPrograms = (): Marked[] => SPACES.flatMap((declared) => ['import a = /*U*/fetch; see(a);', 'import a = /*U*/fetch.b; see(a);'].flatMap((use) => [
  ...eachModule(declared, 'alias', `${declared} ${use}`),
  ...eachModule(declared, 'alias in a namespace', `namespace N { ${declared} ${use} }`),
  ...eachModule(declared, 'alias beside an export', `namespace N { export ${declared} ${use} }`),
]));

/** What a type may be declared by, `T` as it is written. */
const DECLARED_TYPES = [
  ['interface fetch {}', 'fetch'], ['type fetch = 1;', 'fetch'], ['class fetch {}', 'fetch'], ['enum fetch { A }', 'fetch'], ['const enum fetch { A }', 'fetch'], ['declare class fetch {}', 'fetch'], ['declare enum fetch { A }', 'fetch'],
  ['interface fetch {} declare const fetch: { new(): fetch };', 'fetch'], ['interface fetch {} const fetch: any = 1;', 'fetch'], ['declare namespace fetch { class b {} }', 'fetch.b'], ['namespace fetch { export class b {} }', 'fetch.b'],
] as const;
/** Where in a decorated class it stands. */
const SIGNATURES = [
  '@d(1) p!: T;', '@d(1) p!: T | null;', '@d(1) m(a: T) {}', '@d(1) m(): T { return 1 as any; }', '@d(1) get p(): T { return 1 as any; }', '@d(1) get p(): any { return 1; } set p(v: T) {}', 'm(@d(1) a: any, b: T) {}',
  'constructor(@d(1) a: any, b: T) {}', '@d(1) accessor p!: T;', '@d(1) m() { let a: T; }', '@d(1) p = (a: T) => 1;',
];
const marked = (text: string, type: string): string => text.replace(/\bT\b/, () => `/*U*/${type}`);
export const decoratedPrograms = (): Marked[] => [
  ...DECLARED_TYPES.flatMap(([declared, type]) => [...SIGNATURES.map((member) => `class C { ${member} }`), '@d(1) class C { constructor(a: T) {} }', '@d(1) class C { m(a: T) {} }'].flatMap((text) =>
    eachModule(declared, text, `${DECORATOR} ${declared} ${marked(text, type)} see(1);`))),
  // The second block of a namespace, where TypeScript may take what is declared without a value for a local.
  ...['export class fetch {}', 'export enum fetch { A }', 'export class fetch {} export interface fetch {}'].flatMap((first) => ['export declare namespace fetch { const t: number }', 'export namespace fetch { export type A = 1 }', 'export interface fetch {}'].flatMap((second) =>
    eachModule(`${first} ${second}`, 'split', `${DECORATOR} namespace N { ${first} } namespace N { ${second} class C { ${marked('@d(1) p!: T;', 'fetch')} } } see(1);`))),
  ...['class C<fetch> { @d(1) p!: T; }', 'class C { @d(1) m<fetch>(a: T) {} }'].flatMap((text) => eachModule('type parameter', text, `${DECORATOR} ${marked(text, 'fetch')} see(1);`)),
];

/** `export { fetch }`, which only the top level of a module can hold, before and after each form. */
export const exportPrograms = (): Marked[] => Object.entries(FORMS).flatMap(([form, declared]) => [
  { form, place: 'export after', isModule: true, text: `${declared} export { /*U*/fetch };` },
  { form, place: 'export before', isModule: true, text: `export { /*U*/fetch }; ${declared}` },
]);

const IMPORTED = ['import type { fetch } from "m";', 'import { type fetch } from "m";', 'import { type fetch, b } from "m"; void b;', 'import { fetch } from "m";', 'import type * as fetch from "m";', 'import * as fetch from "m";', 'import type fetch from "m";', 'import fetch from "m";', 'import type fetch = require("m");'];
/** What makes a member one that leaves nothing behind, but for its key when it has a decorator. */
const UNMADE = ['declare', 'abstract', 'static declare', 'declare static', 'declare readonly', 'abstract readonly', 'protected abstract', 'public declare', 'abstract accessor'];
/** An import that only the key of such a member uses: TypeScript drops the import, and keeps the key. */
export const keyPrograms = (): string[] => IMPORTED.flatMap((imported) => UNMADE.flatMap((modifiers) => ['/*U*/fetch', '/*U*/fetch.b', '(/*U*/fetch)'].map((key) =>
  `${imported.replace('; ', ';\n')}\n${DECORATOR} ${modifiers.includes('abstract') ? 'abstract ' : ''}class C { @d ${modifiers} [${key}]: any; } export {};`)));
