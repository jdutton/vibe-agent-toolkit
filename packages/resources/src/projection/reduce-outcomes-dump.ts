/**
 * The stored-reduce outcomes dump: inert unless `VAT_REDUCE_OUTCOMES` names a directory when
 * {@link installReduceOutcomesDump} runs. Each staged run's outcomes are kept as it ends (a refused
 * run too), and the file is written once at process exit, so a command that refuses still leaves it.
 */

import { ensureTimingDirectory, normalizeTimingDirectory, writeTimingDump } from '@vibe-agent-toolkit/utils';

import type { ReduceOutcomesDump } from '../schemas/reduce-outcomes.js';

import type { ReduceStage } from './stored-reduce.js';

/** The environment variable naming the dump directory. */
const REDUCE_OUTCOMES_ENV = 'VAT_REDUCE_OUTCOMES';

const NOUN = 'reduce outcomes';

/** The runs kept for the dump; `undefined` while the dump is not installed. */
let runs: ReduceOutcomesDump['runs'] | undefined;

/** Where the dump goes; `undefined` while it is not installed. */
let dumpDirectory: string | undefined;

/** The exit listener this module registered, so a test reset can take it back. */
let listener: (() => void) | undefined;

/**
 * Turn the dump on when the environment names a directory. Call once, beside the work-counter dump.
 * A second call in one process does nothing.
 *
 * @param environment - The environment to read; the process's by default
 */
export function installReduceOutcomesDump(environment: NodeJS.ProcessEnv = process.env): void {
  const directory = ensureTimingDirectory(NOUN, normalizeTimingDirectory(environment[REDUCE_OUTCOMES_ENV]));
  if (directory === null || runs !== undefined) return;
  const kept: ReduceOutcomesDump['runs'] = [];
  runs = kept;
  dumpDirectory = directory;
  listener = writeReduceOutcomesDump;
  process.on('exit', listener);
}

/**
 * Write the dump now: what exit does, and what a test calls instead of exiting. Does nothing unless
 * the dump is installed.
 *
 * @returns The file written, or null
 */
export function writeReduceOutcomesDump(): string | null {
  const kept = runs;
  if (kept === undefined || dumpDirectory === undefined) return null;
  return writeTimingDump(NOUN, dumpDirectory, 'reduce-outcomes', (): ReduceOutcomesDump => ({ pid: process.pid, runs: kept }));
}

/**
 * Keep one staged run's outcomes for the dump. Does nothing unless the dump is installed.
 *
 * @param stage - The run's reduce tier
 */
export function recordReduceOutcomes(stage: ReduceStage): void {
  if (runs === undefined) return;
  runs.push({ tsconfig: stage.reports.tsconfig.map((root) => ({ ...root, subjects: [...root.subjects] })), tsResolve: stage.reports.tsResolve.map((root) => ({ ...root, subjects: [...root.subjects] })) });
}

/** TEST ONLY. Forget the kept runs and take back the exit write. */
export function __resetReduceOutcomesDumpForTest(): void {
  if (listener !== undefined) process.off('exit', listener);
  listener = undefined;
  runs = undefined;
  dumpDirectory = undefined;
}
