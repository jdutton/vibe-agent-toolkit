/** What a parse thread is asked to do with an adopter's module, and what it answers. */

import type { CompileAnswer, ModulePlace, PackedProgram } from './program.js';
import type { OverLimit, RowsAnswer } from './rows.js';

/**
 * Why a module stopped. `problem` is VAT's own sentence and quotes nothing. `words` are the module's error's, or the
 * engine's when it does not parse, and may quote anything.
 */
export interface Stopped {
  readonly outcome: 'stopped';
  readonly problem: string;
  readonly at: ModulePlace | null;
  readonly words: string | null;
}

/** What a module printed, a line each. */
interface Printed { readonly printed: readonly string[] }
export type DescribeAnswer = ({ readonly outcome: 'declared'; readonly declaration: unknown } | Stopped | OverLimit) & Printed;
export type MapAnswer = (RowsAnswer | Stopped) & Printed;

/** Compile one file, which TypeScript is loaded for. */
export interface CompileJob { readonly task: 'compile'; readonly path: string; readonly content: string }
/** Run a module's top level and read what it declares. */
export interface DescribeJob { readonly task: 'describe'; readonly program: PackedProgram }
/** Map one file's text by each program, one after the other. */
export interface RawJob {
  readonly task: 'raw';
  readonly programs: readonly PackedProgram[];
  readonly content: string;
  /** Whether what a module prints is answered or dropped. */
  readonly keepPrinted: boolean;
}

export type ModuleJob = CompileJob | DescribeJob | RawJob;
interface Answers {
  readonly compile: CompileAnswer;
  readonly describe: DescribeAnswer;
  /** One for each program, in the job's order. */
  readonly raw: readonly MapAnswer[];
}
export type ModuleJobAnswer<Job extends ModuleJob = ModuleJob> = Answers[Job['task']];

/**
 * Runs a job under the parse limits, off the thread that asks.
 *
 * @param byteLength - The bytes read for the job's `content`, held to `inputBytes`; 0 for a job with none
 * @throws A `ParseLimitError` when the whole job was stopped, or a `ParseWorkerDiedError`
 */
export type RunModuleJob = <Job extends ModuleJob>(job: Job, byteLength: number) => Promise<ModuleJobAnswer<Job>>;
