import type { Dirent, Stats } from 'node:fs';

import picomatch from 'picomatch';

import { fsFaultOf } from '../../errors/errno-table.js';
import { classifyFsFault, type FsFaultContext } from '../../errors/fs-fault.js';
import { promised } from '../../in-order.js';
import { crawlSideOf, requireUnreadablePolicy, settleCrawlRefusal, type UnreadablePolicy } from '../../listing-refusal.js';
import { relativeEscapesRoot, toForwardSlash, safePath } from '../../path-core.js';
import { gitFindRoot } from '../git/git-root.js';
import { gitLsFiles, gitLsRecorded } from '../git/git-utils.js';
import { withGivenRoot } from '../place/root-store.js';

import { requireConfirmedAbsent } from './confirmed-absent.js';
import {
  type DirectoryRefusal,
  directoryRefusalFor,
  listingFailure,
} from './fs-utils.js';
import { edgeStatSync, followedStatSync, realpathNativeSync } from './link-following.js';
import { lstatSync, readdirSync } from './primitives.js';
import { TREE_CHANGE_RESIDUE_GLOBS } from './tree-change/staging-names.js';

export { rootListingRefusal, type DirectoryRefusal } from './fs-utils.js';
// The refusal vocabulary lives in `listing-refusal.ts` so `git-utils.ts` can
// share it without importing this module (which imports that one). Re-exported
// here because `./crawl` is where every caller of the walk already looks.
export {
  DirectoryListingRefusedError,
  onCrawlOutput,
  type RefuseListingContext,
  refusedListingMessage,
  settleCrawlRefusal,
  settleRefusal,
  type UnreadablePolicy,
} from '../../listing-refusal.js';

/**
 * Options for directory crawling
 */
export interface CrawlOptions {
  /** Base directory to start crawl */
  baseDir: string;
  /** Include patterns (glob) - default: ['**\/*'] */
  include?: string[];
  /** Exclude patterns (glob) - default: ['**\/node_modules/**', '**\/.git/**'] */
  exclude?: string[];
  /** Follow symbolic links (default: false) */
  followSymlinks?: boolean;
  /**
   * Observer for every symbolic link the WALK met and did not follow — called
   * once per link that the include/exclude patterns admit, with the path in the
   * same form a result would carry ({@link CrawlOptions.absolute}).
   *
   * An observer rather than a policy, and optional for that reason: declining a
   * link is already decided by `followSymlinks: false`, and a caller that does not
   * ask is told nothing it relied on. It exists for the caller that must not let
   * a declined link vanish without a record — the projection's filesystem extent,
   * which turns each one into a condition row.
   *
   * Walk route only, and ENFORCED: passing it without `respectGitignore: false`
   * throws. The `git ls-files` route never declines a link (see the KNOWN
   * DIVERGENCE block below), so it would have none to report.
   */
  onSymlinkNotFollowed?: (path: string) => void;
  /**
   * The trees the calling verb WRITES — its output and the staging it builds it in — or `[]`
   * for a verb that only reads: the one declaration of which side a fault is on. A fault at
   * (or a refused listing of) a directory that is, lies in, or holds one of them — the base of
   * a project a build writes into included — is the destination's; anything else is on the
   * `unreadable` policy's side (`source` when the policy degrades). Required: only the caller
   * knows.
   */
  outputs: readonly string[];
  /** Return absolute paths in results (default: true) */
  absolute?: boolean;
  /** Only return files (not directories) - default: true */
  filesOnly?: boolean;
  /**
   * Respect .gitignore files (default: true).
   *
   * When true (and the baseDir is inside a git repository) the crawl is
   * answered by `git ls-files`, which is orders of magnitude cheaper than
   * walking the tree. Setting this to false forces a full recursive walk of
   * every non-excluded directory — including build caches, nested worktrees
   * and generated output — so only pass it when you genuinely need files git
   * has been told to ignore. To pick up files git simply does not track yet,
   * use {@link CrawlOptions.includeUntracked} instead and keep the fast path.
   */
  respectGitignore?: boolean;
  /**
   * Include untracked (but not ignored) files (default: false).
   *
   * Only meaningful alongside `respectGitignore: true`, where it widens the
   * `git ls-files` query from tracked files to tracked + untracked-not-ignored.
   * This is the right knob for "the author is editing something they have not
   * committed yet"; `respectGitignore: false` is not, and costs the whole walk.
   */
  includeUntracked?: boolean;
  /**
   * Which members a caller does not open, so that what git's index says of them is enough: one that it has as an ordinary
   * file is handed on without the `lstat` that every other member gets, to refuse a link VAT will not follow. A file that
   * was replaced by a link and not staged is then handed on as it is. Asked with the path relative to the base.
   *
   * Only of a crawl that git answers with {@link CrawlOptions.includeUntracked}. Omitted, every member is looked at.
   */
  isRecordEnough?: (relativePath: string) => boolean;
  /**
   * What to do with a directory the walk could not LIST. Required, with no
   * default: see {@link UnreadablePolicy} for the two answers and why the
   * caller — not the crawler — is the one who knows which is honest here.
   *
   * A directory that VANISHED between being enumerated and being listed
   * (`ENOENT` / `ENOTDIR`) is not a refusal: it is no longer in the population
   * and is skipped without a call.
   *
   * **Both routes settle it.** The `git ls-files` route walks the working tree
   * whenever {@link CrawlOptions.includeUntracked} is set (`--others`), and a
   * directory git could not open arrives here too — read off git's stderr,
   * where it is the only trace: git exits 0 and lists fewer files. A directory
   * the `exclude` patterns drop is not reported on either route, because the
   * walk never lists one. The tracked-only listing (`includeUntracked: false`)
   * opens no directory at all — the index names every member — so it has no
   * gap to report.
   */
  unreadable: UnreadablePolicy;
}

/**
 * Glob options shared by every pattern this module compiles.
 *
 * `dot: true` is not optional. picomatch's default refuses to let `*` or `**`
 * traverse a segment beginning with a dot, so `**\/*.md` — the include pattern
 * every VAT lane defaults to — cannot see inside `.claude/`, which is Claude's
 * own home for the rules, skills, commands and agents VAT exists to validate.
 * It applies to excludes for the same reason: without it, an exclude aimed at a
 * dot-directory silently never fires. Every other picomatch call site in VAT
 * already compiles this way.
 *
 * Visibility is decided by git (or by the exclude patterns), never by whether a
 * path component happens to start with a dot.
 */
const PICOMATCH_OPTIONS = { dot: true } as const;

/**
 * The globs that can NEVER be authored content, at any depth: dependencies, git
 * internals, worktree copies of the repository, and a build's staging residue.
 *
 * A lane that crawls for authored content (`ResourceRegistry.crawl`'s default)
 * excludes only this list plus {@link BUILD_OUTPUT_GLOBS}; on the git route an
 * ignored tool-output directory is gone already, and a tracked one is content
 * the author committed.
 */
export const NEVER_CONTENT_GLOBS = Object.freeze([
  '**/node_modules/**',      // Dependencies (40K+ files), never user content
  '**/.git/**',              // Git objects, never user content
  '**/.worktrees/**',        // Git worktrees are full repo copies — never traverse
  '**/.claude/worktrees/**', // Claude Code worktrees, same reason
  ...TREE_CHANGE_RESIDUE_GLOBS, // A build's staged/parked output beside its destination — a transient copy
] as const);

/**
 * Directories named by the tool that USUALLY writes them. No lane wants the tool's
 * output, but an author can name a directory the same —
 * `references/coverage/workers-comp.md` is markdown someone wrote — so they are in
 * {@link NEVER_CRAWL_GLOBS} and not in {@link NEVER_CONTENT_GLOBS}.
 */
const TOOL_OUTPUT_NAME_GLOBS = [
  '**/coverage/**',          // Test coverage reports
  '**/.test-output/**',      // Test artifacts
  '**/.turbo/**',            // turborepo task logs + cache — see NEVER_CRAWL_GLOBS
] as const;

/**
 * Directories no VAT crawl should ever walk into. THE canonical list — any lane
 * that needs its own additions should spread this rather than restate it.
 *
 * There were three of these and they disagreed: this one omitted worktrees
 * entirely, the discovery scanner had both worktree paths but not `dist`, and
 * the repo-structure gate used bare basenames. A worktree is a FULL COPY of the
 * repository, so omitting it does not just cost time — it makes a crawl report
 * the same file two or three times under different paths, and this repo keeps its
 * worktrees at `.claude/worktrees/`, inside a dot-directory that `dot: true`
 * (see {@link PICOMATCH_OPTIONS}) deliberately makes reachable.
 *
 * `.turbo` is here rather than in {@link BUILD_OUTPUT_GLOBS}, and the placement
 * is the decision. The line between the two lists is not "who produced it" —
 * `coverage/` is tool output too — it is *does any lane exist precisely to look
 * at it*. Something does walk `dist/`; nothing walks `.turbo`, which holds
 * `turbo-<task>.log` telemetry plus, when `cacheDir` points inside it,
 * hash-keyed cache entries that are COPIES of package build output. That is the
 * `.worktrees` failure, not the `dist` one: a crawl that descends
 * into it reports the same file twice under two paths. Filing it as build
 * output would have it exactly backwards, since a lane spreading only this list
 * is by definition a lane that wants to see built output — and so is precisely
 * the lane that must not walk a cache of copies. (Turborepo is a common enough
 * monorepo layout that this is not hypothetical: every package in THIS repo has
 * a `.turbo/`.)
 *
 * Note these patterns only bite when `respectGitignore` is false; the fast
 * `git ls-files` path never sees ignored directories in the first place. For
 * `.turbo` that is the only path it could bite on — it is gitignored by every
 * turborepo setup — which is the same position `coverage/` and `.test-output/`
 * are in.
 */
export const NEVER_CRAWL_GLOBS = Object.freeze([...NEVER_CONTENT_GLOBS, ...TOOL_OUTPUT_NAME_GLOBS] as const);

/**
 * Build output — excluded by DEFAULT, but deliberately NOT part of
 * {@link NEVER_CRAWL_GLOBS}.
 *
 * The distinction is real, and collapsing it is a bug: no lane wants what
 * `NEVER_CRAWL_GLOBS` names (though an author may reuse a tool-output name — see
 * {@link NEVER_CONTENT_GLOBS}), while `dist/` is content VAT itself produced and
 * some lanes exist precisely to look at. Skill discovery CLASSIFIES what it finds
 * as source or build output, so it must walk `dist/`; a crawl for authored markdown
 * must not. Two different questions, so two lists — a lane spreads whichever ones apply.
 */
export const BUILD_OUTPUT_GLOBS = Object.freeze(['**/dist/**'] as const);

const DEFAULT_EXCLUDE: string[] = [...NEVER_CRAWL_GLOBS, ...BUILD_OUTPUT_GLOBS];

/**
 * THE include/exclude decision, compiled once — "is this base-relative path a
 * member of the crawl?"
 *
 * Extracted because it is asked from three places that must never drift: the
 * `git ls-files` branch below, the manual walk below it, and — since the
 * projection-backed lane landed — a population that arrives already enumerated
 * and still has to be narrowed to what the caller's globs admit. A lane that
 * approximated this with its own picomatch call would be measuring the corpus
 * with a different matcher than the one that ships, which is how a "clean" A/B
 * comes to compare two different questions.
 *
 * The `+ '/'` retry is the load-bearing subtlety, not a defensive extra: a
 * directory-shaped exclude like `docs/legacy/**` does not match the bare path
 * `docs/legacy`, so without it an excluded directory is admitted as a member
 * whenever a caller enumerates directories as well as files.
 *
 * @param include - Include globs, base-relative, forward-slashed
 * @param exclude - Exclude globs, same basis; an empty list excludes nothing
 * @returns A predicate over base-relative, forward-slashed paths
 */
export function crawlPathFilter(
  include: readonly string[],
  exclude: readonly string[],
): (relativePath: string) => boolean {
  const isIncluded = picomatch([...include], PICOMATCH_OPTIONS);
  const isExcluded =
    exclude.length > 0 ? picomatch([...exclude], PICOMATCH_OPTIONS) : (): boolean => false;
  return (relativePath: string): boolean => {
    const normalized = toForwardSlash(relativePath);
    return isIncluded(normalized) && !isExcluded(normalized) && !isExcluded(`${normalized}/`);
  };
}

/**
 * Crawl a directory tree and return matching files (async)
 *
 * Uses picomatch for glob pattern matching (same as Vitest)
 * Cross-platform compatible
 *
 * @param options - Crawl options
 * @returns Promise resolving to array of matching file paths
 *
 * @example
 * const files = await crawlDirectory({
 *   baseDir: '/project',
 *   include: ['**\/*.md'],
 *   exclude: ['**\/node_modules/**'],
 *   unreadable: { refuse: { root: '/project', remedy: 'Fix the permissions.', side: 'source' } },
 *   outputs: [],
 * });
 */
export function crawlDirectory(options: CrawlOptions): Promise<string[]> {
  // Not `async`: there is nothing to await. A refusal still arrives as a
  // rejection, never as a synchronous throw.
  return promised(() => crawlDirectorySync(options));
}

/**
 * Refuse a symlink observer on the `git ls-files` route.
 *
 * That route admits links as members and declines none, so the observer would
 * compile, be accepted, and never be called. Refused up front rather than only
 * when a git root happens to be found, so the contract is static.
 *
 * @param observer - The caller's `onSymlinkNotFollowed`
 * @param respectGitignore - Whether the git route may be taken
 */
function requireWalkForSymlinkObserver(observer: unknown, respectGitignore: boolean): void {
  if (observer !== undefined && respectGitignore) {
    throw new TypeError('crawlDirectory: onSymlinkNotFollowed requires respectGitignore: false — the git ls-files route declines no link');
  }
}

/**
 * Crawl a directory tree and return matching files (synchronous)
 *
 * Uses picomatch for glob pattern matching (same as Vitest)
 * Cross-platform compatible
 *
 * @param options - Crawl options
 * @returns Array of matching file paths
 *
 * @example
 * const files = crawlDirectorySync({
 *   baseDir: '/project',
 *   include: ['**\/*.md'],
 *   exclude: ['**\/node_modules/**'],
 *   unreadable: { refuse: { root: '/project', remedy: 'Fix the permissions.', side: 'source' } },
 *   outputs: [],
 * });
 */
/**
 * Refuse omitted `outputs` by name: the runtime half of a required field, for the callers the
 * type cannot reach (test files are not typechecked; a JavaScript adopter has no compiler).
 * Without it a fault on what the verb writes would be classified as its input.
 */
function requireOutputs(outputs: readonly string[] | undefined): asserts outputs is readonly string[] {
  if (outputs === undefined) {
    throw new TypeError('crawlDirectory: `outputs` is required — the trees the calling verb writes, [] for none.');
  }
}

/**
 * `stat` the crawl's base; every fault — an absent base too, as the walk's own listing of it answers — is
 * classified on the context decided only then (see `crawlDirectorySync`).
 */
function statCrawlBase(base: string, context: () => FsFaultContext): Stats {
  try {
    // The base is the operator's own input: its own link is the edge the kernel answers.
    return edgeStatSync(base);
  } catch (error: unknown) {
    throw classifyFsFault(error, context());
  }
}

/**
 * Whether a member `git ls-files` listed may be handed on. A committed symbolic link (mode 120000)
 * is read by its chain beneath the crawl's base first, as the walk's `processSymlink` reads one: a
 * chain VAT will not follow, or a probe the OS refuses, is a gap settled by `settle` and the member
 * is dropped, so no caller's `readFile` makes the kernel resolve it. A link that resolves to nothing
 * stays a member (its read reports it); a non-link costs one `lstat`.
 *
 * @param fullPath - The member, absolute
 * @param base - The crawl's base, the tree its links are read within
 * @param settle - The walk's `settleLinkFault`: settles a fault on `fullPath` under the caller's policy
 */
function gitMemberHandedOn(fullPath: string, base: string, settle: (error: unknown, link: string) => void): boolean {
  try {
    if (!lstatSync(fullPath).isSymbolicLink()) return true;
  } catch (error: unknown) {
    if (fsFaultOf(error) === undefined) throw error;
    // Absent (a tracked file deleted from the working tree), or a member whose own `lstat` is refused —
    // under a directory git already reported as unlistable: no kernel can follow what it cannot reach,
    // so it stays a member, as it always was, and its read reports it.
    return true;
  }
  try {
    followedStatSync(fullPath, base);
    return true;
  } catch (error: unknown) {
    settle(error, fullPath);
    return false;
  }
}

/** What git lists: `isKnownFile` of a member that its index has as an ordinary file, where `isRecordEnough` takes it at its word. */
function gitListingOf(
  isRecordEnough: CrawlOptions['isRecordEnough'],
  listing: Parameters<typeof gitLsFiles>[0],
): { path: string; isKnownFile: boolean }[] | null {
  if (isRecordEnough === undefined || listing.includeUntracked !== true) return gitLsFiles(listing)?.map((path) => ({ path, isKnownFile: false })) ?? null;
  return gitLsRecorded(listing)?.map(({ path, isRecordedFile }) => ({ path, isKnownFile: isRecordedFile && isRecordEnough(path) })) ?? null;
}

export function crawlDirectorySync(options: CrawlOptions): string[] {
  // The base is the root this crawl's io is classified against, opened once for the whole crawl.
  return withGivenRoot(options.baseDir, () => crawlUnderBase(options));
}

/** {@link crawlDirectorySync}'s body, inside its given root. */
function crawlUnderBase(options: CrawlOptions): string[] {
  const {
    baseDir,
    include = ['**/*'],
    exclude = DEFAULT_EXCLUDE,
    followSymlinks = false,
    absolute = true,
    filesOnly = true,
    respectGitignore = true,
    includeUntracked = false,
    unreadable,
    onSymlinkNotFollowed,
    isRecordEnough,
    outputs,
  } = options;
  requireUnreadablePolicy(unreadable, 'crawlDirectory');
  requireOutputs(outputs);
  requireWalkForSymlinkObserver(onSymlinkNotFollowed, respectGitignore);

  const picoOptions = PICOMATCH_OPTIONS;

  // Resolve base directory to absolute path
  const resolvedBaseDir = safePath.resolve(baseDir);

  // Compiled once, ahead of the route choice, because BOTH routes ask it: the
  // walk before it lists a directory, the git route before it reports one git
  // could not list. One matcher is what keeps "is this directory excluded?"
  // answered the same way on both sides of the fork.
  const isExcluded = exclude.length > 0 ? picomatch(exclude, picoOptions) : (): boolean => false;

  /**
   * Check if a path should be excluded based on patterns
   */
  function shouldExclude(normalizedPath: string): boolean {
    // Check explicit exclude patterns
    return isExcluded(normalizedPath) || isExcluded(normalizedPath + '/');
  }

  /**
   * A refused listing surfaces under the caller's policy — thrown, or handed
   * over. Never a silent skip, on either route.
   */
  function raiseRefusal(refusal: DirectoryRefusal): void {
    settleCrawlRefusal(unreadable, refusal, outputs);
  }

  // A refusal at the base is the destination's when the base is on what the verb writes, else
  // the input's — the tree this crawl reads, whose content decides what is in it.
  // Decided only once a fault needs it: deciding resolves paths, which a crawl that meets no fault never pays for.
  const crawlBase = (): FsFaultContext => ({ side: crawlSideOf(resolvedBaseDir, outputs, unreadable), origin: 'content', action: `crawl ${resolvedBaseDir}`, path: resolvedBaseDir });

  // Ensure base directory exists and is actually a directory
  const baseStat = statCrawlBase(resolvedBaseDir, crawlBase);
  if (!baseStat.isDirectory()) {
    throw new Error(`Base path is not a directory: ${resolvedBaseDir}`);
  }

  // Try using git ls-files for performance when in a git repo
  if (respectGitignore) {
    const gitRoot = gitFindRoot(resolvedBaseDir);
    if (gitRoot) {
      // Use git ls-files - much faster and authoritative
      // Don't pass patterns to git - glob patterns don't work as git pathspecs
      // Get all tracked files, then filter using glob patterns below
      const gitFiles = gitListingOf(isRecordEnough, {
        cwd: resolvedBaseDir,
        includeUntracked,
        // The SAME decision the walk makes, in the same order: a directory
        // outside this crawl's base or dropped by `exclude` is never listed by
        // the walk, so a refusal on it is not this crawl's gap; anything else
        // is, and goes where the walk's would go.
        // `degrade` from git's side only: the refusal is filtered to this
        // crawl's territory and then settled under the CALLER's policy, which
        // may well be `refuse`.
        unreadable: {
          degrade: (refusal) => {
            // Strictly beneath the base: a repository is often an ancestor of
            // the crawl, and git names every refusal in the whole worktree.
            const belowBase = safePath.relative(resolvedBaseDir, refusal.directory);
            if (belowBase === '' || relativeEscapesRoot(belowBase) || shouldExclude(belowBase)) return;
            raiseRefusal(refusal);
          },
        },
      });

      if (gitFiles !== null) {
        // ⚠️ KNOWN DIVERGENCE: this branch ignores `followSymlinks`.
        //
        // `git ls-files` returns symlinks as mode-120000 entries like any other
        // path, and nothing below filters them out — whereas the manual walk
        // (see `processSymlink`) returns early unless `followSymlinks` is set.
        // So the SAME tree with the SAME options has a different population
        // depending only on whether a `.git` exists above it.
        //
        // A committed dangling `*.md` symlink returned from here no longer
        // terminates the command: `ResourceRegistry.addResources` records the
        // read failure and reports it as RESOURCE_UNREADABLE. The population
        // divergence itself is still live.
        //
        // Pinned (as today's behaviour, deliberately) by
        // packages/cli/test/integration/enumeration-symlink-divergence.integration.test.ts.
        // Making the two routes agree changes enumeration on real corpora — in
        // one of two opposite directions, since excluding symlinks here drops
        // committed content while including them in the walk grows the off-git
        // population — so it is a product decision with its own changelog
        // entry, not a drive-by fix here.
        //
        // Git ls-files succeeded - filter using glob patterns
        const isMember = crawlPathFilter(include, exclude);

        return gitFiles
          .filter(({ path }) => isMember(path))
          .filter(({ path, isKnownFile }) => isKnownFile || gitMemberHandedOn(safePath.resolve(resolvedBaseDir, path), resolvedBaseDir, settleLinkFault))
          // git ls-files returns paths relative to cwd
          .map(({ path }) => (absolute ? safePath.resolve(resolvedBaseDir, path) : path));
      }
      // Git ls-files failed - fall through to manual crawling
    }
  }

  // Fall back to manual directory crawling (not in git repo or git ls-files failed)
  // Compile glob patterns using picomatch
  const isIncluded = picomatch(include, picoOptions);

  const results: string[] = [];

  /**
   * Real paths of directories already walked, maintained ONLY when following
   * symlinks — it is what makes a directory symlink safe to traverse.
   *
   * A symlinked directory can be re-entered without limit (`a/loop -> a`) and
   * can be reached under two names (`alias-one -> real`, `alias-two -> real`).
   * Both enumerate one blob many times under distinct paths, so each row gets
   * its own generated id and its own bundle entry. The loop terminated before
   * this guard existed, but only because the kernel eventually refuses to
   * resolve further symlinks — a limit that is 32 on macOS and 40 on Linux, so
   * the POPULATION depended on the operating system, and the walk ended inside
   * `processSymlink`'s catch for BROKEN links, which reported nothing.
   *
   * Left empty when `followSymlinks` is false: without symlink traversal a
   * directory cannot be reached twice, so the default path pays no `realpath`.
   */
  const visitedRealDirs = new Set<string>();

  /**
   * Add a path to results if it matches include patterns
   */
  function addToResults(normalizedPath: string, fullPath: string, relativePath: string): void {
    if (isIncluded(normalizedPath)) {
      results.push(absolute ? fullPath : relativePath);
    }
  }

  /**
   * What a failed `readdirSync` / `statSync` means for the walk.
   *
   * Absence (`ENOENT` / `ENOTDIR`) is believed only when the parent's listing
   * agrees ({@link vanished}): an entry that vanished between being enumerated by
   * its parent and being asked about itself is not in the population, nothing to
   * report; one the parent still names was refused, and is a GAP like any other.
   * The BASE has no parent listing: it was just found to exist, so its absence is
   * a classified source fault, never an empty population. Anything else is a
   * refusal, and a refusal is a GAP: handed to the caller if it asked, thrown
   * otherwise. Never a silent `return` — that is the shorter list this walk used
   * to hand back.
   *
   * @param error - What the filesystem threw
   * @param target - The directory (or link) it was asked about
   * @returns True when the entry is simply gone and the walk should move on
   */
  function reportOrSkip(error: unknown, target: string): boolean {
    const listing = listingFailure(error);
    if (listing.outcome === 'absent' && target === resolvedBaseDir) throw classifyFsFault(error, crawlBase());
    if (listing.outcome === 'absent') return vanished(error, target);
    if (listing.outcome === 'unreadable') raiseRefusal(directoryRefusalFor(listing, target));
    return false;
  }

  /**
   * Settle a symbolic link whose chain could not be followed — a probe the OS refused, or a chain VAT
   * will not hand the kernel — on either route. A link is not a directory, so under `refuse` it is the
   * classified fault on the link itself (its side from the crawl's one rule), never a "listing
   * refused" for a path that was never listed; under `degrade` it is the gap the caller records.
   *
   * @param error - What following the link threw
   * @param link - The link, absolute
   */
  function settleLinkFault(error: unknown, link: string): void {
    if ('refuse' in unreadable) {
      throw classifyFsFault(error, { side: crawlSideOf(link, outputs, unreadable), origin: 'content', action: 'follow the symbolic link', path: link });
    }
    reportOrSkip(error, link);
  }

  /**
   * Whether `target`, whose probe answered absent, really is gone: the parent's
   * listing is the second witness (`requireConfirmedAbsent`). A link the parent
   * names is gone when its target is (the probe followed it). An entry the parent
   * still names — or a parent that will not list — is a refused listing,
   * raised under the caller's policy like any other gap.
   */
  function vanished(error: unknown, target: string): boolean {
    try {
      requireConfirmedAbsent(target, error, { origin: 'content', action: `crawl ${target}` }, { follows: true, sideOf: (refused) => crawlSideOf(refused, outputs, unreadable) });
      return true;
    } catch (error_: unknown) {
      const facts = fsFaultOf(error_);
      if (facts === undefined) throw error_;
      raiseRefusal(directoryRefusalFor({ outcome: 'unreadable', code: facts.errno }, facts.path ?? target));
      return false;
    }
  }

  /**
   * Record a directory as walked, reporting whether it had already been seen.
   *
   * Identity is `realpathSync.native`, not the traversal path: two names for
   * one directory must collide here or the alias is enumerated twice. A
   * directory whose real path cannot be read is not descended into — refusing
   * to walk something we cannot identify is the safe side of a guard whose
   * whole job is bounding traversal — but it is NOT silently "already walked":
   * a directory that vanished is skipped like any other absence, and one the
   * OS refused to canonicalise is a gap, surfaced under the caller's policy
   * exactly as a refused listing is (see `reportOrSkip`).
   *
   * @param dir - Directory about to be walked
   * @returns True when this directory must not be walked (seen before, gone, or refused)
   */
  function alreadyWalked(dir: string): boolean {
    let realPath: string;
    try {
      // The one native fallback rule (`realpathNativeSync`): a volume that cannot answer a
      // final-path query is asked of the JS walk rather than reported as a refused directory.
      realPath = realpathNativeSync(dir, resolvedBaseDir);
    } catch (error) {
      reportOrSkip(error, dir);
      return true;
    }

    if (visitedRealDirs.has(realPath)) {
      return true;
    }
    visitedRealDirs.add(realPath);
    return false;
  }

  /**
   * Process a symbolic link entry
   */
  function processSymlink(fullPath: string, normalizedPath: string, relativePath: string): void {
    if (!followSymlinks) {
      if (onSymlinkNotFollowed !== undefined && isIncluded(normalizedPath)) {
        onSymlinkNotFollowed(absolute ? fullPath : relativePath);
      }
      return;
    }

    // Resolve symlink and check if it's a directory or file: its chain is read beneath the base
    // first, so the kernel never follows a text VAT has not read.
    let targetStat: Stats | undefined;
    try {
      targetStat = followedStatSync(fullPath, resolvedBaseDir);
    } catch (error) {
      // A target the OS refused to stat, or a chain VAT will not follow: the link's own fault.
      settleLinkFault(error, fullPath);
      return;
    }
    // A broken symlink (or a cycle) is absence and is skipped.
    if (targetStat === undefined) return;

    if (targetStat.isDirectory()) {
      walkDirectory(fullPath);
    } else if (targetStat.isFile()) {
      addToResults(normalizedPath, fullPath, relativePath);
    }
  }

  /**
   * Process a directory entry
   */
  function processDirectory(fullPath: string, normalizedPath: string, relativePath: string): void {
    // Recurse into subdirectory
    walkDirectory(fullPath);

    // Add directory to results if not filesOnly
    if (!filesOnly) {
      addToResults(normalizedPath, fullPath, relativePath);
    }
  }

  /**
   * Process a file entry
   */
  function processFile(normalizedPath: string, fullPath: string, relativePath: string): void {
    addToResults(normalizedPath, fullPath, relativePath);
  }

  /**
   * Recursively walk directory tree
   */
  function walkDirectory(currentDir: string): void {
    if (followSymlinks && alreadyWalked(currentDir)) {
      return;
    }

    let entries: Dirent[];

    try {
      entries = readdirSync(currentDir, { withFileTypes: true });
    } catch (error) {
      // 🚨 Not a silent skip. A directory that refused to be listed is a gap in
      // the population this walk defines — see `reportOrSkip`.
      reportOrSkip(error, currentDir);
      return;
    }

    // Two passes, not one: `readdirSync` order is filesystem-defined (see
    // the comment on `alreadyWalked`), and both a real directory and a
    // symlink alias pointing at it go through the same `alreadyWalked` gate,
    // keyed only on realpath. Whichever spelling is dispatched FIRST claims
    // that realpath in `visitedRealDirs`, and the second is then skipped as
    // "already walked" — so if the alias happened to sort first, the
    // directory's contents would be recorded under the alias's name and the
    // real directory would be skipped entirely. Walking every non-symlink
    // entry to completion before any symlink entry guarantees a real
    // directory always claims its own realpath first; an alias reaching the
    // same realpath afterward is correctly skipped by `alreadyWalked`. Only
    // the ORDER of dispatch changes here — per-entry logic is unchanged.
    const symlinkEntries: Dirent[] = [];

    for (const entry of entries) {
      const fullPath = safePath.join(currentDir, entry.name);
      const relativePath = safePath.relative(resolvedBaseDir, fullPath);
      const normalizedPath = toForwardSlash(relativePath);

      // Skip excluded paths
      if (shouldExclude(normalizedPath)) {
        continue;
      }

      // Defer symlinks to the second pass; dispatch everything else now.
      if (entry.isSymbolicLink()) {
        symlinkEntries.push(entry);
      } else if (entry.isDirectory()) {
        processDirectory(fullPath, normalizedPath, relativePath);
      } else if (entry.isFile()) {
        processFile(normalizedPath, fullPath, relativePath);
      }
    }

    for (const entry of symlinkEntries) {
      const fullPath = safePath.join(currentDir, entry.name);
      const relativePath = safePath.relative(resolvedBaseDir, fullPath);
      const normalizedPath = toForwardSlash(relativePath);
      processSymlink(fullPath, normalizedPath, relativePath);
    }
  }

  // Start recursive walk from base directory
  walkDirectory(resolvedBaseDir);

  return results;
}
