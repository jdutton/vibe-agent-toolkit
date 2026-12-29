/**
 * What one file leaves for the next in a map's own context, by each way that code can try, and the one buffer whose
 * size is known only once a list of eight million is read. Integration tier: every case compiles and opens a program.
 */

import { describe, expect, it } from 'vitest';

import { answering, LANGUAGE_HAS_USING, mapping, mappingBy, programOf } from '../helpers/map-modules.js';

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

it('gives no buffer past its cap to a list that must be read to be measured', () => {
  expect(mapping(answering('return new Float64Array(Array(2 ** 23 + 2)).length;'))('t')).toBe('threw RangeError: A buffer may hold at most 67108864 bytes');
});
