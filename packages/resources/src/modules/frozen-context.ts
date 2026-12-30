/**
 * The one context a map's modules run in, on one parse thread. Its built-ins are pruned to a fixed list and
 * frozen, so running the modules again gives each file fresh state without the cost of a new context.
 *
 * It keeps accidents out of a map's answer: state carried between files, a clock, the host's locale. It is
 * no security boundary, and `node:vm` is not one.
 */

import vm from 'node:vm';

import { NODE_TYPES } from '../projection/data-tree.js';

import { type ContextHost, type Inside, insideContext, type InsideOptions, type Made } from './inside-context.js';
import { LISTED_BY_SYNTAX, LISTED_GLOBALS, type ListedMembers, spelled } from './listed-globals.js';
import { attempt } from './thrown.js';

export interface ModuleContext {
  readonly global: vm.Context;
  readonly given: Inside;
  /** The prototype of its promises, which no other context's have. */
  readonly promises: object;
}

const OPTIONS: Omit<InsideOptions, 'overflow'> = {
  // As many as the largest file VAT reads eight times over. The engine ends the whole process on a size it cannot
  // count, and the pool can stop a map only between two allocations.
  bufferBytesMax: 64 * 1024 * 1024,
  wordsMax: 1000,
  printedMax: 65_536,
  // Itself, `parameters`, one of them, its `of`, and that one's `oneOf`.
  declarationDepth: 5,
  nodeTypes: NODE_TYPES,
};

/** @param overflow - What the engine says when a stack is full */
export function openModuleContext(host: ContextHost, overflow: string): ModuleContext {
  // Promises left running settle when a script ends, so {@link settlePromises} can finish them with the file that made them.
  const global = vm.createContext(vm.constants.DONT_CONTEXTIFY, { codeGeneration: { strings: false, wasm: false }, microtaskMode: 'afterEvaluate' });
  const { prototype: promises } = Reflect.get(global, 'Promise') as PromiseConstructor;
  const open = vm.compileFunction(`'use strict'; return (${insideContext.toString()})(global, host, options);`, ['global', 'host', 'options'], { parsingContext: global, filename: 'vat' }) as typeof insideContext;
  const { inside, lift, hidden }: Made = open(global, host, { ...OPTIONS, overflow });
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
  freezeAll([global, inside, ...bySyntax, ...hidden]);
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
  for (const each of found) Object.freeze(each);
}
