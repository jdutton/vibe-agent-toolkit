/** What a map can change, keep or see: nothing outlives a file, ordinary code works, and the globals are the listed ones. */

import { types } from 'node:util';
import vm from 'node:vm';

import { describe, expect, it } from 'vitest';

import { openModuleContext } from '../src/modules/frozen-context.js';
import type { ContextHost } from '../src/modules/inside-context.js';
import { mappedFile, OpenProgram } from '../src/modules/run-program.js';
import { attempt } from '../src/modules/thrown.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';

import { leftOut, unlikeListed } from './helpers/listed-globals.js';
import { answering, LANGUAGE_HAS_USING, mapping, mappingBy, programOf, withLateFailures } from './helpers/map-modules.js';

const tryWrite = (had: string, write: string, now = had): string => `const had = String(${had}); try { ${write} } catch { return 'refused'; } return had + String(${now});`;
/** A module body, and its top level if it needs one, that would carry something from one file to the next. */
const LEAKS: Readonly<Record<string, readonly [body: string, head?: string]>> = {
  'a counter in the module': ['return ++n;', 'let n = 0;'],
  'a /g regular expression': ["return r.test(text + text) + ':' + r.lastIndex;", 'const r = /b|a/g;'],
  'the state of an imported module': ['seen.push(text); return seen.length;', "import { seen } from './state.ts';"],
  'a Map in the module': ['cache.set(text, 1); return cache.size;', 'const cache = new Map();'],
  'a property of an object it defines': ['return ++own.n;', 'const own = { n: 0 };'],
  'a write to globalThis': [tryWrite('globalThis.x', 'globalThis.x = text')],
  'an undeclared assignment': [tryWrite('typeof leaked', 'leaked = text')],
  'a write to a prototype': [tryWrite('[].last', 'Array.prototype.last = text')],
  "a write to a generator's prototype": [tryWrite('p.x', 'p.x = text'), 'const p = Object.getPrototypeOf(Object.getPrototypeOf((function* () {})()));'],
  "a write to an async function's prototype": [tryWrite('p.x', 'p.x = text'), 'const p = Object.getPrototypeOf(async () => {});'],
  "a write to an iterator helper's prototype": [tryWrite('p.x', 'p.x = text'), 'const p = Object.getPrototypeOf([].values().map((x) => x));'],
  "a write to a wrapped iterator's prototype": [tryWrite('p.x', 'p.x = text'), 'const p = Object.getPrototypeOf(Iterator.from({ next() {} }));'],
  'a built-in replaced': [tryWrite("JSON.parse('1')", 'JSON.parse = () => text')],
  'Object.prototype.toString replaced': [tryWrite('String({})', 'Object.prototype.toString = () => text')],
  'a write to the function behind an accessor': [tryWrite('f.x', 'f.x = text'), "const d = Object.getOwnPropertyDescriptor(Object.prototype, 'toString'); const f = d.get ?? d.value;"],
  'RegExp.$1': ['const had = RegExp.$1; /(.)/.test(text); return had;'],
  'Error.stackTraceLimit': [tryWrite('Error.stackTraceLimit', 'Error.stackTraceLimit += 1')],
  'Error.prepareStackTrace': [tryWrite('typeof Error.prepareStackTrace', 'Error.prepareStackTrace = () => text')],
  'a template object as a key': ['const key = id`x`; const had = kept.get(key); kept.set(key, text); return had;', 'const kept = new WeakMap(); const id = (s) => s;'],
  'a write to a template object': [tryWrite('id`x`.y', 'id`x`.y = text'), 'const id = (s) => s;'],
  'a promise left running': ["const had = done; (async () => { await null; done = text; try { globalThis.p = text; } catch {} })(); return had + globalThis.p;", "let done = 'no';"],
  'a write to a registered symbol': [tryWrite("Symbol.for('k').x", "Symbol.for('k').x = text")],
  "a write to a typed array's prototype": [tryWrite('p.x', 'p.x = text'), 'const p = Object.getPrototypeOf(Uint8Array.prototype);'],
  'a write to an imported JSON value': [tryWrite('list.length', 'list.push(text)', 'list.length'), "import list from './list.json';"],
  "a write to a promise's `then`": [tryWrite('f.x', 'f.x = text'), 'const f = (async () => {})().then;'],
  "a write to console": [tryWrite('typeof console.log', 'console.log = text')],
  'a write to defineMap': [tryWrite('defineMap.x', 'defineMap.x = text')],
  'a write deep in an imported JSON value': [tryWrite('list[1].x', 'list[1].x = text'), "import list from './list.json';"],
  'a write to a whole JSON module': [tryWrite('all.x', 'all.x = text'), "import * as all from './list.json';"],
  'a write to what a namespace is made of': [tryWrite('f.x', 'f.x = text'), "import * as all from './list.json'; const f = Object.getOwnPropertyDescriptor(all, 'default').get ?? {};"],
  'a function of Promise replaced': [tryWrite('P.resolve.name', 'P.resolve = function patched() {}'), 'const P = (async () => {})().constructor;'],
  "a write to a promise's prototype": [tryWrite('p.x', 'p.x = text'), 'const p = Object.getPrototypeOf((async () => {})());'],
  "a write to the function behind an error's stack": [tryWrite('d.x', 'd.x = text'), "const d = Object.getOwnPropertyDescriptor(new Error('x'), 'stack').get ?? {};"],
  "a write to the function an accessor gives": [tryWrite('f.x', 'f.x = text'), 'const f = Object.prototype.toString;'],
  "a sloppy function's caller": ["function f() { return f.caller === null ? 'null' : typeof f.caller; } try { return f(); } catch { return 'refused'; }"],
};
const OTHERS = { 'state.ts': 'export const seen: string[] = [];', 'list.json': '[1, {}]' };

describe('a map mapping one file after another', () => {
  it.skipIf(!LANGUAGE_HAS_USING)('answers as if the file were its first, after a write to what an error of `using` shares', () => {
    const own = "let own; { try { using a = { [Symbol.dispose]() { throw 1; } }; void a; throw 2; } catch (error) { own = error; } }";
    for (const shared of ['Object.getPrototypeOf(own)', 'own.constructor']) {
      const writes = mapping(answering(`${own} const p = ${shared}; ${tryWrite('p.kept', 'p.kept = text')}`));
      expect([writes('a'), writes('b')]).toStrictEqual(['refused', 'refused']);
    }
  });

  it.each(Object.keys(LEAKS))('answers as if the file were its first, after %s', async (name) => {
    const program = programOf(answering(...(LEAKS[name] as readonly [string, string?])), OTHERS);
    const alone = mappingBy(program)('b');
    const after = mappingBy(program);
    after('a');
    await new Promise((resolve) => { setImmediate(resolve); });
    expect(after('b')).toBe(alone);
    expect(alone).not.toContain('threw');
  });
});

/** What stops a map with a full stack, however a module hides it. */
describe('an overflow in a promise with a handler', () => {
  const DEEP = "const deep = (n) => deep(n + 1) + 1; let v = 'partial'; const f = async () => { deep(0); v = 'whole'; };";

  it.each([
    'f().catch(() => {});', 'f().then(() => {}, () => {});', 'f().finally(() => {}).catch(() => {});', '(async () => { try { await f(); } catch {} })();',
    "const P = f().constructor; P.allSettled([f()]);", 'const P = f().constructor; P.all([f()]).catch(() => {});', '(async () => f())().catch(() => {});',
    'const P = f().constructor; new P((resolve) => resolve(f())).catch(() => {});',
  ])('still fails, and is never a row: %s', async (body) => {
    const program = new OpenProgram(programOf(answering(`${DEEP} ${body} return v;`)));
    const answer = await withLateFailures((next) => program.settled(program.raw(mappedFile(''), DEFAULT_PARSE_LIMITS, false), next, DEFAULT_PARSE_LIMITS));
    expect(answer).toMatchObject({ outcome: 'over-limit', limit: 'stackMb' });
  });

  it('is told from any other failure, which a handler may take', () => {
    const others = "const log = []; const f = async () => { throw 1; }; const say = (x) => { log.push(x); }; f().catch(say); f().then(null, say); (async () => 2)().then(say); (async () => 3)().then().finally(() => say(4)).then(say); void log; console.log(''); return typeof f().catch(say).then;";
    expect(mapping(answering(others))('')).toBe('function');
  });
});

/** Two texts through one program, whose second must be placed by its own lines. */
it('places an offset in the text it is mapping, not in the one before', () => {
  const place = mapping(answering('').replace('({ text }) =>', '({ positionAt }) =>').replace('answer(text)', 'positionAt(3).line'));
  expect([place('a\nb\nc'), place('abcdef')]).toStrictEqual(['2', '1']);
});

const HOST: ContextHost = { locate: () => [1, 1] };

/** One of every kind that needs the keyword `async`. */
const ASYNC = '(async () => {})(), (async () => {}), async function* () {}, (async function* () {})(),';

type Walk = (given: readonly unknown[], suppressed: unknown) => ReadonlyMap<object, string>;

/**
 * Runs in the context: makes one of every kind that syntax alone makes, `kinds` among them, and walks all it leads to,
 * through properties, prototypes, accessors and what those give. Whatever two walks both reach outlives a file.
 */
const walkOf = (kinds: string): string => `
  const made = [${kinds}
    function () {}, () => {}, class {}, function* () {}, (function* () {})(),
    (function () { return arguments; })(), (function () { 'use strict'; return arguments; })(), ((s) => s)\`a\`, /a/g, [], {}, 'a', 1, 1n, true, Symbol.iterator, new Error('x'), new TypeError('x'),
    new AggregateError([]), new Map(), new Set(), new WeakMap(), new WeakSet(), new Uint8Array(1), new ArrayBuffer(1), new DataView(new ArrayBuffer(1)), new Proxy({}, {}),
    [][Symbol.iterator](), new Map().entries(), new Set().values(), 'a'[Symbol.iterator](), 'a'.matchAll(/a/g), 'a'.match(/a/), [].values().map((x) => x), Iterator.from({ next() {} }),
    globalThis, ...given,
  ];
  suppressed(made);
  for (const make of [() => null.x, () => missing, () => decodeURI('%'), () => new Array(-1), () => { const f = () => f() + 1; return f(); }]) try { make(); } catch (error) { made.push(error); }
  const found = new Set(), paths = new Map();
  const add = (value, path) => {
    if ((typeof value !== 'object' || value === null) && typeof value !== 'function') value = value === undefined || value === null ? value : Object.getPrototypeOf(value);
    if (value !== undefined && value !== null && !found.has(value)) { found.add(value); paths.set(value, path); }
  };
  made.forEach((each, index) => add(each, 'made ' + index));
  for (const each of found) {
    const path = paths.get(each);
    add(Object.getPrototypeOf(each), path + '.<prototype>');
    for (const key of Reflect.ownKeys(each)) {
      const { value, get, set } = Object.getOwnPropertyDescriptor(each, key);
      add(value, path + '.' + String(key)); add(get, path + '.<get ' + String(key) + '>'); add(set, path + '.<set ' + String(key) + '>');
      if (get !== undefined) try { add(Reflect.get(each, key), path + '.' + String(key)); } catch {}
    }
  }
  return paths;`;

/** @returns What a module could reach in `global`: from `given`, and from one of every kind, `kinds` among them */
function walked(global: vm.Context, kinds: string, given: readonly unknown[] = []): ReturnType<Walk> {
  const suppressed: unknown = vm.compileFunction(LANGUAGE_HAS_USING ? 'try { using r = { [Symbol.dispose]() { throw 1; } }; throw 2; } catch (error) { made.push(error); }' : '', ['made'], { parsingContext: global });
  return (vm.compileFunction(walkOf(kinds), ['given', 'suppressed'], { parsingContext: global }) as Walk)(given, suppressed);
}

it('freezes everything that one file could leave for the next, whatever reaches it', () => {
  const { global, given } = openModuleContext(HOST, '');
  const all = [given, ...Object.values(given) as unknown[]];
  const [first, second] = [walked(global, ASYNC, all), walked(global, ASYNC, all)];
  const shared = [...first].filter(([value]) => second.has(value));
  expect(shared.length).toBeGreaterThan(500);
  expect(shared.filter(([value]) => !Object.isFrozen(value)).map(([, path]) => path)).toStrictEqual([]);
});

it('gives a module without `async` no promise, whatever it reaches and calls', () => {
  const { global, promises } = openModuleContext(HOST, '');
  const reached = walked(global, '');
  const list: unknown = vm.compileFunction('return [];', [], { parsingContext: global })();
  let calls = 0;
  const promising = [...reached].flatMap(([holder, path]) => Object.entries(Object.getOwnPropertyDescriptors(holder)).filter(([, { value }]) => {
    if (typeof value !== 'function') return false;
    calls += 1;
    const gave = attempt(() => Reflect.apply(value, holder, [list]) as unknown);
    return gave.ok && types.isPromise(gave.value);
  }).map(([key]) => `${path}.${key}`));
  expect(promising).toStrictEqual([]);
  expect(reached.has(promises)).toBe(false);
  expect(calls).toBeGreaterThan(400);
});

/** A file long enough for a map to answer 1,024 characters. */
const ROOMY = 'x'.repeat(2000);

describe('the globals of a map', () => {
  it('are all that the engine has, less what VAT means to leave out', () => {
    // A map writes `Error.prepareStackTrace` at its own cost: VAT gives it, and no engine does.
    expect(unlikeListed(vm.createContext(vm.constants.DONT_CONTEXTIFY))).toStrictEqual({ unlisted: leftOut(), missing: new Set(['Error.prepareStackTrace']) });
  });

  it('are the listed ones, no more and no fewer, but for two that cannot be deleted', () => {
    expect(unlikeListed(openModuleContext(HOST, '').global)).toStrictEqual({ unlisted: new Set([...leftOut()].filter((name) => /^Symbol\.(?:asyncD|d)ispose$/.test(name))), missing: new Set() });
  });

  it("leave out what reads the host, so that using it is the language's own error", () => {
    const names = [
      'Atomics', 'Date', 'FinalizationRegistry', 'Function', 'Intl', 'Promise', 'SharedArrayBuffer', 'WeakRef', 'WebAssembly', 'eval', 'escape', 'unescape',
      'process', 'require', 'exports', 'module', 'Buffer', 'setTimeout', 'fetch', 'structuredClone', 'performance', 'queueMicrotask',
    ];
    const tried = names.map((name) => `(() => { try { return typeof ${name} + ${name}; } catch (error) { return String(error); } })()`);
    expect(mapping(answering(`return [${tried.join()}].join('|');`))(ROOMY).split('|')).toStrictEqual(names.map((name) => `ReferenceError: ${name} is not defined`));
  });

  it('give no buffer past its cap', () => {
    const made = [
      'new ArrayBuffer(n)', 'new ArrayBuffer(0, { maxByteLength: n })', 'new ArrayBuffer(8).transfer(n)', 'new ArrayBuffer(8).transferToFixedLength(n)', 'new Uint8Array(n)', 'new Float64Array(n / 8 + 1)', 'new Uint8Array({ length: n })',
      'new Float64Array(Array(n / 8 + 1))', 'new Float64Array(new Uint8Array(n / 8 + 1))', 'Uint8Array.from({ length: n })', 'Uint8Array.of.call(function () { return new Uint8Array(n); })', 'new (class extends Uint8Array {})(n)', 'Reflect.construct(Uint8Array, [n])',
      'new (new Uint8Array(1).constructor)(n)', 'new Uint8Array(String(n))',
    ];
    const tried = made.map((each) => `(() => { try { return ${each}.length; } catch (error) { return String(error); } })()`);
    expect(mapping(answering(`const n = 2 ** 26 + 8; return [${tried.join()}].join('|');`))(ROOMY).split('|')).toStrictEqual(made.map(() => 'RangeError: A buffer may hold at most 67108864 bytes'));
  });

  it.each([
    'new ArrayBuffer(twice(8, 2 ** 40))', 'new ArrayBuffer(8).transfer(twice(8, 2 ** 40))', 'new ArrayBuffer(8, { get maxByteLength() { return twice(8, 2 ** 40); } })',
    'new Uint8Array({ get length() { return twice(8, 2 ** 33); } }).buffer', 'new Uint8Array({ length: twice(8, 2 ** 33) }).buffer',
    'new Uint8Array(new Proxy([1, 2, 3, 4, 5, 6, 7, 8], {})).buffer',
  ])('read the size of a buffer once: %s', (made) => {
    const twice = 'const twice = (first, then) => { let n = 0; return { valueOf() { n += 1; return n === 1 ? first : then; } }; };';
    expect(mapping(answering(`${twice} const made = ${made}; return [made.byteLength, made.maxByteLength];`))('t')).toBe('8,8');
  });

  it.each(['Object.setPrototypeOf({ length: 2 ** 33 }, ArrayBuffer.prototype)', '{ length: 2 ** 33, constructor: ArrayBuffer }'])('give no buffer past its cap to what only looks like one: %s', (from) => {
    expect(mapping(answering(`return new Uint8Array(${from}).length;`))('t')).toContain('A buffer may hold at most');
  });

  it('give every ordinary buffer', () => {
    const made = ['new Uint8Array(2)', "new Uint8Array('2')", 'new Uint8Array([1, 2])', 'new Uint8Array(new Set([1, 2]))', 'new Uint8Array({ length: 2, 0: 1, 1: 2 })', 'new Uint8Array(new Uint16Array([1, 2]))', 'new Uint16Array(new ArrayBuffer(4))', 'new Uint8Array(new ArrayBuffer(4), 1, 2)', 'Uint8Array.of(1, 2)', "Uint8Array.from('12')", 'new Uint8Array([1, 2]).map((x) => x)', 'new BigInt64Array(2)', 'new (class extends Uint8Array {})(2)'];
    expect(mapping(answering(`return [${made.join()}].map((each) => each.length + String(each instanceof each.constructor));`))('t')).toBe(made.map(() => '2true').join());
    expect(mapping(answering('return [new Uint8Array().length, new ArrayBuffer().byteLength, new Uint8Array(1).constructor === Uint8Array, new ArrayBuffer(1).constructor === ArrayBuffer, new DataView(new ArrayBuffer(3)).byteLength, new ArrayBuffer(8).transfer().byteLength, new ArrayBuffer(8).transfer(4).byteLength, new ArrayBuffer(1, { maxByteLength: 4 }).maxByteLength];'))('t')).toBe('0,0,true,true,3,8,4,4');
  });

  it('compile no text', () => {
    expect(mapping(answering("return (() => {}).constructor('return 1')();"))('t')).toContain('EvalError');
  });
});
