/**
 * A row-set job of one built-in instance on a pool, answered as its one consumer's: what the pool
 * tests of the `data` and `ts` jobs share.
 */

import type { ParsePool, RowSetJob, RowSetJobAnswer } from '../../src/parse-pool.js';
import type { DataVariant } from '../../src/schemas/projection-data.js';
import type { TsVariant } from '../../src/schemas/projection-ts.js';

/** One consumer's rows, or the document's defect. */
type Admitted = Exclude<RowSetJobAnswer, { outcome: 'refused' }>;

/**
 * Run a job of one consumer.
 *
 * @throws The refusal, when its rows breached an output cap, as every other limit rejects
 */
async function onlyAnswer(pool: ParsePool, job: RowSetJob, text: string, bom: boolean): Promise<Admitted> {
  const answers = await pool.rowSets(job, text, Buffer.byteLength(text, 'utf8'), bom);
  const [answer] = answers;
  if (answer === undefined || answers.length > 1) throw new Error(`a job of one consumer answered ${String(answers.length)}`);
  if (answer.outcome === 'refused') throw answer.error;
  return answer;
}

/**
 * @param pool - The pool
 * @param text - One file
 * @param variant - Its variant
 * @param bom - Whether its bytes began with a byte order mark
 * @returns The `data` instance's extraction of it on the pool
 */
export function dataOnPool(pool: ParsePool, text: string, variant: DataVariant = 'json', bom = false): Promise<Admitted> {
  return onlyAnswer(pool, { parser: 'data', variant, consumers: ['data'] }, text, bom);
}

/**
 * @param pool - The pool
 * @param text - One file
 * @param variant - Its variant
 * @returns The `ts` instance's extraction of it on the pool
 */
export function tsOnPool(pool: ParsePool, text: string, variant: TsVariant = 'ts'): Promise<Admitted> {
  return onlyAnswer(pool, { parser: 'ts', variant, consumers: ['ts'] }, text, false);
}
