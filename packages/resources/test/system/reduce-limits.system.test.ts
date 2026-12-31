/** What a reduce does to its thread's heap and stack, on the built pool in a child process (`parse-pool-child.ts` says why). */

import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../../src/parse-limits.js';
import { ENTRY } from '../helpers/map-modules.js';
import { reducing, SEEN } from '../helpers/reduce-modules.js';

import { NO_FLAGS, poolInChild } from './parse-pool-child.js';

const BUILT = [
  safePath.resolve(import.meta.dirname, '../../dist/modules/load-map.js'),
  safePath.resolve(import.meta.dirname, '../../dist/modules/reduce-rows.js'),
  safePath.resolve(import.meta.dirname, '../../dist/modules/run-reduce.js'),
  safePath.resolve(import.meta.dirname, '../../dist/parse-limits.js'),
];

it('a reduce that exhausts its heap or its stack is refused, and the next has its rows', () => {
  const sources = {
    hoards: reducing('const all = []; for (;;) all.push([rows, all.length]);', SEEN),
    deep: reducing('const f = () => f() + 1; try { f(); } catch {} return { seen: [] };', SEEN),
    counts: reducing('return { seen: [{ said: String(rows.needs.length) }] };', SEEN),
  };
  expect(poolInChild(NO_FLAGS, [
    ...BUILT.map((path) => `Object.assign(globalThis, await import(${JSON.stringify(pathToFileURL(path).href)}));`),
    `const pool = openPool(${JSON.stringify({ ...DEFAULT_PARSE_LIMITS, heapMb: 128, timeMs: 5000 })});`,
    'const said = [];',
    'for (const text of [docs.hoards, docs.deep, docs.counts]) {',
    '  const { reduce } = await loadReduce({ files: { read: () => ({ ok: true, text, byteLength: 1 }) }, runJob: pool.runModuleJob }, { module: docs.entry, parameters: {} });',
    "  const { byRoot } = packRows(reduce.rows, ['r'], () => [{ path: 'a', line: 1, open: 1 }], REDUCE_CAPS);",
    "  const outcome = await runReduce(pool.runModuleJob, reduce, byRoot.get('r'), REDUCE_CAPS, { keepPrinted: false });",
    "  said.push(outcome.state === 'rows' ? outcome.rows.seen[0].said : `${outcome.code}: ${outcome.message}`);",
    '}',
    'return said;',
  ], { entry: ENTRY, ...sources })).toStrictEqual([
    'INPUT_UNREADABLE: REDUCE_FAILED: The reduce used more than 128 MiB of memory',
    'INPUT_UNREADABLE: REDUCE_FAILED: The reduce ran out of its 4 MiB of stack: it called itself too deep, or passed too many arguments at once',
    '1',
  ]);
});
