/** What a parse thread is asked to do with an adopter's module, and what it answers. */

import type { DataKind, TsKind } from '@vibe-agent-toolkit/schema/module-types';

import type { ReduceCaps } from '../parse-limits.js';
import type { UnreadData } from '../projection/data-extractor.js';
import type { UnreadTs } from '../projection/ts-extractor.js';

import type { TooDeep } from './markdown-tree.js';
import type { CompileAnswer, ModulePlace, PackedProgram } from './program.js';
import type { HeldRows, OverLimit, RowsAnswer } from './rows.js';
import type { PackedRows } from './sorted-rows.js';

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
/** What a module's default export is, by the function that returned it. */
export type MadeBy = 'map' | 'reduce';
export type DescribeAnswer = ({ readonly outcome: 'declared'; readonly made: MadeBy; readonly declaration: unknown } | Stopped | OverLimit) & Printed;
export type MapAnswer = (RowsAnswer | Stopped) & Printed;
export type ReduceAnswer = (HeldRows | Stopped) & Printed;

/** Compile one file, which TypeScript is loaded for. */
export interface CompileJob { readonly task: 'compile'; readonly path: string; readonly content: string }
/** Run a module's top level and read what it declares. */
export interface DescribeJob { readonly task: 'describe'; readonly program: PackedProgram }
interface MapJob {
  readonly programs: readonly PackedProgram[];
  readonly content: string;
  /** Whether what a module prints is answered or dropped. */
  readonly keepPrinted: boolean;
}
/** Map one file's text by each program, one after the other. */
export interface RawJob extends MapJob { readonly task: 'raw' }
/** Parse one data file, and map what it holds by each program, one after the other. */
export interface DataJob extends MapJob { readonly task: 'data'; readonly kind: DataKind }

/** As {@link DataJob}, for a script, which TypeScript is loaded for. */
export interface TsJob extends MapJob { readonly task: 'ts'; readonly kind: TsKind }
/** As {@link DataJob}, for a Markdown file. TypeScript is loaded once a map parses a fence as a script. */
export interface MarkdownJob extends MapJob { readonly task: 'markdown' }
/** Every job that maps a file. */
export type FileJob = RawJob | DataJob | TsJob | MarkdownJob;

/** Run a reduce over the rows of one root. */
export interface ReduceJob {
  readonly task: 'reduce';
  readonly program: PackedProgram;
  readonly rows: PackedRows;
  /** Its own, in place of those the thread holds a parse to. */
  readonly caps: Pick<ReduceCaps, 'outputRows' | 'outputBytes'>;
  readonly keepPrinted: boolean;
}

export type ModuleJob = CompileJob | DescribeJob | FileJob | ReduceJob;

/** Whether a job of each task maps a file, which a run reports as its progress: each task says so, or this does not compile. */
export const MAPS_A_FILE: Readonly<Record<ModuleJob['task'], boolean>> = { compile: false, describe: false, raw: true, data: true, ts: true, markdown: true, reduce: false };

/**
 * A parser threw in what a map asked, a question about a name or a fence to parse, which leaves it unfit to read more, so
 * the job ended with that map, and so must its thread. `answer` is the map's: it failed, whether or not it caught the error.
 */
export interface Spoiled { readonly outcome: 'spoiled'; readonly asked: 'name' | 'fence'; readonly answer: MapAnswer }

interface Answers {
  readonly compile: CompileAnswer;
  readonly describe: DescribeAnswer;
  /** One for each program, in the job's order. */
  readonly raw: readonly MapAnswer[];
  /** As for `raw`, or why no map could be given the file. */
  readonly data: readonly MapAnswer[] | UnreadData;
  readonly ts: readonly MapAnswer[] | UnreadTs | Spoiled;
  readonly markdown: readonly MapAnswer[] | TooDeep | Spoiled;
  readonly reduce: ReduceAnswer;
}
export type ModuleJobAnswer<Job extends ModuleJob = ModuleJob> = Answers[Job['task']];

/**
 * Runs a job under the parse limits, off the thread that asks.
 *
 * @param byteLength - The bytes read for the job's `content`, held to `inputBytes`; 0 for a job with none
 * @throws A `ParseLimitError` when the whole job was stopped, or a `ParseWorkerDiedError`
 */
export type RunModuleJob = <Job extends ModuleJob>(job: Job, byteLength: number) => Promise<ModuleJobAnswer<Job>>;
