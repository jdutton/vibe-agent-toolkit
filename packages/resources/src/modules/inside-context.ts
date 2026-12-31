/**
 * The code that runs inside a module's context, compiled into it before any module runs.
 *
 * THE BOUNDARY: only code of this function touches a value that a module made or could have made. Whatever reads a
 * property of one, tests it, walks it, calls it or converts it may run the module's own code (a getter, a proxy), which
 * then runs in the middle of VAT's and may throw. So all of that happens here, under one `try`, and the host is
 * handed JSON text. The host hands over text, numbers, the caps they are held to, and functions the engine has just compiled. The host's own code
 * holds a module's value in one place, a late failure's reason, and passes it on unread.
 *
 * Two objects made elsewhere arrive here too. TypeScript's syntax trees, of a file or a fence, come from a context of their
 * own (`closed-typescript.ts`), frozen through, and a module is given them as they are. The rows of a reduce come as arrays
 * of the host's, which only the code here reads, to make the rows that the module is given.
 *
 * `insideContext` is taken as text, so it can name nothing outside itself: what it needs, it is given.
 */

import type { DataKind, DataNode, DataObject, DataTree, Json, TsKind } from '@vibe-agent-toolkit/schema/module-types';

import type { ParseLimits } from '../parse-limits.js';
import type { PackedTree } from '../projection/data-tree.js';

import type { ErrorsOfContext, Frames } from './error-frames.js';
import type { FileNames } from './inside-names.js';
import type { MadeBy } from './jobs.js';
import type { ProgramFile } from './program.js';
import type { SortedRows } from './sorted-rows.js';

/** What the context asks of its host. */
export interface ContextHost {
  /** Where a valid offset into the file's text lies. */
  readonly locate: (offset: number) => readonly [line: number, column: number];
  /** Where a valid offset into the text of a fence, by its number, lies in the file. */
  readonly locateInFence: (fence: number, offset: number) => readonly [line: number, column: number];
  /** @returns A data tree as {@link Inside.data} takes it, a script, or null when the text is none of `kind`, one of {@link InsideOptions.fenceKinds} */
  readonly parseFence: (fence: number, kind: string) => string | InsideScript | null;
}

/** Values of the host's that {@link insideContext} works to. */
export interface InsideOptions {
  /** What the engine says when a stack is full, or nothing if VAT could not find out. */
  readonly overflow: string;
  readonly saysStackIsFull: (name: unknown, message: unknown, signature: string) => boolean;
  readonly bufferBytesMax: number;
  /** The most of a module's own words that VAT keeps, in UTF-16 units. */
  readonly wordsMax: number;
  /** The most that VAT keeps of what a module prints, in UTF-16 units. */
  readonly printedMax: number;
  /** How many containers deep a declaration goes. */
  readonly declarationDepth: number;
  /** The type of a data node by its code in a {@link PackedTree}. */
  readonly nodeTypes: readonly DataNode['type'][];
  /** What a fence may be parsed as. */
  readonly fenceKinds: readonly string[];
}

/** What the context is told of a program: how its files are tied, and not their code. */
export interface InsideProgram {
  readonly entry: string;
  readonly files: readonly (Extract<ProgramFile, { kind: 'json' }> | Pick<Extract<ProgramFile, { kind: 'code' }>, 'kind' | 'path' | 'dependencies' | 'exports'>)[];
  /** The columns of each declared table. */
  readonly tables: Readonly<Record<string, readonly string[]>>;
  /** The longest text that any of them can hold. */
  readonly textMax: number;
  readonly parameters: object;
}

/** Why a module stopped, before the host has found the author's line. */
export type InsideStop =
  | { readonly outcome: 'over-stack' }
  /** VAT's own finding, about the whole of a file or of none. */
  | { readonly outcome: 'problem'; readonly problem: string; readonly path: string | null }
  | {
    readonly outcome: 'threw';
    readonly isError: boolean;
    readonly words: string | null;
    readonly frames: Frames;
  };
export type InsideDeclared = { readonly outcome: 'declared'; readonly made: MadeBy; readonly declaration: unknown } | InsideStop;
export type InsideMapped =
  /** What the map or the reduce returned, with an object in place of any value no column can hold, and null in place of what is not declared. */
  | { readonly outcome: 'returned'; readonly returned: unknown }
  | { readonly outcome: 'over-rows'; readonly found: number }
  | { readonly outcome: 'over-bytes' }
  | InsideStop;

/** The most that a module may return for one job. */
export type ReturnCaps = Pick<ParseLimits, 'outputRows' | 'outputBytes'>;

/** A parsed script, made and frozen in TypeScript's own context. */
export interface InsideScript {
  readonly kind: TsKind;
  readonly tree: object;
  /** The functions that read a tree, and TypeScript's names for its numbers. */
  readonly ts: object;
  /** What answers for a name of the tree. */
  readonly names: FileNames;
  /** An error of TypeScript's own is none of the module's context. */
  readonly errors: ErrorsOfContext;
}

/** What the host may ask of the context. Every answer is JSON text. */
export interface Inside {
  /** @param program - An {@link InsideProgram}, as JSON */
  readonly open: (program: string) => void;
  /** @param factory - The engine's own function for a file's code, which no module has met */
  readonly take: (path: string, factory: unknown) => void;
  /** @returns An {@link InsideDeclared} */
  readonly describe: () => string;
  /** @returns An {@link InsideMapped} */
  readonly raw: (text: string, binary: boolean, caps: ReturnCaps) => string;
  /**
   * @param tree - A {@link PackedTree} of `text`, as JSON
   * @returns An {@link InsideMapped}
   */
  readonly data: (kind: DataKind, text: string, tree: string, caps: ReturnCaps) => string;
  /** @returns An {@link InsideMapped} */
  readonly script: (script: InsideScript, text: string, caps: ReturnCaps) => string;
  /**
   * @param packed - Its `tree` and `fences`, as JSON
   * @returns An {@link InsideMapped}
   */
  readonly markdown: (text: string, packed: string, caps: ReturnCaps) => string;
  /** @returns An {@link InsideMapped} */
  readonly reduce: (rows: SortedRows, caps: ReturnCaps) => string;
  /** @returns The {@link InsideStop} of what a promise failed with */
  readonly late: (reason: unknown) => string;
  /** @returns The lines printed since it was last asked */
  readonly printed: () => string;
}

/** What {@link insideContext} leaves for the host to prune and freeze. */
interface Made {
  readonly inside: Inside;
  /** Does what must wait until nothing more is taken away. */
  readonly lift: () => void;
  /** Shared functions that no property of a global leads to. */
  readonly hidden: readonly unknown[];
}

/**
 * Runs before anything is pruned or frozen; the functions it returns run after.
 *
 * @param global - The context's own global object
 * @param ownErrors - What tells the context's own errors
 */
export function insideContext(global: Record<string, unknown>, host: ContextHost, { overflow, saysStackIsFull, bufferBytesMax, wordsMax, printedMax, declarationDepth, nodeTypes, fenceKinds }: InsideOptions, ownErrors: ErrorsOfContext): Made {
  type Loose = Record<PropertyKey, unknown>;
  type Callable = (...given: unknown[]) => unknown;
  type Read = () => unknown;
  type Getters = Record<string, Read>;
  type Body = (imports: object) => Generator<Getters, void>;
  const { create, defineProperty, freeze, isFrozen, keys } = Object;
  const { apply, construct } = Reflect;
  const isObject = (value: unknown): value is Loose => typeof value === 'object' && value !== null;
  /** Whether JSON spells a value that is no object as it is. */
  const isJson = (value: unknown): boolean => typeof value === 'string' || typeof value === 'boolean' || value === null || Number.isFinite(value);
  const isCallable = (value: unknown): value is Callable => typeof value === 'function';
  /** What `of` gives for each place of `list`, read by its number: a module's list may have an iterator of its own. */
  const eachOf = <Value>(list: ArrayLike<unknown>, of: (value: unknown) => Value): Value[] => {
    const made: Value[] = [];
    let index = 0;
    while (index < list.length) {
      made.push(of(list[index]));
      index += 1;
    }
    return made;
  };
  const promises = (global['Promise'] as PromiseConstructor).prototype;

  // --- A full stack, which no module may hide.

  /**
   * The engine's stack overflow that `thrown` is, that a failed release holds, or that asking runs into. What cannot be
   * read is none.
   */
  const overflowIn = (thrown: unknown): unknown => {
    if (!isObject(thrown)) return undefined;
    const found = new Set<unknown>([thrown]);
    for (const each of found) {
      if (!isObject(each)) continue;
      try {
        const { message } = each;
        // Asking filled the stack, and that is the answer. The message alone tells it: even the name of an error takes a
        // call to read, which would fail in its turn, for ever.
        if (each !== thrown && overflow !== '' && message === overflow) return each;
        const { name } = each;
        if (saysStackIsFull(name, message, overflow)) return each;
        if (name === 'SuppressedError') found.add(each['error']).add(each['suppressed']);
      } catch (error_) {
        found.add(error_);
      }
    }
    return undefined;
  };
  /** Throws on the overflow itself, never what led to it: whoever catches that next would run into it again to ask. */
  const passOn = (thrown: unknown): void => {
    const full = overflowIn(thrown);
    if (full !== undefined) throw full;
  };

  // `catch`, `finally` and the functions of `Promise` all go through `then`; `await` is behind the module's own `catch`. The
  // engine queues a handler where the handler was made, and nothing runs TypeScript's queue: so none but one made here.
  const { then: plainThen } = promises;
  const { name: thenName } = plainThen;
  const { [thenName]: guardedThen } = {
    [thenName](this: unknown, onFulfilled: unknown, onRejected: unknown): unknown {
      const guarded = isCallable(onRejected) ? (reason: unknown) => { passOn(reason); return onRejected(reason); } : onRejected;
      const own = isCallable(onFulfilled) ? (value: unknown) => onFulfilled(value) : onFulfilled;
      return apply(plainThen, this, [own, guarded]);
    },
  };
  Reflect.defineProperty(promises, thenName, { value: guardedThen });

  // --- What a module threw.

  const vatProblems = new WeakMap<object, InsideStop>();
  /** Stops the program with a finding of VAT's own, known again by its identity alone. */
  const stop = (problem: string, path: string | null): never => {
    const found = new Error(problem);
    vatProblems.set(found, { outcome: 'problem', problem, path });
    throw found;
  };
  /** What `read` gives, or `instead` if a module's code throws in it. A full stack is thrown on. */
  const reading = <Value>(read: () => Value, instead: Value): Value => {
    try {
      return read();
    } catch (error_) {
      passOn(error_);
      return instead;
    }
  };
  const wordsOf = (thrown: unknown, isError: boolean): string | null => {
    if (!isError && (isObject(thrown) || isCallable(thrown))) return null;
    const words = isError ? `${String((thrown as Error).name)}: ${String((thrown as Error).message)}` : String(thrown);
    return words.slice(0, wordsMax).toWellFormed();
  };
  const stopOf = (thrown: unknown): InsideStop => {
    const problem = vatProblems.get(thrown as object);
    if (problem !== undefined) return problem;
    try {
      passOn(thrown);
      return threwOf(thrown);
    } catch (error_) {
      if (overflowIn(error_) !== undefined) return { outcome: 'over-stack' };
      throw error_;
    }
  };
  /** The contexts whose errors a module may meet: its own, and TypeScript's once it has mapped a script. */
  let contexts = [ownErrors];
  const isAnError = (value: unknown): value is Error => contexts.some(({ isOne }) => isOne(value));
  const threwOf = (thrown: unknown): InsideStop => {
    const isError = reading(() => isAnError(thrown), false);
    // Reading `stack` for the first time is what has the engine hand over the frames.
    if (isError) reading(() => (thrown as Error).stack, undefined);
    return { outcome: 'threw', isError, words: reading(() => wordsOf(thrown, isError), null), frames: contexts.map(({ framesOf }) => framesOf(thrown)).find((frames) => frames !== undefined) ?? [] };
  };
  const answer = (work: () => InsideDeclared | InsideMapped): string => {
    try {
      return JSON.stringify(work());
    } catch (error_) {
      return JSON.stringify(stopOf(error_));
    }
  };

  // --- What a module prints. It is worked out whether it is kept or not, because reading it may run the module's code.

  let lines: string[] = [];
  let room = printedMax;
  const DEEPEST = 20;
  /** What shows a value that holds no others. */
  const shownAlone = (value: unknown): unknown => {
    if (isCallable(value)) {
      const { name } = value;
      return typeof name === 'string' && name !== '' ? `[Function ${name}]` : '[Function]';
    }
    return isJson(value) ? value : String(value);
  };
  /** A copy that JSON can spell. `budget.left` is how many values, and characters of texts, it may still have. */
  const shownIn = (value: unknown, holders: readonly unknown[], budget: { left: number }): unknown => {
    const whole = budget.left;
    budget.left -= 1 + (typeof value === 'string' ? value.length : 0);
    if (typeof value === 'string') return value.slice(0, whole);
    if (!isObject(value) || value instanceof RegExp) return shownAlone(value);
    if (isAnError(value)) return wordsOf(value, true);
    if (holders.includes(value)) return '[circular]';
    if (holders.length === DEEPEST) return '[...]';
    const inner = [...holders, value];
    if (value instanceof Map || value instanceof Set) return shownList([...value] as unknown[], inner, budget);
    if (Array.isArray(value) || ArrayBuffer.isView(value)) return shownList(value as unknown as ArrayLike<unknown>, inner, budget);
    const shown = create(null) as Loose;
    for (const key of keys(value)) {
      if (budget.left <= 0) break;
      shown[key] = shownIn(value[key], inner, budget);
    }
    return shown;
  };
  function shownList(list: ArrayLike<unknown>, holders: readonly unknown[], budget: { left: number }): unknown[] {
    const shown: unknown[] = [];
    for (let index = 0; index < list.length && budget.left > 0; index += 1) shown.push(shownIn(list[index], holders, budget));
    return shown;
  }
  const shownWord = (value: unknown): string => reading(() => {
    const shown = shownIn(value, [], { left: room });
    // What no other value holds is spelled as it is, not as JSON.
    return typeof shown === 'string' ? shown : JSON.stringify(shown);
  }, '[unreadable]');
  const print = (...said: unknown[]): void => {
    if (room <= 0) return;
    const line = eachOf(said, (value) => shownWord(value).slice(0, room + 1)).join(' ');
    lines.push(line.slice(0, room).toWellFormed());
    // Each line counts one more, so that empty ones have an end too.
    room -= line.length + 1;
    if (room <= 0) lines.push(`VAT keeps the first ${String(printedMax)} characters that a module prints`);
  };
  global['console'] ??= {};
  const methods = global['console'] as Loose;
  for (const name of ['debug', 'error', 'info', 'log', 'warn']) methods[name] = (...said: unknown[]) => { print(...said); };

  // --- Buffers, whose sizes the engine cannot always refuse. Each is converted once, and the engine is given the number.

  type Buffers = new (...given: unknown[]) => object;
  const PlainBuffer = global['ArrayBuffer'] as Buffers;
  const TypedArray = Object.getPrototypeOf(Uint8Array) as { prototype: object };
  const getterOf = (holder: object, key: PropertyKey): Callable => Object.getOwnPropertyDescriptor(holder, key)?.get as Callable;
  const bufferLength = getterOf(PlainBuffer.prototype as object, 'byteLength');
  const typedName = getterOf(TypedArray.prototype, Symbol.toStringTag);
  const tooLarge = (): never => { throw new RangeError(`A buffer may hold at most ${String(bufferBytesMax)} bytes`); };
  /** `size` as a number, which is no more than fits. */
  const sized = (size: unknown, each = 1): number => {
    const count = +(size as number);
    return count * each > bufferBytesMax ? tooLarge() : count;
  };
  const isBuffer = (value: object): boolean => reading(() => apply(bufferLength, value, []) !== undefined, false);
  /** What an object lists, read once, so that what was measured is what the engine is given. */
  const listed = (from: Loose, each: number): unknown[] => {
    const list: unknown[] = [];
    const add = (item: unknown): void => { if (list.push(item) * each > bufferBytesMax) tooLarge(); };
    const iterator = from[Symbol.iterator];
    if (iterator === undefined || iterator === null) {
      const length = sized(from['length'], each);
      for (let index = 0; index + 1 <= length; index += 1) add(from[index]);
    } else {
      for (const item of { [Symbol.iterator]: () => apply(iterator as Callable, from, []) as Iterator<unknown> }) add(item);
    }
    return list;
  };
  const replace = (name: string, make: (given: readonly unknown[]) => unknown[]): void => {
    const plain = global[name] as Buffers;
    const replaced = new Proxy(plain, { construct: (target, given, as) => construct(target, make(given), as as Callable) as object });
    global[name] = replaced;
    defineProperty(plain.prototype, 'constructor', { value: replaced });
  };
  for (const name of Object.getOwnPropertyNames(global)) {
    const plain = global[name] as Buffers & { BYTES_PER_ELEMENT: number };
    if (!isCallable(plain) || Object.getPrototypeOf(plain) !== TypedArray) continue;
    const { BYTES_PER_ELEMENT: each } = plain;
    replace(name, (given) => {
      const [from] = given;
      if (!isObject(from) && !isCallable(from)) return [sized(from, each)];
      if (isBuffer(from)) return [...given];
      if (apply(typedName, from, []) !== undefined) {
        sized((from as unknown as Uint8Array).length, each);
        return [from];
      }
      return [listed(from as Loose, each)];
    });
  }
  for (const name of ['transfer', 'transferToFixedLength']) {
    const plain = (PlainBuffer.prototype as Loose)[name] as Callable;
    defineProperty(PlainBuffer.prototype, name, { value: new Proxy(plain, { apply: (target, self, [size]) => apply(target, self, size === undefined ? [] : [sized(size)]) as unknown }) });
  }
  replace('ArrayBuffer', ([size, options]) => {
    const length = sized(size);
    const most = isObject(options) ? options['maxByteLength'] : undefined;
    return most === undefined ? [length] : [length, { maxByteLength: sized(most) }];
  });

  // --- Built-ins that stay usable once they are frozen.

  // An engine with no `using` has no `SuppressedError`.
  const errors = [Error, AggregateError, EvalError, RangeError, ReferenceError, SyntaxError, TypeError, URIError, global['SuppressedError']].filter((each) => each !== undefined) as { readonly prototype: object }[];

  /**
   * An inherited read-only property blocks a plain assignment on the heir, so these names become accessors that
   * define the property on the heir: `error.name = 'X'` still works.
   */
  const lift = (proto: object, names: readonly PropertyKey[]): void => {
    for (const name of names) {
      const { value, enumerable = false } = (Object.getOwnPropertyDescriptor(proto, name) ?? {}) as { value?: unknown; enumerable?: boolean };
      if (value === undefined) continue;
      // The getter keeps it from the walk that freezes the rest.
      freeze(value);
      const get = (): unknown => value;
      const set = function (this: object, given: unknown): void {
        if (this === proto || isFrozen(this)) throw new TypeError(`Cannot assign to ${String(name)} of a built-in or frozen object`);
        defineProperty(this, name, { value: given, writable: true, enumerable: true, configurable: true });
      };
      defineProperty(proto, name, { get, set, enumerable, configurable: false });
    }
  };

  // --- What a module is given.

  /** A copy of plain data, `depth` containers deep: what is deeper, or is no data, becomes null. */
  const dataOf = (value: unknown, depth: number): unknown => {
    if (!isObject(value)) return ['function', 'symbol', 'bigint'].includes(typeof value) ? null : value;
    if (depth === 0) return null;
    if (Array.isArray(value)) return freeze(eachOf(value, (each) => dataOf(each, depth - 1)));
    const copy = {};
    for (const key of keys(value)) defineProperty(copy, key, { value: dataOf(value[key], depth - 1), enumerable: true });
    return freeze(copy);
  };
  const frozenJson = (text: string): unknown => {
    const deepFreeze = (value: unknown): unknown => {
      if (isObject(value)) {
        for (const each of Object.values(value)) deepFreeze(each);
        freeze(value);
      }
      return value;
    };
    return deepFreeze(JSON.parse(text));
  };
  /** What each token stands for, and which function returned it. */
  const defined = new WeakMap<object, { readonly made: MadeBy; readonly module: unknown }>();
  const define = (made: MadeBy, module: unknown): object => {
    let tables: unknown;
    const token = {
      // Few modules read it, and every file mapped makes a token.
      get tables(): unknown {
        tables ??= isObject(module) ? dataOf(module['tables'], declarationDepth - 1) : undefined;
        return tables;
      },
    };
    defined.set(token, { made, module });
    return freeze(token);
  };
  const defineMap = (module: unknown): object => define('map', module);
  const defineReduce = (module: unknown): object => define('reduce', module);
  const authoring = freeze({ defineMap, defineReduce });
  const bounded = (given: unknown, max: unknown): object => {
    if (typeof given !== 'string' || typeof max !== 'number' || !Number.isInteger(max) || max < 0) throw new TypeError('bounded takes a text and the most UTF-16 units it may have');
    if (given.length <= max) return freeze({ text: given, cut: false });
    const splits = (given.codePointAt(max - 1) ?? 0) > 0xffff;
    return freeze({ text: given.slice(0, splits ? max - 1 : max), cut: true });
  };

  // The tree of a data file, frozen as it is made.

  /** The text of each key that is no text. */
  const keyTexts = new WeakMap<DataNode, string>();
  const membersOf = new WeakMap<DataObject, ReadonlyMap<string, DataNode>>();
  const keyTextOf = (key: DataNode): string => keyTexts.get(key) ?? key.value as string;
  /** The value of an object's `entries`, the last of a repeated key. An inherited name, `__proto__` above all, is defined: assigning it is not the same. */
  const valueOf = (entries: DataObject['entries']): Record<string, Json> => {
    const value: Record<string, Json> = {};
    for (const { key, value: { value: held } } of entries) {
      const name = keyTextOf(key);
      if (name in value) defineProperty(value, name, { value: held, enumerable: true, writable: true, configurable: true });
      else value[name] = held;
    }
    return freeze(value);
  };
  const treeOf = (packed: string): DataTree => {
    const { documents: count, numbers, texts } = JSON.parse(packed) as PackedTree;
    const nodes: DataNode[] = [];
    let at = 0;
    const next = (): number => {
      at += 1;
      return numbers[at - 1] as number;
    };
    const textAt = (place: number): string => texts[place] as string;
    const nodeOf = (): DataNode => {
      const [type, start, end, tagAt, more] = [nodeTypes[next()], next(), next(), next(), next()];
      const span = { start, end, tag: tagAt === -1 ? null : textAt(tagAt) };
      const ordinal = nodes.length;
      // Its place is taken before what it holds is made: an alias names a node by it.
      nodes.push(null as unknown as DataNode);
      const node = freeze(madeOf(type, span, more));
      nodes[ordinal] = node;
      return node;
    };
    const madeOf = (type: DataNode['type'] | undefined, span: Pick<DataNode, 'start' | 'end' | 'tag'>, more: number): DataNode => {
      switch (type) {
        case 'object': {
          const entries = listOf(more, () => {
            const text = next();
            const key = nodeOf();
            if (text !== -1) keyTexts.set(key, textAt(text));
            return freeze({ key, value: nodeOf() });
          });
          return { type, value: valueOf(entries), entries, ...span };
        }
        case 'array': {
          const items = listOf(more, nodeOf);
          return { type, value: freeze(items.map(({ value }) => value)), items, ...span };
        }
        case 'alias': {
          const target = nodes[more] as Exclude<DataNode, { type: 'alias' }>;
          return { type, value: target.value, target, ...span };
        }
        case 'number': {
          const value = next() as number | null;
          return { type, value: value ?? Number(textAt(next())), lexeme: textAt(more), ...span };
        }
        case 'string': return { type, value: textAt(more), ...span };
        case 'boolean': return { type, value: more === 1, ...span };
        case 'null': case undefined: return { type: 'null', value: null, ...span };
      }
    };
    return freeze({ documents: listOf(count, nodeOf) });
  };
  const listOf = <Value>(length: number, make: () => Value): readonly Value[] => {
    const list: Value[] = [];
    while (list.length < length) list.push(make());
    return freeze(list);
  };
  const childOf = (from: DataNode, step: unknown): DataNode | undefined => {
    const held = from.type === 'alias' ? from.target : from;
    if (held.type === 'array') return typeof step === 'number' ? held.items[step] : undefined;
    if (held.type !== 'object') return undefined;
    // Made for the first question about it: most objects are asked none.
    const members = membersOf.get(held) ?? new Map(held.entries.map(({ key, value }) => [keyTextOf(key), value]));
    membersOf.set(held, members);
    return members.get(String(step));
  };
  const nodeAt = (from: DataNode, ...path: readonly unknown[]): DataNode | null => {
    let node: DataNode | undefined = from;
    for (const step of path) {
      if (node === undefined) break;
      node = childOf(node, step);
    }
    return node ?? null;
  };
  /** What the host answers. Its error is of its own realm, and all that this code may run out of is stack; what else a parser throws, the host fails the job for. */
  const fromHost = <Value>(ask: () => Value): Value => {
    try {
      return ask();
    } catch {
      throw new RangeError(overflow);
    }
  };
  const placesIn = (text: string, locate: ContextHost['locate']): Callable => freeze((offset: unknown) => {
    if (typeof offset !== 'number' || !Number.isInteger(offset) || offset < 0 || offset > text.length) throw new RangeError('positionAt takes an offset into the text');
    const [line, column] = fromHost(() => locate(offset));
    return freeze({ line, column });
  });
  const inputOf = (text: string, ofKind: object): object => freeze({ ...ofKind, text, parameters, bounded, positionAt: placesIn(text, host.locate) });

  // What each kind of file has of its own.
  const dataFile = (kind: DataKind, tree: string): object => ({ kind, tree: treeOf(tree), nodeAt });
  const scriptFile = ({ kind, tree, ts, names: { declarationsOf, globalStatus }, errors: ofTypeScript }: InsideScript): object => {
    contexts = [ownErrors, ofTypeScript];
    return { kind, tree, ts, declarationsOf, globalStatus };
  };
  const kindsOfFence = new Set(eachOf(fenceKinds, String));
  const kindWords = [...kindsOfFence].map((kind) => `\`${kind}\``).join(', ').replace(/, (?=[^,]*$)/u, ' or ');
  const fenceOf = ({ info, text }: { readonly info: string; readonly text: string }, fence: number): object => {
    const parsed = new Map<string, unknown>();
    const parse = (kind: string): unknown => {
      const read = fromHost(() => host.parseFence(fence, kind));
      if (read === null) return null;
      return freeze(typeof read === 'string' ? dataFile(kind as DataKind, read) : scriptFile(read));
    };
    return freeze({
      info, text, positionAt: placesIn(text, (offset) => host.locateInFence(fence, offset)),
      parse: freeze((kind: unknown) => {
        if (typeof kind !== 'string' || !kindsOfFence.has(kind)) throw new TypeError(`A fence parses as ${kindWords}`);
        if (!parsed.has(kind)) parsed.set(kind, parse(kind));
        return parsed.get(kind);
      }),
    });
  };
  const markdownFile = (packed: string): object => {
    const { tree, fences } = frozenJson(packed) as { readonly tree: object; readonly fences: readonly { readonly info: string; readonly text: string }[] };
    return { kind: 'markdown', tree, fences: freeze(fences.map((fence, at) => fenceOf(fence, at))) };
  };

  /** The rows of a reduce, made here so that they are objects of its own context, and frozen. No declared name is `__proto__`, so each can be assigned. */
  const rowsOf = ({ texts, lists }: SortedRows): object => {
    const rows: Loose = {};
    for (const { name, order, columns } of lists) {
      const list: object[] = [];
      for (const at of order) {
        const row: Loose = {};
        for (const { name: column, type, numbers } of columns) row[column] = cellFrom(numbers[at] as number, type, texts);
        list.push(freeze(row));
      }
      rows[name] = freeze(list);
    }
    return freeze(rows);
  };
  const cellFrom = (number: number, type: SortedRows['lists'][number]['columns'][number]['type'], texts: readonly string[]): unknown => {
    if (Number.isNaN(number)) return null;
    if (type === 'text') return texts[number];
    return type === 'boolean' ? number === 1 : number;
  };

  // --- The program.

  let program: InsideProgram = { entry: '', files: [], tables: {}, textMax: 0, parameters: {} };
  let parameters: unknown;
  const bodies = new Map<string, Body>();
  const json = new Map<string, object>();
  /** The namespaces of a module that imports no code of this program, which are the same for every file. */
  const fixedImports = new Map<string, object>();
  /** The modules another one imports, or passes on whole. */
  const imported = new Set<string>();

  const expose = (namespace: object, names: readonly (readonly [string, Read])[]): object => {
    for (const [name, get] of names) defineProperty(namespace, name, { get, enumerable: true });
    return freeze(namespace);
  };
  const always = (value: unknown): Read => freeze(() => value);
  /** A JSON file's namespace, whose one export is its value. It is frozen, so every file mapped shares it. */
  const openJson = (path: string): object => {
    const held = json.get(path);
    if (held !== undefined) return held;
    const file = program.files.find((each) => each.path === path);
    let value: unknown;
    try {
      value = frozenJson(file?.kind === 'json' ? file.text : '');
    } catch (error_) {
      passOn(error_);
      stop('It is not valid JSON', path);
    }
    const opened = expose(create(null) as object, [['default', always(value)]]);
    json.set(path, opened);
    return opened;
  };
  const namespaceOf = (path: string | null, namespaces: ReadonlyMap<string, object>): object => (path === null ? authoring : namespaces.get(path) ?? openJson(path));
  const importsOf = (path: string, dependencies: readonly (readonly [string, string | null])[], namespaces: ReadonlyMap<string, object>): object => {
    const held = fixedImports.get(path);
    if (held !== undefined) return held;
    const imports = create(null) as Record<string, object>;
    for (const [specifier, from] of dependencies) imports[specifier] = namespaceOf(from, namespaces);
    if (!dependencies.some(([, from]) => from !== null && bodies.has(from))) fixedImports.set(path, imports);
    return freeze(imports);
  };
  /**
   * Ties every module to what it imports, then runs their top levels in the program's order. It runs for every file
   * mapped, so what no module reads is not made: most maps are one module that nothing imports.
   */
  const run = (): Getters | undefined => {
    const own = new Map<string, Getters>();
    const namespaces = new Map<string, object>();
    for (const path of imported) namespaces.set(path, create(null) as object);
    const running: Generator<Getters, void>[] = [];
    for (const file of program.files) {
      if (file.kind === 'json') continue;
      const body = (bodies.get(file.path) as Body)(importsOf(file.path, file.dependencies, namespaces));
      own.set(file.path, body.next().value as Getters);
      running.push(body);
    }
    for (const file of program.files) {
      const namespace = namespaces.get(file.path);
      if (namespace === undefined || file.kind === 'json') continue;
      expose(namespace, file.exports.map(([name, { path, as }]) => {
        const getters = path === null ? undefined : own.get(path);
        if (as !== '*' && getters !== undefined) return [name, getters[as] as Read];
        const from = namespaceOf(path, namespaces);
        return [name, always(as === '*' ? from : (from as Loose)[as])];
      }));
    }
    for (const body of running) body.next();
    return own.get(program.entry);
  };
  /** Runs every module of the program afresh and returns what the entry defined, with its `map` or `reduce`, read once. */
  const entryModule = (): { made: MadeBy; module: Loose; work: Callable } => {
    const { entry } = program;
    const token = run()?.['default']?.();
    const { made, module } = defined.get(token as object) ?? stop('Its default export is not what `defineMap` or `defineReduce` returns', entry);
    const work = isObject(module) ? module[made] : undefined;
    if (isCallable(work)) return { made, module: module as Loose, work };
    return stop(`It gives \`${made === 'map' ? 'defineMap' : 'defineReduce'}\` no \`${made}\` function`, entry);
  };

  // --- What a map or a reduce returned.

  /** Has the program map one file, given what only its kind has. */
  const mapped = (text: string, caps: ReturnCaps, ofKind: () => object): string => worked(caps, () => inputOf(text, ofKind()));
  const worked = (caps: ReturnCaps, input: () => object): string => answer(() => {
    const { made, module, work } = entryModule();
    const returned = apply(work, module, [input()]);
    if (isObject(returned) && isCallable(returned['then'])) stop(`It returned a promise: a ${made} is synchronous`, null);
    return returnedOf(returned, caps);
  });
  /**
   * A value a column could hold, or an object in its place, which none can. A longer text than any can hold is cut to one
   * unit too many, so that a map that gives its whole file in every row is refused before the copies fill the memory.
   */
  const cellOf = (value: unknown): unknown => {
    if (typeof value === 'string') return value.slice(0, program.textMax + 1);
    return isJson(value) ? value : {};
  };
  /** The columns of `row`, each read once, and one more, which no table declares, if it has any other key. */
  const rowOf = (row: unknown, columns: readonly string[]): unknown => {
    if (!isObject(row) || Array.isArray(row)) return null;
    const copy = create(null) as Loose;
    for (const column of columns) copy[column] = cellOf(row[column]);
    if (keys(row).some((key) => !(key in copy))) copy[''] = null;
    return copy;
  };
  /** The fewest bytes a row of {@link rowOf} can have as JSON: no unit of a text or a name is less than one, and each column has two quotes, a colon and a comma or brace. */
  const leastBytes = (row: unknown): number => {
    let bytes = 0;
    if (isObject(row)) for (const column of keys(row)) bytes += column.length + 4 + (typeof row[column] === 'string' ? row[column].length : 0);
    return bytes;
  };
  /**
   * Copies the rows of `lists` into `copy`, unless they are too many bytes. It stops as soon as they are: a list may name one
   * long text any number of times, which only its JSON would hold as often.
   */
  const isCopied = (lists: readonly (readonly [string, unknown[], number])[], copy: Loose, outputBytes: number): boolean => {
    let bytes = 0;
    for (const [table, list, length] of lists) {
      const rows: unknown[] = [];
      for (let index = 0; index < length; index += 1) {
        const row = rowOf(list[index], program.tables[table] as string[]);
        bytes += leastBytes(row);
        if (bytes > outputBytes) return false;
        rows.push(row);
      }
      copy[table] = rows;
    }
    return true;
  };
  const returnedOf = (returned: unknown, { outputRows, outputBytes }: ReturnCaps): InsideMapped => {
    if (!isObject(returned) || Array.isArray(returned)) return { outcome: 'returned', returned: null };
    const copy = create(null) as Loose;
    const lists: [string, unknown[], number][] = [];
    let found = 0;
    for (const table of keys(program.tables)) {
      const list = returned[table];
      copy[table] = null;
      const length = Array.isArray(list) ? +(list.length) : -1;
      if (!Number.isInteger(length) || length < 0) continue;
      lists.push([table, list as unknown[], length]);
      found += length;
    }
    for (const key of keys(returned)) if (!(key in copy)) copy[key] = null;
    if (found > outputRows) return { outcome: 'over-rows', found };
    return isCopied(lists, copy, outputBytes) ? { outcome: 'returned', returned: copy } : { outcome: 'over-bytes' };
  };

  return {
    inside: {
      open: (text) => {
        program = JSON.parse(text) as InsideProgram;
        parameters = frozenJson(JSON.stringify(program.parameters));
        for (const file of program.files) if (file.kind === 'code') for (const [, path] of file.dependencies) if (path !== null) imported.add(path);
        for (const { kind, path } of program.files) if (kind === 'json') imported.delete(path);
      },
      take: (path, factory) => {
        const named = freeze((nameless: object) => { defineProperty(nameless, 'name', { value: 'default' }); });
        bodies.set(path, (factory as Callable)(passOn, named) as Body);
      },
      describe: () => answer(() => {
        const { made, module } = entryModule();
        const declaration = create(null) as Loose;
        for (const key of keys(module)) if (key !== made) declaration[key] = dataOf(module[key], declarationDepth - 1);
        return { outcome: 'declared', made, declaration };
      }),
      raw: (text, binary, caps) => mapped(text, caps, () => ({ kind: 'raw', binary })),
      data: (kind, text, tree, caps) => mapped(text, caps, () => dataFile(kind, tree)),
      script: (script, text, caps) => mapped(text, caps, () => scriptFile(script)),
      markdown: (text, packed, caps) => mapped(text, caps, () => markdownFile(packed)),
      reduce: (rows, caps) => worked(caps, () => freeze({ rows: rowsOf(rows), parameters, bounded })),
      late: (reason) => answer(() => stopOf(reason)),
      printed: () => {
        const said = JSON.stringify(lines);
        lines = [];
        room = printedMax;
        return said;
      },
    },
    lift: () => {
      lift(Object.prototype, Reflect.ownKeys(Object.prototype));
      for (const kind of errors) lift(kind.prototype, ['name', 'message', 'toString', 'constructor']);
    },
    hidden: [passOn, defineMap, defineReduce, authoring, bounded, nodeAt],
  };
}
