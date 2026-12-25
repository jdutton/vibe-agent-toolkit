/**
 * The git primitives: every git process VAT starts goes through one of these. Each counts its spawn
 * once, as one `git.calls` naming it ({@link countGitSpawn}) and, in the io family, one
 * `io.process.spawns` and one `io.place.git`. Git's place is git by construction: it is never
 * classified from a path. What a child reads or writes is its own I/O, counted once as its spawn
 * (so an object read through an open cat-file child adds no io counter).
 *
 * The count is made BEFORE the spawn, so a spawn counts whether it succeeds or throws. The git
 * processes `@vibe-validate/git` starts inside one call (a snapshot starts several) are its own:
 * one call is one count, a stated lower bound.
 */

import type { ChildProcess } from 'node:child_process';

import {
  executeGitCommand as executeGitCommandOf,
  getGitTreeSnapshot as getGitTreeSnapshotOf,
  type GitExecutionOptions,
  type GitExecutionResult,
  type GitTreeSnapshot,
  type GitTreeSnapshotOptions,
} from '@vibe-validate/git';

import { countGitSpawn, type GitSpawn } from '../../work-counters.js';
import { performAtGit } from '../place/primitives.js';
import { collectAtGit, type Collected, type CollectLimits } from '../process/primitives.js';
import { spawnHardenedAt } from '../process/spawn-hardened.js';

export { GIT_MODE_GITLINK, GIT_MODE_SYMLINK, stripGitEnv } from '@vibe-validate/git';

/** Count one git process this module runs itself, its named spawn and the io family's spawn at place git, then run it, timed. */
function runGitProcess<T>(spawn: GitSpawn, run: () => T): T {
  countGitSpawn(spawn);
  return performAtGit('io.process.spawns', run);
}

/**
 * Run one `git <args>` (`@vibe-validate/git`'s `executeGitCommand`), counted as a `runGit` spawn in
 * its cwd (the current directory when none is given).
 *
 * @param args - git's arguments
 * @param options - As `@vibe-validate/git` takes them
 * @returns What `@vibe-validate/git` returns
 * @throws What `@vibe-validate/git` throws; the spawn is counted first
 */
export function executeGitCommand(args: string[], options: GitExecutionOptions): GitExecutionResult {
  return runGitProcess({ via: 'runGit', args, cwd: options.cwd ?? process.cwd() }, () => executeGitCommandOf(args, options));
}

/**
 * Take one tree snapshot (`@vibe-validate/git`'s `getGitTreeSnapshot`), counted as one `snapshot`
 * spawn with no args: the processes it starts are the library's to name. `git.snapshots` stays
 * with the caller, which counts the snapshot it asked for.
 *
 * @param options - Where to take it
 * @returns The snapshot, or `null` where `@vibe-validate/git` has none
 */
export function getGitTreeSnapshot(options: GitTreeSnapshotOptions): GitTreeSnapshot | null {
  return runGitProcess({ via: 'snapshot', args: [], cwd: options.cwd }, () => getGitTreeSnapshotOf(options));
}

/** Where and with what environment a git child VAT spawns itself runs. */
interface GitChildSpawnOptions {
  /** The directory it runs in: an object reader's is the repository root it answers for. */
  readonly cwd: string;
  /** The child's whole environment (a scrubbed one: nothing ambient). */
  readonly env: Readonly<Record<string, string>>;
}

/**
 * Start one long-lived `git cat-file` child (`args` names the batch mode and any globals), piped on
 * all three streams, counted as one `objectReader` spawn. It starts through the hardened spawn at
 * place git, which counts its `io.process.spawns` and `io.place.git`.
 *
 * @param args - git's arguments
 * @param options - The root it runs at and its environment
 * @returns The child
 */
export function spawnGitObjectReader(args: readonly string[], options: GitChildSpawnOptions): ChildProcess {
  countGitSpawn({ via: 'objectReader', args, cwd: options.cwd });
  return spawnHardenedAt('git', 'git', [...args], {
    cwd: options.cwd,
    env: { ...options.env },
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

/**
 * Start one `git <args>` without waiting for it: `runGit`'s process, so counted as the `runGit` spawn
 * {@link executeGitCommand} counts, and found on PATH the same way.
 *
 * @param args - git's arguments
 * @param options - The directory it runs in, its environment, and its limits
 * @param done - Called once, with what it wrote and why it failed, if it did
 * @returns The child
 */
export function startGitCommand(args: readonly string[], options: GitChildSpawnOptions & CollectLimits, done: Collected): ChildProcess {
  countGitSpawn({ via: 'runGit', args, cwd: options.cwd });
  return collectAtGit('git', args, { ...options, env: { ...options.env } }, done);
}
