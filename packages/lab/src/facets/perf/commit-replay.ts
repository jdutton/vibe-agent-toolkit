/**
 * Replaying a subject's recent history in a lab-owned clone.
 *
 * The last N first-parent commits are listed oldest first, one clone is
 * prepared at the oldest (`prepareClone`, which runs the warmup step), and the
 * caller's `visit` is called once per commit, oldest first. `visit` checks the
 * commit out itself (`git checkout --detach`) through its own arm's git, whose
 * environment the arm owns, and runs what it measures there. Arms that carry
 * state across commits (the store-size arm) and arms that compare commits
 * share this loop.
 *
 * Also here: reading the size of the store VAT keeps under a cache directory,
 * which every replaying arm that reports on the store needs.
 */

import { readdirSync } from 'node:fs';
import type { DatabaseSync } from 'node:sqlite';

import { mapInOrder, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { runGitBytes } from '@vibe-agent-toolkit/utils/git';

import { armRefusal } from '../../harness/arm-dirs.js';
import { prepareClone } from '../../harness/clone.js';
import type { MeasuredCommandSpec } from '../../harness/commands.js';
import { commandStep } from '../../harness/repeat.js';

import { type ScratchBuild } from './scratch-arm.js';

/** The database file VAT keeps under `<VAT_CACHE_DIR>/<namespace>/projection-<digest>/`. */
const STORE_FILE_NAME = 'projection.db';

/** `node:sqlite`'s connection class, loaded only by the arm that reads a store (a type import is erased). */
export type DatabaseSyncClass = typeof DatabaseSync;

/** How a replay runs. */
export interface CommitReplayOptions {
  /** The invocation's arms root; the clone is `<armsRoot>/clone`. */
  readonly armsRoot: string;
  /** First-parent commits to replay, ending at HEAD. */
  readonly commits: number;
  readonly timeoutMs: number | undefined;
}

/**
 * Clone at the oldest commit, then run `visit` on each commit oldest first.
 *
 * @param subject - The subject repository
 * @param build - The build that runs the warmup
 * @param options - See {@link CommitReplayOptions}
 * @param warmup - The step the clone's preparation runs once, untimed
 * @param visit - Called once per commit, oldest first, with the clone path; it checks the commit out
 * @returns What `visit` returned for each commit, oldest first
 * @throws {VatError} `LAB_ARM_REFUSED` when the subject has too few commits, the
 *   clone cannot be prepared (a `visit` may throw its own refusals)
 */
export async function replayCommits<Row>(
  subject: string,
  build: ScratchBuild,
  options: CommitReplayOptions,
  warmup: MeasuredCommandSpec,
  visit: (commit: string, clone: string) => Row | Promise<Row>,
): Promise<readonly Row[]> {
  const commits = firstParentCommits(subject, options.commits);
  const prepared = await prepareClone({
    source: subject,
    commit: commits[0] as string,
    armsRoot: options.armsRoot,
    prerequisites: [],
    warmup: { instrument: build.instrument, step: commandStep(warmup, warmup.args) },
    ...(options.timeoutMs === undefined ? {} : { timeoutMs: options.timeoutMs }),
  });
  if (!prepared.ok) throw armRefusal(prepared.refusal);
  return mapInOrder(commits, (commit) => visit(commit, prepared.path));
}

/**
 * @param subject - The subject repository
 * @param count - How many commits
 * @returns The last `count` first-parent commits of HEAD, oldest first
 * @throws {VatError} `LAB_ARM_REFUSED` when git cannot list them or there are fewer
 */
function firstParentCommits(subject: string, count: number): string[] {
  const listed = runGitBytes(['rev-list', '--first-parent', '-n', String(count), '--reverse', 'HEAD'], { cwd: subject });
  if (!listed.ok) throw armRefusal(`cannot list the first-parent commits of '${subject}' (git exit ${String(listed.status)})`);
  // Object names only: hex, so ASCII is exact.
  return commitsToReplay(listed.stdout.toString('ascii'), count, subject);
}

/**
 * @param listing - `rev-list` output, one commit per line
 * @param count - How many `--commits` asks for
 * @param subject - The subject, for the refusal
 * @returns The commits, oldest first
 * @throws {VatError} `LAB_ARM_REFUSED` when the listing holds fewer than `count`
 */
export function commitsToReplay(listing: string, count: number, subject: string): string[] {
  const commits = listing.split('\n').map((line) => line.trim()).filter((line) => line !== '');
  if (commits.length < count) {
    throw armRefusal(`'${subject}' has ${String(commits.length)} first-parent commits at HEAD; --commits asks for ${String(count)}`);
  }
  return commits;
}

/**
 * The store's size: `page_count * page_size` after a truncating checkpoint, through a read-write connection.
 *
 * @param cacheDir - The arm's `VAT_CACHE_DIR`
 * @param database - `node:sqlite`'s connection class
 * @returns Bytes
 * @throws {VatError} `LAB_ARM_REFUSED` unless exactly one store file lies under `cacheDir`
 */
export function storeBytes(cacheDir: string, database: DatabaseSyncClass): number {
  const found = readdirSync(cacheDir, { recursive: true, encoding: 'utf8' })
    .map((relative) => toForwardSlash(relative))
    .filter((relative) => relative === STORE_FILE_NAME || relative.endsWith(`/${STORE_FILE_NAME}`));
  const [only] = found;
  if (only === undefined || found.length !== 1) {
    const named = found.length > 0 ? ': ' + found.join(', ') : '';
    throw armRefusal(`expected one ${STORE_FILE_NAME} under '${cacheDir}', found ${String(found.length)}${named}`);
  }
  const connection = new database(safePath.join(cacheDir, only));
  try {
    connection.prepare('PRAGMA wal_checkpoint(TRUNCATE)').get();
    const pages = pragmaNumber(connection.prepare('PRAGMA page_count').get(), 'page_count');
    const size = pragmaNumber(connection.prepare('PRAGMA page_size').get(), 'page_size');
    return pages * size;
  } finally {
    connection.close();
  }
}

/**
 * @param row - A one-column pragma row
 * @param name - The pragma, which names its column
 * @returns Its number
 * @throws {Error} when the row carries no number under that name
 */
function pragmaNumber(row: unknown, name: string): number {
  const value = (row as Record<string, unknown> | undefined)?.[name];
  if (typeof value !== 'number') throw new Error(`PRAGMA ${name} returned no number`);
  return value;
}
