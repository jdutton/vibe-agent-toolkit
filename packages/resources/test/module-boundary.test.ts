/**
 * The boundary `inside-context.ts` states: only code of the context itself touches a value that a module made. Here every
 * such value is a proxy whose every trap reports which file's code set it off.
 */

import vm from 'node:vm';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LateFailures } from '../src/modules/late-failures.js';
import { mappedFile, OpenProgram } from '../src/modules/run-program.js';
import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';

import { ENTRY, programOf } from './helpers/map-modules.js';

/** Which code set off each trap: `inside`, or the frame of the host's. */
let visits: string[] = [];
/** What a module handed out through `give`. */
let given: unknown[] = [];

function visited(): void {
  const frames = String(new Error('visited').stack).split('\n').slice(2);
  const caller = frames.find((frame) => !/[( ]tools\//.test(frame) && !/<anonymous>\)?$/.test(frame)) ?? 'unknown';
  visits.push(/[( ]vat:\d+/.test(caller) ? 'inside' : caller.trim());
}

/** Gives the entry two names of the test's own, `visited` and `give`, and leaves every other compile alone. */
beforeEach(() => {
  visits = [];
  given = [];
  const compile = vm.compileFunction;
  vi.spyOn(vm, 'compileFunction').mockImplementation((code, params, options) => {
    if (options?.filename !== ENTRY) return compile(code, params, options);
    const made = compile(code, ['visited', 'give', ...params ?? []], options) as (...all: unknown[]) => unknown;
    return ((...rest: unknown[]) => made(visited, (value: unknown) => { given.push(value); }, ...rest)) as ReturnType<typeof compile>;
  });
});
afterEach(() => { vi.restoreAllMocks(); });

const WATCHED = `
const watched = (target) => new Proxy(target, new Proxy({}, { get: (_, trap) => (...args) => { visited(); return Reflect[trap](...args); } }));
const deep = (value) => (typeof value === 'object' && value !== null || typeof value === 'function'
  ? watched(typeof value === 'function' ? value : Array.isArray(value) ? value.map(deep) : Object.fromEntries(Object.entries(value).map(([key, each]) => [key, deep(each)]))) : value);`;
const SPEC = "{ input: { kinds: ['raw'] }, tables: { answers: { value: { type: 'text', max: 9 } } }, map }";
const module = (map: string, spec = SPEC, head = ''): string => `import { defineMap } from 'vibe-agent-toolkit/authoring'; ${WATCHED}\n${head}\nconst map = ${map};\nexport default defineMap(${spec});`;
const ROWS = "({ answers: [{ value: 'a' }] })";

interface Ran { readonly answers: readonly string[]; readonly program: OpenProgram }
function ran(source: string): Ran {
  const program = new OpenProgram(programOf(source));
  return { program, answers: [program.describe(DEFAULT_PARSE_LIMITS).outcome, program.map(mappedFile('text'), DEFAULT_PARSE_LIMITS, true).outcome] };
}

describe('no code of the host touches', () => {
  it.each<readonly [what: string, source: string, answers: readonly string[], isTouched: boolean]>([
    ['what a map throws', module('() => { throw watched({}); }'), ['declared', 'stopped'], true],
    ['an error a map throws', module("() => { throw watched(new Error('x')); }"), ['declared', 'stopped'], true],
    ['the parts of an error', module("() => { throw Object.defineProperties(new Error('x'), { name: { value: watched({}) }, message: { value: watched({}) }, stack: { value: watched({}) } }); }"), ['declared', 'stopped'], true],
    ['frames a map made up', module("() => { const e = new Error('x'); Error.prepareStackTrace(e, watched([watched({ getFileName: () => visited(), getLineNumber: () => 1 })])); throw e; }"), ['declared', 'stopped'], true],
    ['what a module throws as it loads', `${WATCHED}\nthrow watched({});`, ['stopped', 'stopped'], true],
    ['what a map returns, down to a row', module(`() => deep(${ROWS})`), ['declared', 'rows'], true],
    ['a value that should be text', module('() => ({ answers: [{ value: watched({}) }] })'), ['declared', 'misfit'], false],
    ['a list that is no array', module('() => ({ answers: watched({}) })'), ['declared', 'misfit'], false],
    ['a promise a map returns', module('() => watched((async () => {})())'), ['declared', 'stopped'], true],
    ['what `defineMap` is given', module(`() => ${ROWS}`, `deep(${SPEC})`), ['declared', 'rows'], true],
    ['the map', module(`watched(() => ${ROWS})`), ['declared', 'rows'], true],
    ['a default export of its own', `${WATCHED}\nexport default watched({});`, ['stopped', 'stopped'], false],
    ['what a module prints', module(`() => { console.log(deep({ a: [1], f() {} }), watched(new Error('x'))); return ${ROWS}; }`), ['declared', 'rows'], true],
    ['what a map gives the functions it was given', module(`({ positionAt, bounded }) => { for (const call of [() => positionAt(watched({})), () => bounded(watched({}), 1), () => new Uint8Array(watched({ length: 2 })), () => new ArrayBuffer(watched({ valueOf: () => 2 }))]) try { call(); } catch {} return ${ROWS}; }`), ['declared', 'rows'], true],
  ])('%s', (_what, source, answers, isTouched) => {
    const ends = ran(source).answers;
    expect(visits.filter((visit) => visit !== 'inside')).toStrictEqual([]);
    expect(ends).toStrictEqual(answers);
    expect(visits.length > 0).toBe(isTouched);
  });

  it('what a promise fails with, or a promise that failed', async () => {
    const { program } = ran(module(`() => { const p = (async () => {})(); Object.setPrototypeOf(p, watched({})); give(watched(new Error('x'))); give(p); return ${ROWS}; }`));
    const [reason, promise] = given;
    const failures = new LateFailures();
    failures.keep(reason, promise);
    expect(await program.settled(program.map(mappedFile('text'), DEFAULT_PARSE_LIMITS, false), failures.next, DEFAULT_PARSE_LIMITS)).toMatchObject({ outcome: 'stopped', words: 'Error: x' });
    expect(visits).toContain('inside');
    expect(visits.filter((visit) => visit !== 'inside')).toStrictEqual([]);
  });

  it('anything, and this test would tell', () => {
    ran(module(`() => { give(watched({})); return ${ROWS}; }`));
    expect(Reflect.get(given[0] as object, 'x')).toBeUndefined();
    expect(visits).toStrictEqual([expect.stringContaining('module-boundary.test')]);
  });
});
