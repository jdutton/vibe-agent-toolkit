/** One reduce over the rows a run's statements give: its tables' rows, or why whatever reaches it is refused. */

import { VatError } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import type { RunModuleJob } from '../src/modules/jobs.js';
import { ParseWorkerDiedError } from '../src/parse-limits.js';
import { type ReachedReduce, type ReducedRun, runReachedReduce } from '../src/projection/reduce-in-a-run.js';
import { PROJECTION_ROWS_UNREADABLE_CODE, PROJECTION_STATEMENT_REFUSED_CODE } from '../src/projection/sql-checks.js';

import { jobsHere } from './helpers/map-modules.js';
import { loadedReduce, reducing } from './helpers/reduce-modules.js';

const DECLARED = "{ input: { rows: { needs: { path: { type: 'text' } }, sizes: { n: { type: 'integer' } } } }, tables: { seen: { said: { type: 'text', max: 99 }, long: { type: 'boolean' } }, sums: { n: { type: 'integer' } } } }";
const COUNTS = "console.log('PRINTED'); return { seen: rows.needs.map(({ path }) => ({ said: path + rows.needs.length, long: path.length > 1 })), sums: [{ n: rows.sizes.reduce((sum, { n }) => sum + n, 0) }] };";

const reached = async (body: string): Promise<ReachedReduce> => ({ name: 'all_seen', reduce: await loadedReduce(reducing(body, DECLARED)), statements: { needs: 'NEEDS', sizes: 'SIZES' } });
type Row = Readonly<Record<string, unknown>>;
interface Asked {
  readonly roots?: readonly string[];
  readonly isWithheld?: boolean;
  /** The columns of each list. */
  readonly columns?: Readonly<Record<string, readonly string[]>>;
  /** The rows of the second list. */
  readonly sizes?: Iterable<Row>;
  readonly runJob?: RunModuleJob;
}
/** The reduce `body` over the rows that `rowsOf` gives of its first list. */
async function run(body: string, rowsOf: () => Iterable<Row>, { roots = ['r1', 'r2'], isWithheld = false, columns = {}, sizes = [], runJob = jobsHere() }: Asked = {}): Promise<ReducedRun> {
  const given: Readonly<Record<string, readonly string[]>> = { NEEDS: ['root', 'path'], SIZES: ['root', 'n'], ...columns };
  return runReachedReduce(await reached(body), { roots, columnsOf: (sql) => given[sql] ?? [], rowsOf: (sql) => (sql === 'NEEDS' ? rowsOf() : sizes), runJob, isWithheld, keepPrinted: true });
}
const failing = (code: string) => (): Iterable<Row> => { throw new VatError(code, 'SQLITE SAID'); };

describe('a reduce in a run', () => {
  it('is run for each root over that root\'s rows alone, and its tables hold what all gave, by root and place', async () => {
    const answer = await run(COUNTS, () => [{ root: 'r2', path: 'a' }, { root: 'r1', path: 'a' }, { root: 'r1', path: 'bb' }], { sizes: [{ root: 'r1', n: 4 }, { root: 'r2', n: 5 }] });
    if (!answer.ok) throw new Error(answer.message);
    expect(answer.tables.map(({ spec: { name, primaryKey, columns }, rows }) => ({ name, primaryKey, columns, rows }))).toEqual([
      { name: 'all_seen__seen', primaryKey: ['root', 'seq'], columns: ['root', 'seq', 'said', 'long'], rows: [{ root: 'r1', seq: 0, said: 'a2', long: false }, { root: 'r1', seq: 1, said: 'bb2', long: true }, { root: 'r2', seq: 0, said: 'a1', long: false }] },
      { name: 'all_seen__sums', primaryKey: ['root', 'seq'], columns: ['root', 'seq', 'n'], rows: [{ root: 'r1', seq: 0, n: 4 }, { root: 'r2', seq: 0, n: 5 }] },
    ]);
    expect([answer.tally, answer.printed]).toEqual([{ rowsIn: 5, rowsOut: 5 }, ['PRINTED', 'PRINTED']]);
  });

  it.each([
    ['refuses its config over a statement that is wrong as written', failing(PROJECTION_STATEMENT_REFUSED_CODE), 'CONFIG_INVALID', 'The reduce `all_seen` cannot be used. resources.reduces.all_seen.rows.needs: SQLITE SAID'],
    ['has unreadable input over one that fails on a value', failing(PROJECTION_ROWS_UNREADABLE_CODE), 'INPUT_UNREADABLE', 'REDUCE_FAILED: The reduce `all_seen` gave no rows. resources.reduces.all_seen.rows.needs: SQLITE SAID'],
    ['has unreadable input over a row of a root the run has not', () => [{ root: 'other', path: 'a' }], 'INPUT_UNREADABLE', 'REDUCE_FAILED: The reduce `all_seen` gave no rows. resources.reduces.all_seen.rows.needs: `needs[0].root` is no root of this run'],
    ['has unreadable input over a row with no root', () => [{ root: null, path: 'a' }], 'INPUT_UNREADABLE', 'REDUCE_FAILED: The reduce `all_seen` gave no rows. resources.reduces.all_seen.rows.needs: `needs[0].root` must be the root of a file, and is null'],
    ['has unreadable input over a null its list may not hold', () => [{ root: 'r1', path: null }], 'INPUT_UNREADABLE', 'REDUCE_FAILED: The reduce `all_seen` gave no rows. resources.reduces.all_seen.rows.needs: `needs[0].path` must be text, and is null'],
  ])('%s', async (_what, rowsOf, refusal, message) => {
    expect(await run(COUNTS, rowsOf)).toMatchObject({ ok: false, refusal, message });
  });

  it.each([
    ['a column its list declares is missing', ['root'], ['r1'], 'has no column `path`, which its list declares'],
    ['it has one more', ['root', 'path', 'more'], ['r1'], 'has the column `more`, which its list does not declare'],
    ['it names no root, and the run has several', ['path'], ['r1', 'r2'], 'has no column `root`, and this run has 2 roots'],
  ])('refuses its config when %s, though it gives no row', async (_what, columns, roots, words) => {
    const message = `The reduce \`all_seen\` cannot be used. resources.reduces.all_seen.rows.needs: This statement ${words}`;
    expect(await run(COUNTS, () => [], { columns: { NEEDS: columns }, roots })).toEqual({ ok: false, refusal: 'CONFIG_INVALID', message, printed: [] });
  });

  it('may leave the root out in a run of one', async () => {
    expect(await run(COUNTS, () => [{ path: 'a' }], { columns: { NEEDS: ['path'], SIZES: ['n'] }, roots: ['r1'] })).toMatchObject({ ok: true, tally: { rowsIn: 1, rowsOut: 2 } });
  });

  it('refuses its config over the columns of a later list before it reads a row of the first', async () => {
    const message = 'The reduce `all_seen` cannot be used. resources.reduces.all_seen.rows.sizes: This statement has no column `n`, which its list declares';
    expect(await run(COUNTS, failing(PROJECTION_ROWS_UNREADABLE_CODE), { columns: { SIZES: ['root', 'm'] } })).toMatchObject({ ok: false, refusal: 'CONFIG_INVALID', message });
  });

  it('says a wrong row is one its module returned', async () => {
    const message = 'REDUCE_FAILED: The reduce `all_seen` gave no rows. The returned `seen[0].long` must be true or false, and is null';
    expect(await run('return { seen: [{ said: "a", long: null }], sums: [] };', () => [])).toMatchObject({ ok: false, refusal: 'INPUT_UNREADABLE', message });
  });

  it('did not finish when its thread was lost, so that another run may', async () => {
    expect(await run(COUNTS, () => [], { runJob: () => Promise.reject(new ParseWorkerDiedError({ exitCode: 1 })) })).toMatchObject({ ok: false, refusal: 'RUN_INCOMPLETE' });
  });

  it('lets an error that is not the statement\'s through', async () => {
    await expect(run(COUNTS, failing('ERR_OTHER'))).rejects.toThrow('SQLITE SAID');
  });

  it('says what the module\'s own error said and where, and not over rows of a credential file, nor what it printed', async () => {
    const body = "console.log('PRINTED'); throw new Error('no ' + rows.needs[0].path);";
    const rows = (): Iterable<Row> => [{ root: 'r1', path: 'made-up-token-41' }];
    const shown = await run(body, rows);
    expect(shown).toMatchObject({ ok: false, refusal: 'INPUT_UNREADABLE', printed: ['PRINTED'] });
    expect((shown as { message: string }).message).toMatch(/^REDUCE_FAILED: The reduce `all_seen` gave no rows\. .*:3: .*made-up-token-41$/u);
    const withheld = await run(body, rows, { isWithheld: true });
    expect((withheld as { message: string }).message).toMatch(/: \(withheld: a map below it read a file on the list of credential files\)$/u);
    expect(JSON.stringify(withheld)).not.toMatch(/made-up-token-41|PRINTED/u);
  });
});
