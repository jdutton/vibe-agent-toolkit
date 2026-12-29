/** Maps one file by the maps that read it as `raw`. */

import { visibleText } from '@vibe-agent-toolkit/utils';

import { isParseLimitError, isParseWorkerDiedError, OUTPUT_LIMIT_NAMES, type ParseLimitName, type PerRunParseRefusal } from '../parse-limits.js';

import type { MapAnswer, RunModuleJob } from './jobs.js';
import { type PastLimit, pastLimitWords } from './limit-words.js';
import type { LoadedMap } from './load-map.js';
import { type ModulePlace, spelledPlace } from './program.js';
import type { MapRows } from './rows.js';

/** What one map made of one file. A file is mapped whole or not at all. */
export type MapOutcome = {
  /** What the map printed, for a caller that asked for it; else empty. */
  readonly printed: readonly string[];
} & (MapFacts | MapFailure);

interface MapFacts {
  readonly state: 'facts';
  readonly rows: MapRows;
  /** Their size as JSON. */
  readonly bytes: number;
}

interface MapFailure {
  /** `defective`: the file's text decides it, so it fails on every run. `refused`: this run's time, heap, stack or thread. */
  readonly state: 'defective' | 'refused';
  readonly code: 'MAP_FAILED' | 'PARSE_LIMIT_EXCEEDED' | 'PARSE_WORKER_DIED';
  /** VAT's own words, which quote no value. */
  readonly message: string;
  /** The module's line that threw, or null. */
  readonly at: ModulePlace | null;
  /** What the module's own error said, which may quote the file; null if it threw none. */
  readonly thrown: string | null;
}

interface FileToMap {
  /** Decoded, its byte-order mark removed. */
  readonly text: string;
  /** The bytes read. */
  readonly byteLength: number;
}

/** The words may be the module's, so they are made safe to print here, before any caller has them. */
const mapFailed = (message: string, at: ModulePlace | null = null, thrown: string | null = null): MapFailure => ({
  state: 'defective', code: 'MAP_FAILED', message: visibleText(message), at, thrown: thrown === null ? null : visibleText(thrown),
});

/** The limits that a file's text decides: past one, it fails on every run. */
const DECIDED_BY_TEXT: ReadonlySet<ParseLimitName> = new Set(['inputBytes', ...OUTPUT_LIMIT_NAMES]);

const pastLimit = (past: PastLimit): MapFailure => ({
  state: DECIDED_BY_TEXT.has(past.limit) ? 'defective' : 'refused', code: 'PARSE_LIMIT_EXCEEDED', at: null, thrown: null,
  message: `The ${past.limit === 'inputBytes' ? 'file' : 'map'} ${pastLimitWords(past)}`,
});

function outcomeOf(answer: MapAnswer): MapFacts | MapFailure {
  switch (answer.outcome) {
    case 'rows': return { state: 'facts', rows: answer.rows, bytes: answer.bytes };
    case 'misfit': return mapFailed(answer.problem);
    case 'stopped': return mapFailed(answer.at === null ? answer.problem : `${spelledPlace(answer.at)}: ${answer.problem}`, answer.at, answer.words);
    case 'over-limit': return pastLimit(answer);
    case 'free-text': return {
      state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', at: null, thrown: null,
      message: `It returned ${String(answer.found)} bytes of free text, more than the ${String(answer.cap)} it may for this file: half of the file and 256`,
    };
  }
}

/** The one failure of a job that gave no answer. A thread's own error may name a host path, so it is not repeated. */
function stoppedOutcome(error: PerRunParseRefusal): MapOutcome {
  const failure: MapFailure = isParseLimitError(error) ? pastLimit(error) : { state: 'refused', code: 'PARSE_WORKER_DIED', message: 'The thread that mapped it died', at: null, thrown: null };
  return { ...failure, printed: [] };
}

/**
 * Maps one file, in one job for all its maps. A job stopped for its time, heap or thread is run again a map at a
 * time, so only the map that stopped it has no rows.
 *
 * @returns One outcome for each map, in the order given
 * @throws Only what is a fault of VAT's or its install's
 */
export async function mapRaw(runJob: RunModuleJob, maps: readonly LoadedMap<'raw'>[], file: FileToMap, options: { readonly keepPrinted: boolean }): Promise<readonly MapOutcome[]> {
  if (maps.length === 0) return [];
  try {
    const answers = await runJob({ task: 'raw', programs: maps.map(({ program }) => program), content: file.text, keepPrinted: options.keepPrinted }, file.byteLength);
    return answers.map((answer) => ({ ...outcomeOf(answer), printed: answer.printed }));
  } catch (error) {
    if (!isParseLimitError(error) && !isParseWorkerDiedError(error)) throw error;
    const outcome = stoppedOutcome(error);
    if (maps.length === 1 || outcome.state === 'defective') return maps.map(() => outcome);
    return (await Promise.all(maps.map((map) => mapRaw(runJob, [map], file, options)))).flat();
  }
}
