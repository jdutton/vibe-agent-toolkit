/** Maps one file by the maps that take it, all as one kind. */

import type { DataKind, MapKind, TsKind } from '@vibe-agent-toolkit/schema/module-types';
import { visibleText } from '@vibe-agent-toolkit/utils';

import { isParseLimitError, isParseWorkerDiedError, OUTPUT_LIMIT_NAMES, type ParseLimitName, type PerRunParseRefusal } from '../parse-limits.js';
import { BLOB_NOT_TEXT } from '../projection/blob-condition-codes.js';
import type { DataDefectCode, UnreadData } from '../projection/data-extractor.js';
import { looksBinary } from '../projection/document-facts.js';
import type { TsDefectCode, UnreadTs } from '../projection/ts-extractor.js';
import { TsVariantSchema } from '../schemas/projection-ts.js';

import type { MapAnswer, RunModuleJob, Spoiled } from './jobs.js';
import { type PastLimit, pastLimitOfMap, pastLimitOfParsingJob, pastStackOfQuestion } from './limit-words.js';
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
  readonly code: 'MAP_FAILED' | 'PARSE_LIMIT_EXCEEDED' | 'PARSE_WORKER_DIED' | DataDefectCode | TsDefectCode | typeof BLOB_NOT_TEXT;
  /** VAT's own words, which quote no value. */
  readonly message: string;
  /** The module's line that threw, or null. */
  readonly at: ModulePlace | null;
  /** What the module's own error said, which may quote the file; null if it threw none. */
  readonly thrown: string | null;
}

interface FileToMap<Kind extends MapKind> {
  /** What its path makes it. */
  readonly kind: Kind;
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

const pastLimit = ({ limit }: PastLimit, message: string): MapFailure => ({
  state: DECIDED_BY_TEXT.has(limit) ? 'defective' : 'refused', code: 'PARSE_LIMIT_EXCEEDED', at: null, thrown: null,
  message,
});

/** What the file is refused for, before any map is given it: its own text decides it. */
const unreadable = (code: MapFailure['code'], message: string): MapOutcome => ({ state: 'defective', code, message, at: null, thrown: null, printed: [] });
function unreadOutcome(unread: UnreadData | UnreadTs, kind: MapKind): MapOutcome {
  if (unread.outcome !== 'breach') return unreadable(unread.code, unread.message);
  const alias = kind === 'yaml' ? '. An alias that holds itself has no end' : '';
  return unreadable('PARSE_LIMIT_EXCEEDED', `The file is ${String(unread.found)} levels deep or more, past what VAT reads${alias}`);
}

const outcomeOf = (answer: MapAnswer): MapOutcome => ({ ...madeOf(answer), printed: answer.printed });
function madeOf(answer: MapAnswer): MapFacts | MapFailure {
  switch (answer.outcome) {
    case 'rows': return { state: 'facts', rows: answer.rows, bytes: answer.bytes };
    case 'misfit': return mapFailed(answer.problem);
    case 'stopped': return mapFailed(answer.at === null ? answer.problem : `${spelledPlace(answer.at)}: ${answer.problem}`, answer.at, answer.words);
    case 'over-limit': return pastLimit(answer, pastLimitOfMap(answer));
    case 'free-text': return {
      state: 'defective', code: 'PARSE_LIMIT_EXCEEDED', at: null, thrown: null,
      message: `It returned ${String(answer.found)} bytes of free text, more than the ${String(answer.cap)} it may for this file: half of the file and 256`,
    };
  }
}

/** What a map failed by whose question TypeScript threw in. */
function spoiledOutcome(answer: MapAnswer): MapOutcome {
  const outcome = outcomeOf(answer);
  return answer.outcome === 'over-limit' && answer.limit === 'stackMb' ? { ...outcome, ...pastLimit(answer, pastStackOfQuestion(answer.value)) } : outcome;
}

/** The one failure of a job that gave no answer. A thread's own error may name a host path, so it is not repeated. */
function stoppedOutcome(error: PerRunParseRefusal, kind: MapKind): MapOutcome {
  if (isParseLimitError(error)) return { ...pastLimit(error, kind === 'raw' ? pastLimitOfMap(error) : pastLimitOfParsingJob(error)), printed: [] };
  return { state: 'refused', code: 'PARSE_WORKER_DIED', message: 'The thread that mapped it died', at: null, thrown: null, printed: [] };
}

const isTsKind = (kind: MapKind): kind is TsKind => TsVariantSchema.safeParse(kind).success;

/** Has one job do for all the maps. */
function answersOf<Kind extends MapKind>(runJob: RunModuleJob, maps: readonly LoadedMap<Kind>[], { kind, text, byteLength }: FileToMap<Kind>, keepPrinted: boolean): Promise<readonly MapAnswer[] | UnreadData | UnreadTs | Spoiled> {
  const asked = { programs: maps.map(({ program }) => program), content: text, keepPrinted };
  if (kind === 'raw') return runJob({ task: 'raw', ...asked }, byteLength);
  return isTsKind(kind) ? runJob({ task: 'ts', kind, ...asked }, byteLength) : runJob({ task: 'data', kind: kind as DataKind, ...asked }, byteLength);
}

interface MapOptions { readonly keepPrinted: boolean }

/**
 * Maps one file, in one job for all its maps. A job stopped for its time, heap or thread, or because TypeScript threw in
 * a map's question, is run again a map at a time, so only the map that stopped it has no rows. One that overflowed is not: a map's own overflow is in its answer,
 * so the job's came from reading the file, which every map would repeat. Bytes that are no text do not parse: every map fails with
 * `BLOB_NOT_TEXT`, and the caller has those that list `raw` map the file as that.
 *
 * @returns One outcome for each map, in the order given
 * @throws Only what is a fault of VAT's or its install's
 */
export async function mapFile<Kind extends MapKind>(runJob: RunModuleJob, maps: readonly LoadedMap<Kind>[], file: FileToMap<Kind>, options: MapOptions): Promise<readonly MapOutcome[]> {
  if (maps.length === 0) return [];
  if (file.kind !== 'raw' && looksBinary(file.text)) return maps.map(() => unreadable(BLOB_NOT_TEXT, 'Its bytes are not text'));
  const oneByOne = async (): Promise<readonly MapOutcome[]> => (await Promise.all(maps.map((map) => mapFile(runJob, [map], file, options)))).flat();
  try {
    const answers = await answersOf(runJob, maps, file, options.keepPrinted);
    if ('length' in answers) return answers.map(outcomeOf);
    if (answers.outcome !== 'spoiled') return maps.map(() => unreadOutcome(answers, file.kind));
    return maps.length === 1 ? [spoiledOutcome(answers.answer)] : await oneByOne();
  } catch (error) {
    if (!isParseLimitError(error) && !isParseWorkerDiedError(error)) throw error;
    const outcome = stoppedOutcome(error, file.kind);
    const overflowed = isParseLimitError(error) && error.limit === 'stackMb';
    if (maps.length === 1 || overflowed || outcome.state === 'defective') return maps.map(() => outcome);
    return await oneByOne();
  }
}
