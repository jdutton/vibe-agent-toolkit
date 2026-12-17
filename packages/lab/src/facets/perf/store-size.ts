/**
 * The store-size arm: how VAT's store grows as a subject's history is replayed.
 *
 * The subject's last N first-parent commits are replayed oldest first in a
 * lab-owned clone (`prepareClone` at the oldest, then `git checkout --detach`
 * of each), one `vat validate` each into ONE arm store that starts empty, so
 * row 1 is a fresh store and every later row is that store carried forward one
 * commit. Each row records the store's size and the step's wall time.
 *
 * **What the size is.** `page_count * page_size` of the database file VAT keeps
 * under the arm's `VAT_CACHE_DIR`, read through a READ-WRITE connection after
 * `PRAGMA wal_checkpoint(TRUNCATE)` (a read-only connection cannot checkpoint),
 * so when the write-ahead log was folded in never moves the number. The `-wal`
 * file's own size is not the measure: VAT checkpoints before every close and
 * SQLite removes the file at the last close, so after a run it is absent (or
 * empty) whatever the store holds.
 *
 * The store is a file under a directory the lab owns and hands VAT as
 * `VAT_CACHE_DIR`; its one name inside it (`projection.db`, under the build's
 * namespace) is found by walking that directory, and exactly one is required.
 */

import { MEASURABLE_COMMANDS } from '../../harness/commands.js';

import { replayCommits, storeBytes, type CommitReplayOptions, type DatabaseSyncClass } from './commit-replay.js';
import { armGitOrRefuse, openScratchArm, runArmVat, type ScratchArm, type ScratchBuild } from './scratch-arm.js';

/** The arm's name, its directory segment. */
const STORE_SIZE_ARM = 'store-size';

/** The default number of commits replayed (`--commits`). */
export const DEFAULT_STORE_SIZE_COMMITS = 20;

/** One replayed commit. */
export interface StoreSizeRow {
  /** The commit checked out, full SHA. */
  readonly commit: string;
  /** `page_count * page_size` after a truncating checkpoint. */
  readonly storeBytes: number;
  /** The `validate` step's wall time. */
  readonly wallMs: number;
  /** Its exit: 0, or 1 when the commit has findings. */
  readonly exitCode: number;
}

/** The arm's result. */
export interface StoreSizeReport {
  /** Oldest first. */
  readonly perCommit: readonly StoreSizeRow[];
}

/** How the arm runs. */
type StoreSizeOptions = CommitReplayOptions;

/** The step every commit runs: `vat validate`, which may exit 1 on a commit with findings. */
const VALIDATE = MEASURABLE_COMMANDS['validate-ci'];

/**
 * Replay the subject's last `commits` first-parent commits, one warm `validate` each.
 *
 * @param subject - The subject repository
 * @param build - The build that runs `validate`
 * @param options - See {@link StoreSizeOptions}
 * @returns One row per commit, oldest first
 * @throws {VatError} `LAB_ARM_REFUSED` when the subject has too few commits, the
 *   clone cannot be prepared, a checkout or a step fails, or the store is not one file
 */
export async function runStoreSizeArm(subject: string, build: ScratchBuild, options: StoreSizeOptions): Promise<StoreSizeReport> {
  const { DatabaseSync } = await import('node:sqlite');
  // Opened at the first commit, after the clone is prepared, so a refused clone leaves no arm directory.
  let arm: ScratchArm | undefined;
  const perCommit = await replayCommits(subject, build, options, VALIDATE, (commit, clone) => {
    arm ??= openScratchArm(options.armsRoot, build, STORE_SIZE_ARM, options.timeoutMs);
    return replayCommit(arm, clone, commit, DatabaseSync);
  });
  return { perCommit };
}

/**
 * Check one commit out, run `validate`, and read the store.
 *
 * @param arm - The arm
 * @param clone - The prepared clone
 * @param commit - The commit
 * @param database - `node:sqlite`'s connection class
 * @returns The commit's row
 */
function replayCommit(
  arm: ScratchArm,
  clone: string,
  commit: string,
  database: DatabaseSyncClass,
): StoreSizeRow {
  armGitOrRefuse(arm, ['checkout', '--quiet', '--detach', commit], clone);
  const ran = runArmVat(arm, VALIDATE.args, clone, {}, VALIDATE.exit);
  return { commit, storeBytes: storeBytes(arm.dirs.store, database), wallMs: ran.wallMs, exitCode: ran.exitCode };
}

/**
 * @param report - What {@link runStoreSizeArm} returned
 * @returns One line per commit
 */
export function renderStoreSizeReport(report: StoreSizeReport): string {
  const lines = report.perCommit.map(
    (row, index) => `${String(index + 1).padStart(3)}  ${row.commit.slice(0, 12)}  ${String(row.storeBytes).padStart(12)} bytes  ${row.wallMs.toFixed(1)}ms  exit ${String(row.exitCode)}`,
  );
  return [`perf store-size — ${String(report.perCommit.length)} commits, oldest first`, ...lines].join('\n');
}
