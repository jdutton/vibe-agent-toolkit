/**
 * The contexts a parse thread maps in: one for the modules of each map or reduce, and one for the TypeScript whose trees they are given
 * (`closed-typescript.ts`). Their built-ins are pruned to a fixed list and frozen, so running the modules again gives
 * each file, or each root's rows, fresh state without the cost of a new context.
 *
 * It keeps accidents out of a module's answer: state carried between files, a clock, the host's locale. It is
 * no security boundary, and `node:vm` is not one.
 */

import vm from 'node:vm';

import { saysStackIsFull } from '../parse-limits.js';
import { NODE_TYPES } from '../projection/data-tree.js';

import { type ErrorsOfContext, errorsOfContext } from './error-frames.js';
import { type ContextHost, type Inside, insideContext, type InsideOptions } from './inside-context.js';
import { LISTED_BY_SYNTAX, LISTED_GLOBALS, type ListedMembers, spelled } from './listed-globals.js';
import { FENCE_KINDS } from './read-tree.js';
import { attempt } from './thrown.js';

export interface ModuleContext {
  readonly global: vm.Context;
  readonly given: Inside;
  /** The prototype of its promises, which no other context's have. */
  readonly promises: object;
}

const OPTIONS: Omit<InsideOptions, 'overflow' | 'saysStackIsFull'> = {
  // As many as the largest file VAT reads eight times over. The engine ends the whole process on a size it cannot
  // count, and the pool can stop a map only between two allocations.
  bufferBytesMax: 64 * 1024 * 1024,
  wordsMax: 1000,
  printedMax: 65_536,
  // Itself, `input`, its `rows`, one of those lists, a column, and that one's `oneOf`.
  declarationDepth: 6,
  nodeTypes: NODE_TYPES,
  fenceKinds: Object.keys(FENCE_KINDS),
};

/** A new context, and what tells its errors. Nothing is taken from it yet: {@link closeContext} does that. */
export function newContext(): { readonly global: vm.Context; readonly errors: ErrorsOfContext } {
  // Promises left running settle when a script ends, so {@link settlePromises} can finish them with the file that made them.
  const global = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
  return { global, errors: compileInside(global, errorsOfContext)() };
}

/** `code` as a function of the context `global`: it is taken as text, so it can name nothing outside itself. */
export function compileInside<Code extends (...given: never[]) => unknown>(global: vm.Context, code: Code): Code {
  const make = vm.compileFunction(`'use strict'; return (${code.toString()});`, [], { parsingContext: global, filename: 'vat' }) as () => Code;
  return make();
}

/**
 * Takes from a context every built-in that is not listed, and freezes the rest.
 *
 * @param roots - What was made in the context and is given out, frozen with all it leads to
 * @param lift - Does what must wait until nothing more is taken away
 */
export function closeContext(global: vm.Context, roots: readonly unknown[], lift: () => void = () => undefined): void {
  const bySyntax = [...LISTED_BY_SYNTAX].flatMap(([expression, members]) => {
    // An older engine cannot parse one of them, and has nothing there to prune.
    const reach = attempt(() => vm.compileFunction(`return ${expression};`, [], { parsingContext: global }));
    if (!reach.ok) return [];
    const reached = reach.value() as object;
    pruneTo(reached, members);
    return [reached];
  });
  pruneGlobals(global);
  lift();
  freezeAll([global, ...roots, ...bySyntax]);
}

/** @param overflow - What the engine says when a stack is full */
export function openModuleContext(host: ContextHost, overflow: string): ModuleContext {
  const { global, errors } = newContext();
  const { prototype: promises } = Reflect.get(global, 'Promise') as PromiseConstructor;
  const { inside, lift, hidden } = compileInside(global, insideContext)(global, host, { ...OPTIONS, overflow, saysStackIsFull: compileInside(global, saysStackIsFull) }, errors);
  closeContext(global, [inside, errors, ...hidden], lift);
  return { global, given: inside, promises };
}

const nothing = new vm.Script('0');

/** Runs what a file's promises still had to do, on that file's clock. */
export function settlePromises({ global }: ModuleContext): void {
  nothing.runInContext(global);
}

function pruneGlobals(global: object): void {
  for (const key of Reflect.ownKeys(global)) {
    const members = LISTED_GLOBALS.get(spelled(key));
    const value: unknown = members === undefined ? undefined : Reflect.get(global, key);
    if (members === undefined) Reflect.deleteProperty(global, key);
    else if (isReachable(value) && value !== global) pruneMembers(value, members);
  }
}

function pruneMembers(owner: object, { own, proto }: ListedMembers): void {
  pruneTo(owner, own);
  const prototype: unknown = Reflect.get(owner, 'prototype');
  if (isReachable(prototype)) pruneTo(prototype, proto);
}

/** What cannot be deleted stays: `Symbol.dispose` and `Symbol.asyncDispose`, which are constants. */
function pruneTo(holder: object, kept: ReadonlySet<string>): void {
  for (const key of Reflect.ownKeys(holder)) if (!kept.has(spelled(key))) Reflect.deleteProperty(holder, key);
}

function isReachable(value: unknown): value is object {
  return typeof value === 'object' ? value !== null : typeof value === 'function';
}

/** Freezes everything any of `roots` leads to: values, prototypes, getters and setters. */
function freezeAll(roots: readonly unknown[]): void {
  const found = new Set<object>(roots.filter(isReachable));
  for (const each of found) {
    const descriptors = Object.getOwnPropertyDescriptors(each) as Record<PropertyKey, PropertyDescriptor>;
    const next = Reflect.ownKeys(descriptors).flatMap((key) => {
      const descriptor = descriptors[key] as PropertyDescriptor;
      return [descriptor.value as unknown, descriptor.get, descriptor.set];
    });
    for (const value of [...next, Object.getPrototypeOf(each) as unknown]) if (isReachable(value)) found.add(value);
  }
  // By `Object.freeze`, `Array.prototype` and `Object.prototype` too. To close those two member by member and then seal them
  // makes writes past a list's end quicker, and all other list code on the thread several times slower: do not.
  for (const each of found) Object.freeze(each);
}
