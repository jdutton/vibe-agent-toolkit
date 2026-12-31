/** Compares a context's globals with the list, both ways, and says what VAT means to leave out. */

import vm from 'node:vm';

import { LISTED_BY_SYNTAX, LISTED_GLOBALS, spelled } from '../../src/modules/listed-globals.js';

/** What the engine has and a map does not, by the first Node with it. A name that a new Node adds belongs here or in the list. */
const LEFT_OUT: Readonly<Record<number, readonly string[]>> = {
  22: [
    'Atomics', 'Date', 'FinalizationRegistry', 'Function', 'Intl', 'Promise', 'SharedArrayBuffer', 'WeakRef', 'WebAssembly', 'escape', 'eval', 'unescape',
    'Array.fromAsync', 'Error.captureStackTrace', 'Math.random', 'Array.prototype.toLocaleString', 'BigInt.prototype.toLocaleString', 'Number.prototype.toLocaleString',
    'Object.prototype.toLocaleString', 'Object.getPrototypeOf(Uint8Array).prototype: toLocaleString',
    ...['localeCompare', 'toLocaleLowerCase', 'toLocaleUpperCase'].map((name) => `String.prototype.${name}`),
    ...['$&', "$'", '$+', '$1', '$2', '$3', '$4', '$5', '$6', '$7', '$8', '$9', '$_', '$`', 'input', 'lastMatch', 'lastParen', 'leftContext', 'rightContext'].map((name) => `RegExp.${name}`),
    ...['@@toStringTag', 'assert', 'clear', 'context', 'count', 'countReset', 'createTask', 'dir', 'dirxml', 'group', 'groupCollapsed', 'groupEnd', 'profile', 'profileEnd', 'table', 'time', 'timeEnd', 'timeLog', 'timeStamp', 'trace'].map((name) => `console.${name}`),
  ],
  24: [
    'AsyncDisposableStack', 'DisposableStack', 'Float16Array', 'SuppressedError', 'DataView.prototype.getFloat16', 'DataView.prototype.setFloat16', 'Error.isError',
    'Iterator.prototype.@@dispose', 'Math.f16round', 'RegExp.escape', 'Symbol.asyncDispose', 'Symbol.dispose', '(async () => {})().constructor: try',
    'Object.getPrototypeOf(Object.getPrototypeOf(async function* () {}).prototype): @@asyncDispose',
  ],
  25: ['fromBase64', 'fromHex', 'prototype.setFromBase64', 'prototype.setFromHex', 'prototype.toBase64', 'prototype.toHex'].map((name) => `Uint8Array.${name}`),
  26: [
    'Temporal', 'Iterator.concat', ...['Map', 'WeakMap'].flatMap((name) => [`${name}.prototype.getOrInsert`, `${name}.prototype.getOrInsertComputed`]),
  ],
};

/** @returns {@link LEFT_OUT} on this Node */
export function leftOut(): ReadonlySet<string> {
  const major = Number(process.versions.node.split('.')[0]);
  return new Set(Object.entries(LEFT_OUT).flatMap(([since, names]) => (Number(since) <= major ? names : [])));
}

/** Node 22 cannot parse `using`. */
const HAS_USING = 'SuppressedError' in globalThis;

const keysOf = (value: unknown): string[] => ((typeof value === 'object' && value !== null) || typeof value === 'function' ? Reflect.ownKeys(value).map((key) => spelled(key)) : []);

/** @returns Every global of `context`, and member of what code reaches in it, that is on one side only */
export function unlikeListed(context: vm.Context): { readonly unlisted: ReadonlySet<string>; readonly missing: ReadonlySet<string> } {
  const [unlisted, missing]: [string[], string[]] = [[], []];
  const compare = (prefix: string, listed: ReadonlySet<string>, holder: unknown): void => {
    const real = keysOf(holder);
    unlisted.push(...real.filter((name) => !listed.has(name)).map((name) => prefix + name));
    missing.push(...[...listed].filter((name) => !real.includes(name)).map((name) => prefix + name));
  };
  compare('', new Set(LISTED_GLOBALS.keys()), context);
  for (const [name, { own, proto }] of LISTED_GLOBALS) {
    const value: unknown = Reflect.get(context, name);
    // `undefined`, `globalThis` and the two numbers have no members to list.
    if (value === undefined || own.size === 0) continue;
    compare(`${name}.`, own, value);
    compare(`${name}.prototype.`, proto, Reflect.get(value as object, 'prototype'));
  }
  for (const [expression, listed] of LISTED_BY_SYNTAX) {
    if (expression.includes('using ') && !HAS_USING) continue;
    compare(`${expression}: `, listed, vm.compileFunction(`return ${expression};`, [], { parsingContext: context })());
  }
  return { unlisted: new Set(unlisted), missing: new Set(missing) };
}
