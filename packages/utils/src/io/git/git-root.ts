/**
 * The one git-root finder and its memo, in a leaf module.
 *
 * `project-utils.ts` asks it for the second half of `findProjectRoot` and resets it. From
 * `git-utils.ts` that import would drag `which` and `node:child_process` into the `./io` entry,
 * which exists precisely so root discovery costs no third-party packages to reach.
 */

import { nearestHolding, type NearestHolder } from '../fs/nearest-holding.js';

/** Which git root governs each directory a walk has climbed through. */
const gitRoots: NearestHolder = new Map();

/**
 * Find the git repository root by walking up from the given directory.
 *
 * The filesystem root is examined like any other directory, as git's own discovery does.
 *
 * Memoized module-wide, for every directory a walk climbs and not just for `startDir`: the
 * redundancy this removes is overlapping walks from *different* start directories (on one `vat
 * audit` the `.git` probe fired 89 times over 21 directories).
 *
 * The memo therefore does NOT see a `.git` directory created or removed after
 * the fact. Anything that mutates repositories in-process (tests; a host that
 * re-enters a command) must call `resetProjectRootCaches()`, which clears this
 * memo along with the config one.
 *
 * @param startDir - Directory to start searching from
 * @returns Path to git root, or null if not in a git repository
 */
export function gitFindRoot(startDir: string): string | null {
  // Climbed from inside a crawled tree (a skill directory an audit found, a plugin install's
  // source), so `.git` may be a planted link: its chain is read before the kernel follows it.
  return nearestHolding('.git', 'gitMetadata', startDir, gitRoots, 'throws');
}

/**
 * Drop every memoized git root. Exported for `resetProjectRootCaches()` alone, and from no subpath:
 * a second public reset is one callers forget to call.
 */
export function resetGitRoots(): void {
  gitRoots.clear();
}
