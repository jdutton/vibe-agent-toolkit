/** One reduce over one root's rows: what it is given, what becomes of what it returns, and whose doing a failure is. */

import { describe, expect, it } from 'vitest';

import type { RunModuleJob } from '../src/modules/jobs.js';
import { runReduce, type ReduceOutcome } from '../src/modules/run-reduce.js';
import { ParseLimitError, ParseWorkerDiedError, REDUCE_CAPS, type ReduceCaps } from '../src/parse-limits.js';

import { ENTRY, jobsHere, withLateFailures } from './helpers/map-modules.js';
import { failure, type Given, loadedReduce, packedFor, reducing, SEEN } from './helpers/reduce-modules.js';

const NEEDS = [{ path: 'b.ts', line: 2, open: 1 }, { path: 'a.ts', line: null, open: 0 }];
interface Run { rows?: Given; runJob?: RunModuleJob; caps?: Partial<ReduceCaps>; keepPrinted?: boolean; head?: string }

async function reduced(body: string, { rows = { needs: NEEDS }, runJob = jobsHere(), caps = {}, keepPrinted = false, head = '' }: Run = {}): Promise<ReduceOutcome> {
  const reduce = await loadedReduce(reducing(body, SEEN, head));
  return runReduce(runJob, reduce, packedFor(reduce, rows), { ...REDUCE_CAPS, ...caps }, { keepPrinted });
}
/** What a reduce says when its one row says `value`. */
async function said(value: string, run?: Run): Promise<unknown> {
  const outcome = await reduced(`return { seen: [{ said: String(${value}) }] };`, run);
  return outcome.state === 'rows' ? outcome.rows['seen']?.[0]?.['said'] : outcome.message;
}

describe('what a reduce is given', () => {
  it('is its rows with their declared columns, sorted, its parameters and `bounded`', async () => {
    expect(await said('JSON.stringify(rows)')).toBe('{"needs":[{"path":"a.ts","line":null,"open":false},{"path":"b.ts","line":2,"open":true}]}');
    expect(await said("[JSON.stringify(parameters), bounded('abc', 2).text, rows.needs[0].root]")).toBe('{},ab,');
    expect(await said('Object.keys(arguments[0])')).toBe('rows,parameters,bounded');
  });

  it('has the parameters its config gives', async () => {
    const asked = SEEN.replace('tables:', "parameters: { most: { type: 'integer' } }, tables:");
    const reduce = await loadedReduce(reducing('return { seen: [{ said: String(parameters.most) }] };', asked), undefined, { most: 7 });
    expect(await runReduce(jobsHere(), reduce, packedFor(reduce, {}), REDUCE_CAPS, { keepPrinted: false })).toMatchObject({ rows: { seen: [{ said: '7' }] } });
  });

  it('has a column by any name its SQL gives', async () => {
    const reduce = await loadedReduce(reducing("return { seen: [{ said: rows.odd.map((row) => [row.constructor, row.toString, row['s.value'], Object.keys(row).length]).join() }] };",
      "{ input: { rows: { odd: { constructor: { type: 'text' }, toString: { type: 'text' }, 's.value': { type: 'integer' } } } }, tables: { seen: { said: { type: 'text', max: 99 } } } }"));
    const odd = [{ constructor: 'p', toString: 't', 's.value': 1 }];
    expect(await runReduce(jobsHere(), reduce, packedFor(reduce, { odd }), REDUCE_CAPS, { keepPrinted: false })).toMatchObject({ rows: { seen: [{ said: 'p,t,1,3' }] } });
  });

  it.each(['arguments[0].x = 1', 'rows.needs.push(1)', 'rows.needs.sort()', "rows.needs[0].path = 'x'", 'rows.more = 1', 'delete rows.needs[0].line', 'Object.getPrototypeOf(rows.needs).x = 1', 'Object.getPrototypeOf(rows.needs[0]).x = 1'])('cannot be written to: %s', async (write) => {
    expect(await reduced(`${write}; return { seen: [] };`)).toMatchObject({ state: 'failed', message: `REDUCE_FAILED: ${ENTRY}:3: It threw an error`, thrown: expect.stringMatching(/^TypeError/) as unknown });
  });

  it('is in fresh modules each time', async () => {
    const reduce = await loadedReduce(reducing('n += rows.needs.length; return { seen: [{ said: String(n) }] };', SEEN, 'let n = 0;'));
    const rows = packedFor(reduce, { needs: NEEDS });
    const run = (): Promise<ReduceOutcome> => runReduce(jobsHere(), reduce, rows, REDUCE_CAPS, { keepPrinted: false });
    expect([await run(), await run()]).toMatchObject([{ rows: { seen: [{ said: '2' }] } }, { rows: { seen: [{ said: '2' }] } }]);
  });

  it('is an empty list where there are no rows', async () => {
    expect(await said('JSON.stringify(rows)', { rows: {} })).toBe('{"needs":[]}');
  });
});

describe('what a reduce returns', () => {
  it('is kept, with its size, and with as much text as it likes', async () => {
    const text = 'x'.repeat(1024);
    const seen = [{ said: text }];
    expect(await reduced(`return { seen: [{ said: '${text}' }] };`)).toStrictEqual({ state: 'rows', rows: { seen }, bytes: JSON.stringify({ seen }).length, printed: [] });
  });

  it.each<readonly [string, string, string]>([
    ['no tables', 'return null;', 'It returned no object of tables'],
    ['no list for a table', 'return {};', 'It returned no list for its table `seen`'],
    ['a table it does not declare', 'return { seen: [], SECRET: [] };', 'It returned a table it does not declare'],
    ['a column too many', "return { seen: [{ said: '', SECRET: 1 }] };", 'The returned `seen[0]` has a column its table does not declare'],
    ['a value of another type', 'return { seen: [{ said: 1 }] };', 'The returned `seen[0].said` must be text'],
    ['text too long', "return { seen: [{ said: 'SECRET'.repeat(200) }] };", 'The returned `seen[0].said` has more than 1024 UTF-16 units'],
    ['a NUL', String.raw`return { seen: [{ said: 'SECRET\0' }] };`, 'The returned `seen[0].said` holds a NUL, which SQLite would cut the text at'],
    ['a promise', 'return { then() {} };', 'It returned a promise: a reduce is synchronous'],
  ])('with %s fails it', async (_what, body, problem) => {
    expect(await reduced(body)).toStrictEqual(failure(problem));
  });

  it('is held to its own caps of rows and bytes', async () => {
    const two = "return { seen: [{ said: 'a' }, { said: 'b' }] };";
    expect(await reduced(two, { caps: { outputRows: 2, outputBytes: 36 } })).toMatchObject({ state: 'rows', bytes: 36 });
    expect(await reduced(two, { caps: { outputRows: 1 } })).toStrictEqual(failure('The reduce returned 2 rows, and may return at most 1'));
    expect(await reduced(two, { caps: { outputBytes: 35 } })).toStrictEqual(failure('The reduce returned 36 bytes of rows, and may return at most 35'));
  });

  it('is copied no further than its caps, however much there is', async () => {
    const many = "const row = { get said() { console.log('read'); return 'x'.repeat(100); } }; return { seen: Array(50).fill(row) };";
    // A row is 11 bytes and its text, at the least 108 of them: the tenth is past 1000.
    expect(await reduced(many, { caps: { outputBytes: 1000 }, keepPrinted: true })).toStrictEqual(failure('The reduce returned more than 1000 bytes of rows', { printed: Array(10).fill('read') }));
    expect(await reduced(many, { caps: { outputRows: 49 }, keepPrinted: true })).toStrictEqual(failure('The reduce returned 50 rows, and may return at most 49'));
  });
});

describe('a reduce that fails', () => {
  it('by a throw names its line, and what it said apart', async () => {
    expect(await reduced(String.raw`throw new Error('\u001b[2J SECRET');`)).toStrictEqual(failure(`${ENTRY}:3: It threw an error`, { at: { path: ENTRY, line: 3 }, thrown: String.raw`Error: \u001b[2J SECRET` }));
  });

  it('by a promise it left has no rows', async () => {
    const outcome = await withLateFailures((next) => reduced("(async () => { await null; throw new Error('late'); })(); return { seen: [] };", { runJob: jobsHere(undefined, next) }));
    expect(outcome).toMatchObject({ state: 'failed', code: 'INPUT_UNREADABLE', thrown: 'Error: late' });
  });

  it('by a full stack, caught or not, is refused', async () => {
    const words = 'The reduce ran out of its 4 MiB of stack: it called itself too deep, or passed too many arguments at once';
    expect(await reduced('const f = () => f() + 1; try { f(); } catch {} return { seen: [] };')).toStrictEqual(failure(words));
  });

  it.each<readonly [string, Error, string, string]>([
    ['time', new ParseLimitError('timeMs', 30_000), 'RUN_INCOMPLETE', 'The reduce ran longer than 30 s'],
    ['no thread', new ParseLimitError('loadMs', 30_000), 'RUN_INCOMPLETE', 'The reduce had no thread ready to run it within 30 s'],
    ['a dead thread', new ParseWorkerDiedError({ cause: new Error('/Users/host/secret') }), 'RUN_INCOMPLETE', 'The thread that ran it died'],
    ['memory', new ParseLimitError('heapMb', 1024), 'INPUT_UNREADABLE', 'The reduce used more than 1024 MiB of memory'],
  ])('by %s has the code a run reports for it', async (_what, error, code, message) => {
    expect(await reduced('return { seen: [] };', { runJob: () => Promise.reject(error) })).toStrictEqual(failure(message, { code }));
  });

  it('by a fault of VAT stays an error', async () => {
    await expect(reduced('return { seen: [] };', { runJob: () => Promise.reject(new Error('broken install')) })).rejects.toThrow('broken install');
  });

  it('gives what it printed when asked, whether it failed or not', async () => {
    expect(await reduced("console.log('a', 1); throw 1;", { keepPrinted: true })).toMatchObject({ state: 'failed', printed: ['a 1'] });
    expect(await reduced("console.log('a'); return { seen: [] };", { keepPrinted: true })).toMatchObject({ state: 'rows', printed: ['a'] });
    expect(await reduced("console.log('a'); return { seen: [] };")).toMatchObject({ printed: [] });
  });
});

/** A walk SQL does badly: which services need themselves through others. */
it('finds every loop among services', async () => {
  const text = "{ type: 'text' }";
  const loops = await loadedReduce(reducing(`
    const needsOf = Map.groupBy(rows.needs, ({ service }) => service);
    const loops = rows.needs.flatMap(({ path, service, target, line }) => {
      const cameFrom = new Map([[target, service]]);
      for (const name of cameFrom.keys()) {
        for (const next of needsOf.get(name) ?? []) if (!cameFrom.has(next.target)) cameFrom.set(next.target, name);
      }
      let at = cameFrom.get(service);
      if (at === undefined) return [];
      let loop = service;
      for (; at !== undefined && at !== service; at = cameFrom.get(at)) loop = at + ' > ' + loop;
      return [{ path, line, loop: bounded(service + ' > ' + loop, 512).text }];
    });
    return { loops };`, `{ input: { rows: { needs: { path: ${text}, service: ${text}, target: ${text}, line: { type: 'integer' } } } }, tables: { loops: { path: { type: 'text', max: 1024 }, line: { type: 'integer' }, loop: { type: 'text', max: 512 } } } }`));
  const need = (service: string, target: string, line = 3): object => ({ path: `${service}.yaml`, service, target, line });
  const needs = [need('web', 'api'), need('api', 'db'), need('db', 'web'), need('db', 'log', 4), need('log', 'log')] as Given[string];
  for (const order of [needs, needs.toReversed()]) {
    expect(await runReduce(jobsHere(), loops, packedFor(loops, { needs: order }), REDUCE_CAPS, { keepPrinted: false })).toMatchObject({ rows: { loops: [
      { path: 'api.yaml', line: 3, loop: 'api > db > web > api' }, { path: 'db.yaml', line: 3, loop: 'db > web > api > db' },
      { path: 'log.yaml', line: 3, loop: 'log > log' }, { path: 'web.yaml', line: 3, loop: 'web > api > db > web' },
    ] } });
  }
});
