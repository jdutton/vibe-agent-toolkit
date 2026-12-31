/** Small reduces for the tests, run on the test's own thread or on a pool's. */

import type { RunModuleJob } from '../../src/modules/jobs.js';
import { loadReduce, type LoadedReduce } from '../../src/modules/load-map.js';
import { AUTHORING_SPECIFIER } from '../../src/modules/program.js';
import { packRows } from '../../src/modules/reduce-rows.js';
import type { PackedRows } from '../../src/modules/sorted-rows.js';
import { REDUCE_CAPS, type ReduceCaps } from '../../src/parse-limits.js';

import { ENTRY, filesOf, jobsHere } from './map-modules.js';

/**
 * A reduce whose function has `body`, over `rows`, `parameters` and `bounded`.
 *
 * @param declared - What it declares beside that function, as source text
 * @param head - The module's top level
 */
export function reducing(body: string, declared: string, head = ''): string {
  return `import { defineReduce } from '${AUTHORING_SPECIFIER}'; ${head}
export default defineReduce({ reduce({ rows, parameters, bounded }) {
${body} }, ...${declared} });`;
}

/** What a reduce for {@link reducing} declares: the list `needs`, and the table `seen` of what it says. */
export const SEEN = "{ input: { rows: { needs: { path: { type: 'text' }, line: { type: 'integer', nullable: true }, open: { type: 'boolean' } } } }, tables: { seen: { said: { type: 'text', max: 1024 } } } }";

/** The rows a run hands over for each list, as SQL gives them. */
export type Given = Readonly<Record<string, readonly Readonly<Record<string, unknown>>[]>>;

/** Loads `source`, which `runJob` compiles and describes. */
export async function loadedReduce(source: string, runJob: RunModuleJob = jobsHere(), parameters: Readonly<Record<string, unknown>> = {}): Promise<LoadedReduce> {
  const load = await loadReduce({ files: filesOf({ [ENTRY]: source }), runJob }, { module: ENTRY, parameters });
  if (!load.ok) throw new Error(load.refusal.message);
  return load.reduce;
}

/** The rows of `given` as `reduce` takes them, by root. */
export function packed(reduce: Pick<LoadedReduce, 'rows'>, given: Given, roots: readonly string[] = ['r'], caps: Partial<ReduceCaps> = {}): ReturnType<typeof packRows> {
  return packRows(reduce.rows, roots, (list) => given[list] ?? [], { ...REDUCE_CAPS, ...caps });
}

/** @throws When a row is refused */
export function packedFor(reduce: Pick<LoadedReduce, 'rows'>, given: Given): PackedRows {
  const answer = packed(reduce, given);
  const rows = answer.ok ? answer.byRoot.get('r') : undefined;
  if (rows === undefined) throw new Error(answer.ok ? 'It has no such root' : answer.failure.message);
  return rows;
}

/** A reduce that has no rows, given its problem. */
export const noRows = (message: string): object => ({ state: 'failed', code: 'INPUT_UNREADABLE', problem: message, message: `REDUCE_FAILED: ${message}`, at: null, thrown: null });
/** One that ran. */
export const failure = (message: string, rest: object = {}): object => ({ ...noRows(message), printed: [], ...rest });
