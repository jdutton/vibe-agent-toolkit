/**
 * The codes a pair with no rows carries, what each says about the file in words, and who decides
 * each cause of one. A leaf: the data stage reads it, and so does the stored data-verdict schema,
 * which no module that imports the store may pull the stage into.
 */

import { type BLOB_CONTENT_CHANGED, type BLOB_NOT_TEXT, type BLOB_UNREADABLE } from './blob-condition-codes.js';
import type { DataDefectCode } from './data-extractor.js';
import type { TsDefectCode } from './ts-extractor.js';

/** Every code a pair with no rows carries: an extractor's document defect, or one the stage raises itself. */
export type PairFailureCode =
  | DataDefectCode
  | TsDefectCode
  | 'PARSE_LIMIT_EXCEEDED'
  | 'PARSE_WORKER_DIED'
  | typeof BLOB_NOT_TEXT
  | typeof BLOB_UNREADABLE
  | typeof BLOB_CONTENT_CHANGED;

/**
 * What each pair failure code says about the file, in words, never a value from it: keyed by the
 * code list, so a code the stage or an extractor adds fails the typecheck here. A filesystem fault
 * adds its own words and fix (`pairFailureWords` in `data-stage.ts`).
 */
export const PAIR_FAILURE_WORDS: Readonly<Record<PairFailureCode, string>> = {
  DATA_PARSE_ERROR: 'it does not parse as its format',
  DATA_YAML_VERSION: 'its %YAML directive names a YAML version VAT does not read',
  DATA_LONE_SURROGATE: 'it holds a lone UTF-16 surrogate',
  TS_PARSE_ERROR: 'it does not parse as TypeScript',
  PARSE_LIMIT_EXCEEDED: 'it is past a parse limit',
  PARSE_WORKER_DIED: 'the worker extracting it died',
  BLOB_NOT_TEXT: 'its bytes are not text',
  BLOB_UNREADABLE: 'it could not be read',
  BLOB_CONTENT_CHANGED: 'it changed after this run first read it',
};

/**
 * Why a pair has no rows, as far as what helps: the bytes are malformed (`malformed`), past a cap the
 * bytes decide (`bytes-cap`), past the time cap (`time-cap`) or the heap or stack cap (`memory-cap`),
 * changed or gone under the run (`changed`), their parse worker died (`worker-died`), the run
 * already holds as many bytes of rows as it may with no store to write them to (`held-cap`), or a
 * filesystem fault with its own fix (`fs`).
 */
export type NoRowsCause = 'malformed' | 'bytes-cap' | 'time-cap' | 'memory-cap' | 'changed' | 'worker-died' | 'held-cap' | 'fs';

/**
 * Who decides each cause, keyed by the cause list so a cause the stage adds fails the typecheck
 * here. `bytes`: every run over the same bytes fails the same way, so the failure is a property of
 * the row set, and a data-schema verdict may store it. `run`: this run decided it (a clock, a
 * configured cap, the machine's heap or stack, a held-bytes cap, a file changed or unreadable under
 * the run, a worker that died), so it is never stored as the row set's, though not every one is
 * retryable. The one owner: a claimed file's extraction and the stored verdict schema read it.
 *
 * A `bytes` cause is the bytes' only in the shape the bytes give it: a defect (`defective`) with no
 * filesystem fault. Met in any other shape (refused, or carrying a fault), the run decided it, and
 * a claimed file's extraction (`extractClaimedFile`) files it as the run's, never stored.
 */
export const CAUSE_DECIDED_BY = {
  'malformed': 'bytes',
  'bytes-cap': 'run',
  'time-cap': 'run',
  'memory-cap': 'run',
  'changed': 'run',
  'worker-died': 'run',
  'held-cap': 'run',
  'fs': 'run',
} as const satisfies Readonly<Record<NoRowsCause, 'bytes' | 'run'>>;

/** A cause the bytes alone decide ({@link CAUSE_DECIDED_BY}). */
export type BytesDecidedCause = { [Cause in NoRowsCause]: (typeof CAUSE_DECIDED_BY)[Cause] extends 'bytes' ? Cause : never }[NoRowsCause];

/** @returns Whether the bytes alone decide `cause` ({@link CAUSE_DECIDED_BY}) */
export function isBytesDecided(cause: NoRowsCause): cause is BytesDecidedCause {
  return CAUSE_DECIDED_BY[cause] === 'bytes';
}

/** Every cause the bytes alone decide, in {@link CAUSE_DECIDED_BY} order. */
export const BYTES_DECIDED_CAUSES: readonly BytesDecidedCause[] = (Object.keys(CAUSE_DECIDED_BY) as NoRowsCause[]).filter((cause) => isBytesDecided(cause));
