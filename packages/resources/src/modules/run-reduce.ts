/** Runs one reduce over the rows of one root, and says what became of it. */

import { visibleText } from '@vibe-agent-toolkit/utils';

import { isParseLimitError, isParseWorkerDiedError, type ParseLimitName, type ReduceCaps } from '../parse-limits.js';

import type { ReduceAnswer, RunModuleJob } from './jobs.js';
import { type PastLimit, pastLimitWords } from './limit-words.js';
import type { LoadedReduce } from './load-map.js';
import { type ModulePlace, spelledPlace } from './program.js';
import type { MapRows } from './rows.js';
import type { PackedRows } from './sorted-rows.js';

/** Why a reduce has no rows. */
export interface ReduceFailure {
  readonly state: 'failed';
  /** `RUN_INCOMPLETE`: this run's time or thread, so another may do better. */
  readonly code: 'RUN_INCOMPLETE' | 'INPUT_UNREADABLE';
  /** VAT's own words, which quote no value. */
  readonly problem: string;
  /** The same after {@link REDUCE_FAILED}. */
  readonly message: string;
  /** The module's line that threw, or null. */
  readonly at: ModulePlace | null;
  /** What the module's own error said, which may quote a row; null if it threw none. */
  readonly thrown: string | null;
}
interface ReduceRows {
  readonly state: 'rows';
  readonly rows: MapRows;
  /** Their size as JSON. */
  readonly bytes: number;
}
export type ReduceOutcome = {
  /** What the reduce printed, for a caller that asked for it; else empty. */
  readonly printed: readonly string[];
} & (ReduceRows | ReduceFailure);

/** What the message of every failed reduce starts with. */
export const REDUCE_FAILED = 'REDUCE_FAILED: ';

/** The words may be the module's, so they are made safe to print here, before any caller has them. */
export const reduceFailed = (code: ReduceFailure['code'], problem: string, at: ModulePlace | null = null, thrown: string | null = null): ReduceFailure => ({
  state: 'failed', code, problem: visibleText(problem), message: `${REDUCE_FAILED}${visibleText(problem)}`, at, thrown: thrown === null ? null : visibleText(thrown),
});

/** The limits that a busy machine may pass. */
const OF_THIS_RUN: ReadonlySet<ParseLimitName> = new Set(['timeMs', 'loadMs']);

const pastLimit = (past: PastLimit): ReduceFailure => reduceFailed(OF_THIS_RUN.has(past.limit) ? 'RUN_INCOMPLETE' : 'INPUT_UNREADABLE', `The reduce ${pastLimitWords(past)}`);

function outcomeOf(answer: ReduceAnswer): ReduceRows | ReduceFailure {
  switch (answer.outcome) {
    case 'rows': return { state: 'rows', rows: answer.rows, bytes: answer.bytes };
    case 'misfit': return reduceFailed('INPUT_UNREADABLE', answer.problem);
    case 'stopped': return reduceFailed('INPUT_UNREADABLE', answer.at === null ? answer.problem : `${spelledPlace(answer.at)}: ${answer.problem}`, answer.at, answer.words);
    case 'over-limit': return pastLimit(answer);
  }
}

/** The failure of a job that gave no answer. A thread's own error may name a host path, so it is not repeated. */
function stoppedOutcome(error: unknown): ReduceFailure {
  if (isParseLimitError(error)) return pastLimit(error);
  if (isParseWorkerDiedError(error)) return reduceFailed('RUN_INCOMPLETE', 'The thread that ran it died');
  throw error;
}

/**
 * @param rows - Those of one root, which the reduce is not told
 * @throws Only what is a fault of VAT's or its install's
 */
export async function runReduce(runJob: RunModuleJob, { program }: LoadedReduce, rows: PackedRows, { outputRows, outputBytes }: ReduceCaps, { keepPrinted }: { readonly keepPrinted: boolean }): Promise<ReduceOutcome> {
  try {
    const answer = await runJob({ task: 'reduce', program, rows, caps: { outputRows, outputBytes }, keepPrinted }, 0);
    return { ...outcomeOf(answer), printed: answer.printed };
  } catch (error) {
    return { ...stoppedOutcome(error), printed: [] };
  }
}
