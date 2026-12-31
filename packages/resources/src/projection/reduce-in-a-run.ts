/** One reduce of a run: the rows its statements give, a call of it for each root, and the rows of its tables. */

import { appendAll, countWork, everyInOrder, isVatError } from '@vibe-agent-toolkit/utils';

import type { RunModuleJob } from '../modules/jobs.js';
import type { LoadedReduce } from '../modules/load-map.js';
import { packRows } from '../modules/reduce-rows.js';
import { REDUCE_FAILED, type ReduceFailure, runReduce } from '../modules/run-reduce.js';
import { REDUCE_CAPS } from '../parse-limits.js';

import { reduceTableSpec, type SqlTable } from './map-relations.js';
import { PROJECTION_ROWS_UNREADABLE_CODE, PROJECTION_STATEMENT_REFUSED_CODE } from './sql-checks.js';

/** A reduce a statement of the run reaches, and that can be used. */
export interface ReachedReduce {
  /** Its name in config. */
  readonly name: string;
  readonly reduce: LoadedReduce;
  /** The statement for each list of rows it asks for. */
  readonly statements: Readonly<Record<string, string>>;
}

interface ReduceInRun {
  /** The id of every root of the run. */
  readonly roots: readonly string[];
  /** The names of the columns a statement gives, had without running it: it throws over one that is wrong as written. */
  readonly columnsOf: (sql: string) => readonly string[];
  /** The rows of one statement, read as they are asked for. */
  readonly rowsOf: (sql: string) => Iterable<Readonly<Record<string, unknown>>>;
  readonly runJob: RunModuleJob;
  /** Whether what the module says is withheld: a map below it read a credential file, and a row may hold part of one. */
  readonly isWithheld: boolean;
  readonly keepPrinted: boolean;
}

interface ReduceTally {
  readonly rowsIn: number;
  readonly rowsOut: number;
}
export type ReducedRun =
  | { readonly ok: true; readonly tables: readonly SqlTable[]; readonly tally: ReduceTally; readonly printed: readonly string[] }
  | { readonly ok: false; readonly refusal: 'CONFIG_INVALID' | ReduceFailure['code']; readonly message: string; readonly printed: readonly string[] };

type Refused = Extract<ReducedRun, { readonly ok: false }>;
type Packed = Extract<ReturnType<typeof packRows>, { readonly ok: true }>;

const WITHHELD = '(withheld: a map below it read a file on the list of credential files)';

const failed = (name: string, refusal: ReduceFailure['code'], problem: string, printed: readonly string[] = []): Refused => ({
  ok: false, refusal, message: `${REDUCE_FAILED}The reduce \`${name}\` gave no rows. ${problem}`, printed,
});

/** What is wrong with the columns a statement gives, whether it gives a row or not. */
function columnsProblem(given: readonly string[], declared: readonly string[], roots: number): string | undefined {
  const missing = declared.find((column) => !given.includes(column));
  if (missing !== undefined) return `has no column \`${missing}\`, which its list declares`;
  const more = given.find((column) => column !== 'root' && !declared.includes(column));
  if (more !== undefined) return `has the column \`${more}\`, which its list does not declare`;
  return roots === 1 || given.includes('root') ? undefined : `has no column \`root\`, and this run has ${String(roots)} roots`;
}

/** The rows its statements give, by root, or why they give none: one is wrong as it is written, or failed on a value. */
function readRows({ name, reduce, statements }: ReachedReduce, { roots, columnsOf, rowsOf }: ReduceInRun): Packed | Refused {
  let reading = '';
  const place = (): string => `resources.reduces.${name}.rows.${reading}`;
  const misconfigured = (problem: string): Refused => ({ ok: false, refusal: 'CONFIG_INVALID', message: `The reduce \`${name}\` cannot be used. ${place()}: ${problem}`, printed: [] });
  const statementOf = (list: string): string => {
    reading = list;
    return statements[list] ?? '';
  };
  try {
    for (const [list, columns] of Object.entries(reduce.rows)) {
      const problem = columnsProblem(columnsOf(statementOf(list)), Object.keys(columns), roots.length);
      if (problem !== undefined) return misconfigured(`This statement ${problem}`);
    }
    const packed = packRows(reduce.rows, roots, (list) => rowsOf(statementOf(list)), REDUCE_CAPS);
    return packed.ok ? packed : failed(name, packed.failure.code, `${place()}: ${packed.failure.problem}`);
  } catch (error) {
    if (isVatError(error, PROJECTION_STATEMENT_REFUSED_CODE)) return misconfigured(error.message);
    if (isVatError(error, PROJECTION_ROWS_UNREADABLE_CODE)) return failed(name, 'INPUT_UNREADABLE', `${place()}: ${error.message}`);
    throw error;
  }
}

/** What the module itself said of a failure, where that may be shown. */
function ownWords(thrown: string | null, isWithheld: boolean): string {
  if (thrown === null) return '';
  return `: ${isWithheld ? WITHHELD : thrown}`;
}

/** @throws An error of a statement's that is no fault of the statement or of a value */
export async function runReachedReduce(reached: ReachedReduce, run: ReduceInRun): Promise<ReducedRun> {
  countWork('reduce.run', 1);
  const { name, reduce } = reached;
  const read = readRows(reached, run);
  if (!('byRoot' in read)) return read;
  const tables = Object.entries(reduce.tables).map(([table, columns]) => ({ table, spec: reduceTableSpec(name, table, columns), rows: [] as SqlTable['rows'][number][] }));
  const rowsIn = [...read.byRoot.values()].flatMap(({ lists }) => lists).reduce((sum, { length }) => sum + length, 0);
  const printed: string[] = [];
  let refused: Refused | undefined;
  await everyInOrder(run.roots, async (root) => {
    const rows = read.byRoot.get(root);
    if (rows === undefined) throw new Error(`No rows were packed for the root ${root}`);
    // Else the rows of every root are held beside all that the reduce gave.
    read.byRoot.delete(root);
    const outcome = await runReduce(run.runJob, reduce, rows, REDUCE_CAPS, { keepPrinted: run.keepPrinted && !run.isWithheld });
    appendAll(printed, outcome.printed);
    if (outcome.state === 'failed') {
      refused = failed(name, outcome.code, `${outcome.problem}${ownWords(outcome.thrown, run.isWithheld)}`, printed);
      return false;
    }
    for (const { table, rows: all } of tables) {
      for (const [seq, row] of (outcome.rows[table] ?? []).entries()) all.push({ root, seq, ...row });
    }
    return true;
  });
  if (refused !== undefined) return refused;
  const tally = { rowsIn, rowsOut: tables.reduce((sum, { rows }) => sum + rows.length, 0) };
  return { ok: true, tables: tables.map(({ spec, rows }) => ({ spec, rows })), tally, printed };
}
