/**
 * `insideContext`, called as the plain function it is: on the test's own thread, with stand-ins for the globals it
 * rewrites, so that nothing of the test runner's is replaced. What a real context adds (its pruned and frozen built-ins,
 * the engine's own frames) is for the `module-*` tests that open one.
 */

import type { ErrorsOfContext } from '../../src/modules/error-frames.js';
import { type ContextHost, type Inside, insideContext, type InsideDeclared, type InsideMapped, type InsideProgram, type InsideStop, type ReturnCaps } from '../../src/modules/inside-context.js';
import { AUTHORING_SPECIFIER } from '../../src/modules/program.js';
import { FENCE_KINDS } from '../../src/modules/read-tree.js';
import { overflowMessage, saysStackIsFull } from '../../src/parse-limits.js';
import { NODE_TYPES } from '../../src/projection/data-tree.js';

export const ENTRY_FILE = 'rule.ts';
/** What this engine says of a full stack. */
export const FULL = overflowMessage();
export const WORDS_MAX = 100;
export const PRINTED_MAX = 100;
export const BUFFER_MAX = 64;
export const TEXT_MAX = 8;
export const DECLARATION_DEPTH = 3;
export const PARAMETERS = { most: { words: 3 } };
export const CAPS: ReturnCaps = { outputRows: 4, outputBytes: 1000 };

type Getters = Record<string, () => unknown>;
type Imports = Readonly<Record<string, Readonly<Record<string, unknown>>>>;
/** One file's code as `compileModule` has it: it yields a getter for each export, then runs its top level. */
type Code = (imports: Imports) => Generator<Getters, void>;

/** The errors of the context: every one the test's thread makes, each thrown at one known place. */
const OWN_ERRORS: ErrorsOfContext = { isOne: (thrown) => thrown instanceof Error, framesOf: (thrown) => (thrown instanceof Error ? [[ENTRY_FILE, 3, 7]] : undefined), shared: [] };

/** A constructor that makes what `plain` makes, on a prototype of its own with `own` of the plain one's members. */
function standIn(plain: new (...given: never[]) => object, own: readonly string[]): object {
  const made = function (this: unknown, ...given: unknown[]): object {
    return Reflect.construct(plain, given, new.target as unknown as typeof plain) as object;
  };
  const members = Object.fromEntries(own.map((name) => [name, Object.getOwnPropertyDescriptor(plain.prototype, name) as PropertyDescriptor]));
  made.prototype = Object.create(plain.prototype as object, { ...members, constructor: { value: made, writable: true, configurable: true } }) as object;
  return Object.setPrototypeOf(made, Object.getPrototypeOf(plain) as object) as object;
}

export interface Globals {
  readonly Promise: PromiseConstructor;
  readonly ArrayBuffer: new (size: unknown, options?: object) => ArrayBuffer;
  readonly Uint8Array: new (...given: unknown[]) => Uint8Array;
  readonly Float64Array: new (...given: unknown[]) => Float64Array;
  readonly console: Readonly<Record<'debug' | 'error' | 'info' | 'log' | 'warn', (...said: unknown[]) => void>>;
}

function globalsHere(): Record<string, unknown> {
  const numbersOf = (plain: typeof Uint8Array | typeof Float64Array): object => Object.assign(standIn(plain, []), { BYTES_PER_ELEMENT: plain.BYTES_PER_ELEMENT });
  return {
    Promise: class extends Promise<unknown> {},
    ArrayBuffer: standIn(ArrayBuffer, ['byteLength', 'transfer', 'transferToFixedLength']),
    Uint8Array: numbersOf(Uint8Array),
    Float64Array: numbersOf(Float64Array),
    SuppressedError: undefined,
  };
}

const HOST: ContextHost = { locate: (offset) => [1, offset + 1], locateInFence: (fence, offset) => [fence + 10, offset + 1], parseFence: () => null };

/** A program of code files, each given with what it imports and exports, and of JSON files, given as text. */
type Files = Readonly<Record<string, string | {
  readonly code: Code;
  readonly imports?: Readonly<Record<string, string | null>>;
  readonly exports?: Extract<InsideProgram['files'][number], { kind: 'code' }>['exports'];
}>>;

export interface Here {
  readonly global: Globals;
  readonly inside: Inside;
  readonly describe: () => InsideDeclared;
  readonly raw: (text?: string, caps?: Partial<ReturnCaps>) => InsideMapped;
  readonly printed: () => string[];
  readonly late: (reason: unknown) => InsideStop;
}

/** Opens a program whose tables have the one column `value`. Its entry is {@link ENTRY_FILE}. */
export function openHere(files: Files, host: Partial<ContextHost> = {}, change: Partial<InsideProgram> = {}): Here {
  const global = globalsHere();
  const options = {
    overflow: FULL, saysStackIsFull, bufferBytesMax: BUFFER_MAX, wordsMax: WORDS_MAX, printedMax: PRINTED_MAX,
    declarationDepth: DECLARATION_DEPTH, nodeTypes: NODE_TYPES, fenceKinds: Object.keys(FENCE_KINDS),
  };
  const { inside } = insideContext(global, { ...HOST, ...host }, options, OWN_ERRORS);
  const program: InsideProgram = {
    entry: ENTRY_FILE,
    files: Object.entries(files).map(([path, file]) => (typeof file === 'string'
      ? { kind: 'json', path, text: file }
      : { kind: 'code', path, dependencies: Object.entries({ [AUTHORING_SPECIFIER]: null, ...file.imports }), exports: file.exports ?? [] })),
    tables: { answers: ['value'] },
    textMax: TEXT_MAX,
    parameters: PARAMETERS,
    ...change,
  };
  inside.open(JSON.stringify(program));
  for (const [path, file] of Object.entries(files)) if (typeof file !== 'string') inside.take(path, () => file.code);
  const parsed = <Answer>(text: string): Answer => JSON.parse(text) as Answer;
  return {
    global: global as unknown as Globals,
    inside,
    describe: () => parsed(inside.describe()),
    raw: (text = '', caps = {}) => parsed(inside.raw(text, false, { ...CAPS, ...caps })),
    printed: () => parsed(inside.printed()),
    late: (reason) => parsed(inside.late(reason)),
  };
}

type Definition = Readonly<Record<string, unknown>>;

/** The code of a file whose default export is `defined`, as `defineMap` or `defineReduce` returns it. */
export function defining(defined: unknown, by: 'defineMap' | 'defineReduce' = 'defineMap'): { readonly code: Code } {
  return {
    *code(imports) {
      let token: unknown = null;
      yield { default: () => token };
      const given = typeof defined === 'function' ? (defined as (imports: Imports) => unknown)(imports) : defined;
      token = (imports[AUTHORING_SPECIFIER] as Record<string, (module: unknown) => unknown>)[by]?.(given);
    },
  };
}

/** A program of one map. */
export function mapHere(map: (file: never) => unknown, host: Partial<ContextHost> = {}, more: Definition = {}): Here {
  return openHere({ [ENTRY_FILE]: defining({ ...more, map }) }, host);
}

/** What `of` gives for the file a map is given, as JSON spells it, or what the map stopped with. */
export function seenBy(of: (file: never) => unknown, ask: (inside: Inside) => string, host: Partial<ContextHost> = {}): unknown {
  let seen: unknown;
  const here = mapHere((file) => {
    seen = of(file);
    return { answers: [] };
  }, host);
  const answer = JSON.parse(ask(here.inside)) as InsideMapped;
  return answer.outcome === 'returned' ? seen : answer;
}
