/**
 * The one git-root finder and its memo, in a leaf module.
 *
 * `project-utils.ts` asks it for the second half of `findProjectRoot` and resets it. From
 * `git-utils.ts` that import would drag `which` and `node:child_process` into the `./io` entry,
 * which exists precisely so root discovery costs no third-party packages to reach.
 */

import { dirname, parse } from 'node:path';

import { linkResolutionFault } from '../../errors/fs-fault.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { realpathNativeSync } from '../fs/link-following.js';
import { nearestHolding, type NearestHolder } from '../fs/nearest-holding.js';
import { isWithinUnder } from '../fs/tree-change/link-chain.js';

/** Which git root governs each real directory a walk has climbed through. */
const gitRoots: NearestHolder = new Map();

/** Where each folder asked about really is. */
const realFolders = new Map<string, string>();

/** Where each folder on the way to a path really is, with no link followed to a network path. */
const passedFolders = new Map<string, string>();

/** The repository a folder is in: where it really is, and as the path that was asked about spells it. */
interface Repository {
  readonly real: string;
  readonly spelled: string;
}

/** The repository each folder asked about is in. */
const repositories = new Map<string, Repository | null>();

/**
 * The folder git is asked in and about: `folder` with every link on the way followed. Git resolves the folder it runs in
 * and refuses a path that goes by a link from outside, so every question is asked by this spelling.
 *
 * A folder the OS will not resolve, or that is not there, is itself under its nearest real parent.
 *
 * @param folder - The folder, as anybody spells it
 */
export function gitFolderOf(folder: string): string {
  const spelled = safePath.resolve(folder);
  // Named by the caller, so it is its own root.
  return realIn(realFolders, spelled, spelled, gitFolderOf);
}

/**
 * {@link gitFolderOf} for a name a crawled tree may have made: every link on the way is read before the kernel follows it.
 * A project the user opened on a network path is known by then, as the folder git was asked about.
 */
function passedFolder(spelled: string): string {
  return realFolders.get(spelled) ?? realIn(passedFolders, spelled, parse(spelled).root, passedFolder);
}

function realIn(known: Map<string, string>, spelled: string, within: string, realOf: (folder: string) => string): string {
  let real = known.get(spelled);
  if (real === undefined) {
    try {
      real = toForwardSlash(realpathNativeSync(spelled, within));
    } catch (error) {
      linkResolutionFault(error);
      const parent = toForwardSlash(dirname(spelled));
      real = parent === spelled ? spelled : safePath.join(realOf(parent), spelled.slice(parent.length));
    }
    known.set(spelled, real);
  }
  return real;
}

/**
 * `path` as git is asked about it: under `realFolder`, where it is reached through a link that leads there from outside.
 * A link beneath `realFolder` is kept: it is git's own content, and what it leads to is another path.
 *
 * @param path - Absolute, as anybody spells it
 * @param realFolder - What {@link gitFolderOf} gave
 */
export function gitPathIn(path: string, realFolder: string): string {
  const spelled = safePath.resolve(path);
  if (isWithinUnder(spelled, realFolder, 'posix')) return spelled;
  const entry = entryTo(spelled, realFolder);
  return entry === undefined ? spelled : safePath.join(passedFolder(entry), spelled.slice(entry.length));
}

/** The outermost folder on the way to `spelled` that lies in `realFolder`: what is below it is that folder's own. */
function entryTo(spelled: string, realFolder: string): string | undefined {
  const above: string[] = [];
  for (let at = spelled; at !== above[0]; at = toForwardSlash(dirname(at))) above.unshift(at);
  return above.find((folder) => isWithinUnder(passedFolder(folder), realFolder, 'posix'));
}

function findRepository(spelled: string): Repository | null {
  const folder = gitFolderOf(spelled);
  // Climbed from inside a crawled tree (a skill directory an audit found, a plugin install's
  // source), so `.git` may be a planted link: its chain is read before the kernel follows it.
  const real = nearestHolding('.git', 'gitMetadata', folder, gitRoots);
  if (real === null) return null;
  const below = folder.slice(real.length);
  const top = spelled.endsWith(below) ? spelled.slice(0, spelled.length - below.length) : real;
  return { real, spelled: folder === spelled || gitFolderOf(top) !== real ? real : top };
}

/** The real path of the repository `folder` is in, or null: {@link gitFindRoot}, for a caller that asks git about it. */
export function gitRepositoryOf(folder: string): Repository | null {
  const spelled = safePath.resolve(folder);
  let found = repositories.get(spelled);
  if (found === undefined) {
    found = findRepository(spelled);
    repositories.set(spelled, found);
  }
  return found;
}

/**
 * Find the git repository root of the given directory: the nearest that holds `.git`, from where the directory really is.
 *
 * That is git's own answer for a directory reached through a link, whose path as spelled may pass no repository, or
 * another one. The root is spelled as `startDir` spells it where `startDir` passes through it, and by its real path where
 * it does not (a link to a folder below the repository's top), so a path under `startDir` need not lie under the answer
 * as text. Everything that asks git about a path takes either spelling ({@link gitPathIn}).
 *
 * The filesystem root is examined like any other directory, as git's own discovery does.
 *
 * Memoized module-wide, for every directory a walk climbs and not just for `startDir`: the
 * redundancy this removes is overlapping walks from *different* start directories (on one `vat
 * audit` the `.git` probe fired 89 times over 21 directories).
 *
 * The memo therefore does NOT see a `.git` directory or a link created or removed after
 * the fact. Anything that mutates repositories in-process (tests; a host that
 * re-enters a command) must call `resetProjectRootCaches()`, which clears this
 * memo along with the config one.
 *
 * @param startDir - Directory to start searching from
 * @returns Path to git root, or null if not in a git repository
 */
export function gitFindRoot(startDir: string): string | null {
  return gitRepositoryOf(startDir)?.spelled ?? null;
}

/**
 * The project a repository makes of the folders on the way to `startDir`, for paths compared as text: the nearest that
 * holds `.git`, else, through a link to a folder below the repository's top, the folder that link names.
 *
 * @param startDir - Directory to start searching from
 * @returns A folder `startDir` lies in as spelled, or null if not in a git repository
 */
export function gitProjectFolder(startDir: string): string | null {
  const spelled = safePath.resolve(startDir);
  const passed = nearestHolding('.git', 'gitMetadata', spelled, gitRoots);
  if (passed !== null) return passed;
  const repository = gitRepositoryOf(spelled);
  return repository === null ? null : entryTo(spelled, repository.real) ?? null;
}

/** What is known of a repository elsewhere, dropped with its root. */
const dependents: { clear(): void }[] = [];

/** Have {@link resetGitRoots} clear these too: what a caller read of the repositories the roots here name. */
export function clearedWithGitRoots(...known: readonly { clear(): void }[]): void {
  for (const each of known) dependents.push(each);
}

/**
 * Drop every memoized git root. Exported for `resetProjectRootCaches()` alone, and from no subpath:
 * a second public reset is one callers forget to call.
 */
export function resetGitRoots(): void {
  gitRoots.clear();
  realFolders.clear();
  passedFolders.clear();
  repositories.clear();
  for (const known of dependents) known.clear();
}
