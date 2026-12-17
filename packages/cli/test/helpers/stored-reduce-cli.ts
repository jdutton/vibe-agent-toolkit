/**
 * The process-boundary half of the stored-against-cold differential: one edit of one reduce step, through
 * the built `vat`, in three runs of one question. The prime fills a store; the warm run reads it over the
 * edited tree and dumps each subject's outcome (`VAT_REDUCE_OUTCOMES`); the third answers the same question
 * from a fresh store directory, which holds nothing, so every subject is computed. The warm rows must equal
 * the third run's, and the warm run may recompute only the subjects the edit reached, by name.
 *
 * The edit classes themselves run in process, in `packages/resources/test/integration/stored-reduce-*`.
 */

import { spawnSync } from 'node:child_process';
import { readdirSync, readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { expect } from 'vitest';

import { gitAddAll, writeCorpus, commitTestFixture } from '../test-helpers.js';

import { answeredRows, countedQuery, freshDataArm } from './data-rows.js';

/** What a run needs of its suite: the CLI build and private directories. */
interface Suite {
  readonly binPath: string;
  readonly createTempDir: () => string;
}

/** The two reduce steps. */
export type ReduceStep = 'tsconfig' | 'tsResolve';

/** One subject of a run's outcomes dump. */
export interface DumpedSubject {
  readonly subject: string;
  readonly outcome: string;
  /** Why a computed subject depends on where the root lives, or null. */
  readonly rootDependence: string | null;
}

/** What the three runs answered. */
export interface StoredThreeRuns {
  /** The prime's rows, before the edit. */
  readonly primeRows: readonly Record<string, unknown>[];
  /** The warm run's rows. */
  readonly warmRows: readonly Record<string, unknown>[];
  /** The fresh-store run's rows. */
  readonly freshRows: readonly Record<string, unknown>[];
  /** The warm run's subjects by step. */
  readonly warm: Readonly<Record<ReduceStep, readonly DumpedSubject[]>>;
  /** The fresh-store run's subjects by step. */
  readonly fresh: Readonly<Record<ReduceStep, readonly DumpedSubject[]>>;
}

/** @returns Every subject of every dump file in `directory`, by step */
export function subjectsOf(directory: string): Record<ReduceStep, DumpedSubject[]> {
  const held: Record<ReduceStep, DumpedSubject[]> = { tsconfig: [], tsResolve: [] };
  for (const name of readdirSync(directory).filter((entry) => entry.endsWith('.json'))) {
    const dump = JSON.parse(readFileSync(safePath.join(directory, name), 'utf-8')) as { runs: Array<Record<ReduceStep, Array<{ subjects: DumpedSubject[] }>>> };
    for (const run of dump.runs) for (const step of ['tsconfig', 'tsResolve'] as const) for (const root of run[step]) held[step].push(...root.subjects);
  }
  return held;
}

/**
 * Run the question over the tree three times: prime, warm after the edit, and fresh after the edit.
 *
 * @param suite - The suite's build and temp directories
 * @param files - The committed tree
 * @param edit - The files the edit rewrites, committed before the warm run
 * @param sql - The question, over the step's relations
 * @returns Both runs' rows and outcomes
 */
export async function storedThreeRuns(suite: Suite, files: Readonly<Record<string, string>>, edit: Readonly<Record<string, string>>, sql: string): Promise<StoredThreeRuns> {
  const root = safePath.join(suite.createTempDir(), 'corpus');
  writeCorpus(root, files);
  commitTestFixture(root);
  const arm = freshDataArm(suite, false);
  const ask = (against: typeof arm, dump: string) => countedQuery(suite, root, against, sql, { VAT_REDUCE_OUTCOMES: dump });
  const prime = await ask(arm, suite.createTempDir());
  const primeRows = answeredRows(prime);
  writeCorpus(root, edit);
  gitAddAll(root);
  const commit = spawnSync(gitExecutable(), ['-C', root, '-c', 'user.email=test@example.com', '-c', 'user.name=Test', 'commit', '-q', '-m', 'edit'], { encoding: 'utf-8' });
  if (commit.status !== 0) throw new Error(`git commit of the edit failed (${String(commit.status)}): ${commit.stderr}`);
  const warmDump = suite.createTempDir();
  const freshDump = suite.createTempDir();
  const warm = await ask(arm, warmDump);
  const fresh = await ask(freshDataArm(suite, false), freshDump);
  return { primeRows, warmRows: answeredRows(warm), freshRows: answeredRows(fresh), warm: subjectsOf(warmDump), fresh: subjectsOf(freshDump) };
}

/** @returns The subjects of a step a run did not serve, with how, sorted by name */
function recomputed(subjects: readonly DumpedSubject[]): string[] {
  return subjects.filter((each) => each.outcome !== 'served').map((each) => `${each.subject}: ${each.outcome}`).toSorted((left, right) => left.localeCompare(right));
}

/** The assertions both CLI files hold their step to, over one `storedThreeRuns` answer. */
export const storedStep = {
  /** The warm rows equal the fresh store's, and differ from the prime's: serving them stale would show. */
  rows(runs: StoredThreeRuns): void {
    expect(runs.warmRows.length).toBeGreaterThan(0);
    expect(runs.warmRows).toStrictEqual(runs.freshRows);
    expect(runs.warmRows, 'the edit changed the rows, so serving them stale would show').not.toStrictEqual(runs.primeRows);
  },
  /** The warm run recomputes exactly `names` of the step, every other subject served. */
  recomputed(runs: StoredThreeRuns, step: ReduceStep, names: readonly string[]): void {
    expect(recomputed(runs.warm[step])).toStrictEqual(names);
    expect(runs.warm[step].length).toBeGreaterThan(names.length);
  },
  /** A fresh store serves nothing: every subject of the step is computed. */
  fresh(runs: StoredThreeRuns, step: ReduceStep): void {
    expect(runs.fresh[step].length).toBeGreaterThan(0);
    expect(runs.fresh[step].filter((each) => each.outcome !== 'absent')).toStrictEqual([]);
  },
};
