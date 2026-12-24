/**
 * Git tracking cache for efficient git-ignore checking.
 *
 * Problem: Calling git check-ignore on every file is expensive (spawns process each time).
 * Solution: Cache results and pre-populate with git ls-files (tracked + untracked non-ignored).
 */

import { dirname } from 'node:path';

import {
  CRAWL_SHARED_GIT_TRACKER_ID,
  crawlTimingStart,
  recordSharedPass,
} from '../../crawl-timing.js';
import { linkResolutionFault } from '../../errors/fs-fault.js';
import { promised } from '../../in-order.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { followedKindSync } from '../fs/link-following.js';
import { isWithinUnder } from '../fs/tree-change/link-chain.js';

import { peekGitTreeSnapshot } from './git-snapshot.js';
import { gitLsFiles, isGitIgnored } from './git-utils.js';


/**
 * Options for {@link GitTracker.initialize}.
 */
export interface GitTrackerInitOptions {
  /**
   * When true (default), pre-populate the "active set" from
   * `git ls-files --cached --others --exclude-standard`, which returns all
   * tracked + untracked-but-not-gitignored files. This enables O(1) bulk
   * `isIgnoredByActiveSet` lookups without spawning `git check-ignore` per
   * path.
   *
   * When false, only tracked files are pre-populated (legacy v0.1.31 behavior).
   * Use this only when you know the caller will still rely on
   * {@link GitTracker.isIgnored}'s cache-miss fallback and untracked
   * non-ignored files are rare.
   */
  includeUntracked?: boolean;
}

/**
 * Git tracking cache service.
 *
 * Provides efficient git-ignore checking with caching and pre-population from git ls-files.
 *
 * Bulk callers (directory walkers that process hundreds+ of paths) should
 * prefer {@link isIgnoredByActiveSet} and {@link hasActiveDescendant} — both
 * answer in O(1) against the pre-populated active set and never spawn a git
 * subprocess for paths inside the project root.
 *
 * One-off callers (e.g. link validators that only check a handful of paths)
 * can use {@link isIgnored}, which falls back to `git check-ignore` on cache
 * miss.
 *
 * @example
 * ```typescript
 * const tracker = new GitTracker('/project');
 * await tracker.initialize(); // defaults to includeUntracked: true
 *
 * // Bulk path: O(1) lookup against pre-populated active set
 * if (!tracker.isIgnoredByActiveSet('/project/docs/file.md')) { ... }
 *
 * // One-off path: may spawn `git check-ignore` on miss
 * if (!tracker.isIgnored('/project/docs/file.md')) { ... }
 * ```
 */
export class GitTracker {
  private readonly projectRoot: string;
  private readonly normalizedProjectRoot: string;
  private readonly cache: Map<string, boolean> = new Map();
  /** Absolute paths of all files known to be NOT ignored (tracked + untracked non-ignored). */
  private readonly activeSet: Set<string> = new Set();
  /** Absolute paths of every directory that contains at least one active-set file. */
  private readonly activeAncestors: Set<string> = new Set();
  /**
   * Lowercased absolute path → the root-relative path spelled the way git
   * spelled it. Built from the very same `git ls-files` output `activeSet`
   * comes from, so it costs one extra `Map` and no extra git invocation.
   */
  private readonly indexPaths: Map<string, string> = new Map();
  /**
   * Each directory above a listed path, by its folded root-relative spelling: the one spelling git
   * uses for it, or `null` where git holds two that fold alike. Built on the first
   * {@link indexDirectoryFor}.
   */
  private directorySpellings: Map<string, string | null> | undefined;
  /** Whether the active set is a snapshot's, so every path in it is on the disk; `ls-files --cached` also names files deleted since. */
  private listedFromSnapshot = false;
  /**
   * Absolute, forward-slashed directories the active-set listing could not
   * OPEN, so nothing beneath them is in the set — read off `git ls-files
   * --others`' stderr through the listing's `unreadable` policy (`degrade`).
   *
   * 🚨 Beneath one of these the active set has no opinion. Its rule is "absent
   * from the set and present on disk ⇒ ignored", and that rule is sound only
   * where the listing LOOKED: an untracked, non-ignored file under a `--x`
   * directory is absent because git could not read the directory, not because
   * a pattern excludes it, and `git check-ignore` — which answers from the
   * patterns and needs no listing — says so. Before this was recorded the
   * tracker called such a file gitignored, silently, and every consumer of
   * that answer (the leak judge, the link-graph walker, audit's distributed
   * lane) was one refused `opendir` from a wrong verdict.
   *
   * The directory ITSELF is non-ignored by construction — git opened it
   * precisely because no pattern excluded it — so it and its ancestors are
   * entered into {@link activeAncestors}: a walker must not prune what the
   * listing could not see into.
   */
  private readonly unlistableDirectories: string[] = [];
  private initialized = false;
  private activeSetPopulated = false;
  /** Whether `git ls-files` actually answered during {@link initialize}. */
  private gitAnswered = false;

  constructor(projectRoot: string) {
    this.projectRoot = projectRoot;
    this.normalizedProjectRoot = safePath.resolve(projectRoot);
  }

  /**
   * Initialize the tracker by pre-populating cache from git ls-files.
   *
   * With `includeUntracked: true` (default), the tracker builds an "active set"
   * of all files that are NOT gitignored (tracked + untracked-not-ignored).
   * This lets {@link isIgnoredByActiveSet} answer in O(1) without spawning
   * `git check-ignore` per file.
   *
   * With `includeUntracked: false`, only tracked files are pre-populated.
   * Untracked non-ignored files will miss the cache and fall through to
   * `git check-ignore` via {@link isIgnored}.
   *
   * ## This is the one bracket in the crawl-timing seam's `shared` stratum
   *
   * The `git ls-files` spawn below is preparation BOTH crawlers consume and
   * NEITHER owns — the incumbent link walk and the projection's contributors are
   * each handed a tracker by their caller — so it is charged to
   * {@link CRAWL_SHARED_GIT_TRACKER_ID}, in a stratum belonging to no arm.
   *
   * The bracket is here, inside the class, and not at the six sites that build a
   * tracker, for the reason `crawl-timing.ts` gives about `ResourceRegistry`: six
   * copies are six chances to disagree, and a seventh site added later would
   * silently go uncharged. Here, every caller is covered by construction — which
   * includes `@vibe-agent-toolkit/discovery`, a package that could not have filed
   * a row from its own call site at all, since it depends on `utils` alone.
   *
   * The early return above is deliberately OUTSIDE it: a re-entrant call does no
   * work, and charging it would inflate `calls` with questions rather than
   * spawns.
   */
  initialize(options?: GitTrackerInitOptions): Promise<void> {
    // Promise-shaped for its callers, synchronous underneath (`gitLsFiles` is a
    // sync spawn); a failure is a rejection, never a synchronous throw.
    return promised(() => this.initializeNow(options));
  }

  /** The synchronous body of {@link initialize}. */
  private initializeNow(options?: GitTrackerInitOptions): void {
    if (this.initialized) {
      return;
    }

    const startedAt = crawlTimingStart();
    const includeUntracked = options?.includeUntracked ?? true;

    const snapshotFiles = this.activePathsFromOpenSnapshot(includeUntracked);
    this.listedFromSnapshot = snapshotFiles !== null;
    const files = snapshotFiles ?? gitLsFiles({
      cwd: this.projectRoot,
      ...(includeUntracked ? { includeUntracked: true } : {}),
      // Degrade, and RECORD: a directory git could not open is a shorter list
      // nothing can tell from a complete one — see {@link unlistableDirectories}
      // for how the tracker keeps that gap honest. Only the untracked listing
      // walks the tree, so the tracked-only one never calls this.
      unreadable: {
        degrade: (refusal) => {
          this.unlistableDirectories.push(refusal.directory);
        },
      },
    });

    if (files !== null) {
      for (const relativePath of files) {
        const absolutePath = safePath.resolve(this.projectRoot, relativePath);
        this.cache.set(absolutePath, false); // false = not ignored
        this.activeSet.add(absolutePath);
        this.indexPaths.set(absolutePath.toLowerCase(), toForwardSlash(relativePath));
      }
      this.populateAncestorSet();
    }

    this.gitAnswered = files !== null;
    this.activeSetPopulated = includeUntracked && files !== null;
    this.initialized = true;
    // After the state above is settled, so a throw from the seam could never
    // leave a half-initialized tracker; and charged even when git did not answer,
    // because a failed `git ls-files` still spawned a process and still cost the
    // command the time it took to fail.
    recordSharedPass(CRAWL_SHARED_GIT_TRACKER_ID, startedAt);
  }

  /**
   * The active set read off a snapshot this process has ALREADY taken — or
   * `null` to say "ask git yourself".
   *
   * ## Why this is the same question, not a similar one
   *
   * `git ls-files --cached --others --exclude-standard` returns
   * `tracked ∪ (untracked ∧ ¬ignored)`. A snapshot is `git add --all` **without**
   * `--force` staged into a throwaway index, whose membership is that same set
   * by construction — the exclusion of ignored paths is `--force`'s absence in
   * both cases. So where a snapshot is already in hand, the spawn this method
   * replaces would re-derive a set the process is already holding.
   *
   * It is deliberately a PEEK ({@link peekGitTreeSnapshot}) and never a take: a
   * snapshot costs a `git add --all`, so causing one to avoid an `ls-files`
   * would be a large loss dressed as a saving. On the incumbent walk no snapshot
   * is ever taken, the peek misses, and this tracker spawns exactly as it always
   * has.
   *
   * ## The one divergence, and why it is an improvement
   *
   * `--cached` reads the REAL index, so a tracked file deleted from the working
   * tree is still listed. `git add --all` stages that deletion, so the snapshot
   * omits it. The set is therefore not identical — it is the same set minus
   * paths that do not exist, which is what {@link isIgnoredByActiveSet} already
   * documents the active set to be ("it can only ever contain paths that
   * EXIST"). The snapshot-sourced set honours that sentence more exactly than
   * the spawn does.
   *
   * @param includeUntracked - The caller's requested membership
   * @returns Root-relative paths in `git ls-files` shape, or `null` when no
   *   snapshot is available or the request is one a snapshot cannot answer
   */
  private activePathsFromOpenSnapshot(includeUntracked: boolean): string[] | null {
    // A snapshot cannot express the tracked-ONLY set: `add --all` stages
    // untracked-not-ignored files too, and nothing in the result marks which
    // entries were already tracked. Declining is the only correct answer.
    if (!includeUntracked) return null;

    const snapshot = peekGitTreeSnapshot(this.projectRoot);
    if (snapshot === undefined) return null;

    const relativePaths: string[] = [];
    for (const entry of snapshot.entries) {
      // A snapshot covers the whole REPOSITORY, which may be an ancestor of this
      // tracker's root — `git ls-files` run at that root scopes its listing to
      // it, so anything above is not this tracker's business and must not enter
      // the active set. Everything below is kept verbatim, symlinks and
      // submodule gitlinks included, because `--cached` lists those too.
      const relativePath = toForwardSlash(safePath.relative(this.normalizedProjectRoot, entry.absolutePath));
      // A leading `..` SEGMENT, not a `../` prefix: compared as a path segment,
      // a file legitimately named `..hidden` is kept rather than silently
      // dropped as if it were an escape.
      if (relativePath.length === 0 || relativePath.split('/')[0] === '..') {
        continue;
      }
      relativePaths.push(relativePath);
    }

    return relativePaths;
  }

  /**
   * Did git actually answer, or is this tracker an empty shell?
   *
   * `gitLsFiles` returns `null` for every way asking can fail — no `git` on
   * `PATH`, a corrupt `.git`, an unreadable `.git`, a non-repository cwd — and
   * that `null` is otherwise indistinguishable here from "git answered, and the
   * repository is empty": both leave the active set with zero entries, after
   * which {@link isIgnoredByActiveSet} reports every path as NOT ignored.
   *
   * For a walker that is fine — unfiltered is the safe default. For a caller that
   * INFERS something from "not ignored" (provenance, publication, leakage) it is
   * not: the inference silently becomes a fixed answer. Such callers must ask
   * this first and treat `false` as "no answer available", never as a verdict.
   */
  isUsable(): boolean {
    return this.gitAnswered;
  }

  /**
   * The names {@link initialize} listed: every tracked and untracked-not-ignored
   * path under the root, absolute and forward-slashed. Names only — git listed
   * them without reading or hashing a file, and nothing here stats one. A tracked
   * file deleted from the working tree is still named; a submodule or nested
   * repository is one name, and the files inside it are not in the set (so the
   * set calls them ignored).
   *
   * ⚠️ Not a witness to the directories git could not open: initialized from an
   * open snapshot, the tracker asked git nothing, so a caller that must refuse
   * an unlistable directory asks git itself.
   *
   * @returns The names, or `null` when there are none to give: git did not
   *   answer, or the tracker was initialized without untracked files
   */
  listing(): readonly string[] | null {
    if (!this.activeSetPopulated) return null;
    return [...this.activeSet];
  }

  /**
   * Walk up from each active-set file's directory and record every ancestor up to projectRoot.
   *
   * `activeSet` keys are forward-slash (via `safePath.resolve`) but `node:path.dirname`
   * returns backslashes on Windows. Wrap every `dirname()` result with `toForwardSlash()`
   * so the `activeAncestors` set uses the same key shape as `activeSet` — otherwise every
   * `hasActiveDescendant` / `isIgnoredByActiveSet` ancestor lookup misses on Windows.
   */
  private populateAncestorSet(): void {
    for (const absolutePath of this.activeSet) {
      this.recordAncestorsFrom(toForwardSlash(dirname(absolutePath)));
    }
    // A directory the listing could not open is itself non-ignored (git opened
    // it because no pattern excluded it) and may hold active files nobody could
    // list — so it counts as an ancestor from ITSELF down, not from its parent.
    for (const directory of this.unlistableDirectories) {
      this.recordAncestorsFrom(directory);
    }

    // projectRoot itself is always an implicit ancestor of everything under it.
    this.activeAncestors.add(this.normalizedProjectRoot);
  }

  /**
   * Record `start` and every directory above it up to (not including) the
   * project root as active ancestors, stopping at the first one already known
   * — everything above it necessarily is too.
   *
   * @param start - Forward-slashed absolute directory to begin at
   */
  private recordAncestorsFrom(start: string): void {
    const root = this.normalizedProjectRoot;
    let current = start;

    while (current !== root && current.length > root.length) {
      if (this.activeAncestors.has(current)) {
        break;
      }
      this.activeAncestors.add(current);
      const parent = toForwardSlash(dirname(current));
      if (parent === current) {
        break;
      }
      current = parent;
    }
  }

  /**
   * Whether the active set can say anything about a path: it cannot beneath a
   * directory the listing was refused — see {@link unlistableDirectories}.
   *
   * @param normalizedAbsolutePath - Forward-slashed absolute path
   * @returns True when the path lies strictly beneath a refused directory
   */
  private beneathUnlistable(normalizedAbsolutePath: string): boolean {
    return this.unlistableDirectories.some((directory) => normalizedAbsolutePath !== directory && isWithinUnder(normalizedAbsolutePath, directory, 'posix'));
  }

  /**
   * Returns true if the given absolute path IS an active-set file OR is an
   * ancestor directory of at least one active-set file.
   *
   * Used by walkers to decide whether descending into a directory is worth
   * the cost: an ignored directory with no active descendants can be skipped
   * outright. Requires {@link initialize} with `includeUntracked: true`
   * (the default); returns `true` for any path otherwise, to preserve the
   * legacy behavior where walkers descended unconditionally.
   *
   * @param absolutePath - Absolute path to check (file or directory)
   */
  hasActiveDescendant(absolutePath: string): boolean {
    if (!this.activeSetPopulated) {
      return true;
    }
    const normalized = safePath.resolve(absolutePath);
    // Beneath a refused directory nothing was listed, so "no active descendant"
    // would be a claim the listing never earned.
    return this.activeSet.has(normalized) || this.activeAncestors.has(normalized) || this.beneathUnlistable(normalized);
  }

  /**
   * Fast O(1) ignore check against the pre-populated active set.
   *
   * For paths INSIDE the project root **that exist on disk**, membership in the
   * active set is authoritative: such a path is ignored iff it is not in the
   * active set AND not an ancestor of any active-set path. No `git
   * check-ignore` spawn. The one exception is a path beneath a directory the
   * listing could not OPEN — see {@link unlistableDirectories} — where absence
   * says nothing and the question goes to `git check-ignore`.
   *
   * The existence qualifier is load-bearing, not a caveat. The active set is
   * built from `git ls-files`, so it can only ever contain paths that EXIST — a
   * path that does not exist is trivially absent from it, and a bare set lookup
   * would call every typo'd or never-built path "ignored". Callers acted on
   * that: a broken markdown link was reported as a gitignored-data leak rather
   * than a broken link. Such paths therefore fall back to {@link isIgnored},
   * i.e. `git check-ignore`, which answers from the ignore PATTERNS and is
   * correct for a path that is merely named (`dist/out.js` under an ignored
   * `dist/` is ignored; `docs/typo.md` is not). The fallback result is cached,
   * so a repeated miss on the same path stays O(1).
   *
   * For paths OUTSIDE the project root, falls back to {@link isIgnored} so
   * legacy behavior is preserved. That fallback is the expensive one, and its
   * cost does not resemble the in-root cost at all.
   *
   * ## ⚠️ The out-of-root fallback costs an order of magnitude more per path
   *
   * Measured in the D9 parity fixture: an out-of-root path costs
   * **185–427 ms**, against **12–28 ms** for every in-repo path — ≈7–36× on
   * those ranges.
   *
   * The mechanism is the delegation above plus what git does with it.
   * {@link isIgnored} runs `git check-ignore` with the PROJECT ROOT as cwd; git
   * exits 128 for a path outside that repository; and {@link isGitIgnored}'s
   * exit-128 recovery walk then spawns `check-ignore` ONCE PER ANCESTOR up to
   * `/`. No ancestor of an out-of-root path is ever the project root that would
   * stop the walk, and every one of those ancestors is outside the repository
   * too — so each also exits 128 and the walk never breaks early either. The
   * verdict is cached, so the price is paid once per DISTINCT out-of-root path
   * rather than once per call.
   *
   * The consequence for a caller choosing between the two oracles: switching
   * from {@link isIgnored} to this method removes the spawn population **only
   * for in-root paths**. A lane feeding out-of-root paths in bulk keeps the
   * per-path spawn in full. So a comment asserting that the out-of-project case
   * is rare, safe or cheap is asserting something this measurement contradicts:
   * it is rare in some lanes, and it is never cheap.
   *
   * The exit-128 walk itself is documented in {@link isGitIgnored} — but only
   * for the two cases already answered there: the SYMLINK case it exists to
   * serve, and the NO-REPOSITORY case, which an early return now short-circuits
   * before any spawn. The IN-REPO OUT-OF-ROOT path is the third case, it is
   * documented nowhere there, and it is the one that still pays the walk in
   * full. That is why the number lives here.
   *
   * Requires {@link initialize} with `includeUntracked: true` (the default).
   * When initialized without untracked files, this method delegates to
   * {@link isIgnored} so callers still get correct results at the cost of a
   * possible per-path spawn.
   *
   * @param absolutePath - Absolute path to check
   * @param knownToExist - The caller's own answer to the existence question, when
   *   it has already asked. Supplying it skips this method's own probe, which
   *   is otherwise paid once per path that is absent from the active set — i.e.
   *   once per ignored path, and the projection's `filesystem` extent enumerates
   *   all of them (11,108 calls on an 8,496-path adopter tree).
   *
   *   **It must mean what that probe means: the path resolves, following
   *   symlinks.** A caller holding only an `lstat` result has a DIFFERENT fact —
   *   `lstat` succeeds on a dangling symlink where the probe answers absent —
   *   and must narrow it to `exists && symlinkResolves !== false` rather than
   *   pass the `lstat` boolean through, or dangling symlinks silently stop
   *   falling back to `git check-ignore` and start reporting as ignored.
   *   Omit it and nothing changes.
   */
  isIgnoredByActiveSet(absolutePath: string, knownToExist?: boolean): boolean {
    if (!this.activeSetPopulated) {
      return this.isIgnored(absolutePath);
    }

    const normalized = safePath.resolve(absolutePath);

    // Paths outside projectRoot can't be answered from the active set alone.
    if (!this.isWithinProjectRoot(normalized)) {
      return this.isIgnored(absolutePath);
    }

    if (this.activeSet.has(normalized) || this.activeAncestors.has(normalized)) {
      return false;
    }

    // Absent from the set beneath a directory the listing could not open: the
    // set never looked there, so absence is not evidence — see
    // {@link unlistableDirectories}. Only `git check-ignore` can answer.
    if (this.beneathUnlistable(normalized)) {
      return this.isIgnored(absolutePath);
    }

    // Absent from the active set. That means "ignored" only for a path that is
    // actually there; otherwise the set has no opinion and git must be asked.
    const present = knownToExist ?? this.isPresent(normalized);
    if (!present) {
      return this.isIgnored(absolutePath);
    }

    return true;
  }

  /**
   * Whether something resolves at `path` (inside the project), its links read beneath the project
   * root first. A probe the OS refuses, or a chain VAT will not follow, has no answer here: the set
   * cannot vouch for it, so git is asked (`isIgnored`), as for an absent path.
   */
  private isPresent(path: string): boolean {
    try {
      return followedKindSync(path, this.projectRoot) !== 'absent';
    } catch (error) {
      // A bug (no errno) stays loud: `linkResolutionFault` rethrows it.
      linkResolutionFault(error);
      return false;
    }
  }

  private isWithinProjectRoot(normalizedAbsolutePath: string): boolean {
    // Compared as spelled on every platform, as the active set is looked up: a Windows path in another
    // case is absent from the set, so git must be asked about it.
    return isWithinUnder(normalizedAbsolutePath, this.normalizedProjectRoot, 'posix');
  }

  /**
   * Check if a file is ignored by git.
   *
   * Uses cache if available, otherwise calls git check-ignore and caches result.
   *
   * @param filePath - Absolute path to file
   * @returns true if file is gitignored, false otherwise
   */
  isIgnored(filePath: string): boolean {
    // Normalize to the same shape used during cache population so Windows
    // paths (drive-prefixed by `path.resolve`) hit the cache instead of
    // falling through to `git check-ignore`. On POSIX this is a no-op for
    // canonical absolute paths but is still required for robustness against
    // paths containing `..` or trailing slashes. The original filePath is
    // still passed to `isGitIgnored` — git handles its own normalization.
    const cacheKey = safePath.resolve(filePath);

    const cached = this.cache.get(cacheKey);
    if (cached !== undefined) {
      return cached;
    }

    // Not in cache - call git check-ignore and cache result
    const ignored = isGitIgnored(filePath, this.projectRoot);
    this.cache.set(cacheKey, ignored);

    return ignored;
  }

  /**
   * The spelling git records for a path, or `null` if git has no record of it.
   *
   * This is the casing oracle, not another ignore check. On a case-insensitive
   * filesystem `docs/Readme.md` and `docs/README.md` are one inode with two
   * spellings, and Node's two `realpath` implementations disagree about which
   * one they hand back — so anything that derives an identity from a path needs
   * a single authoritative spelling, and git's is it wherever git has one.
   *
   * The lookup key is lowercased, which is the point: the caller asks with
   * whatever casing it observed and gets back the casing git holds.
   *
   * Answers only from the pre-populated set — never spawns. A path git does not
   * know (untracked-and-ignored, non-existent, outside the project root, or any
   * path at all when `git ls-files` did not answer) returns `null`, and the
   * caller falls back to the on-disk casing.
   *
   * @param absolutePath - Absolute path to look up
   * @returns Root-relative, forward-slashed path as git spells it — relative to
   *   THIS tracker's project root — or `null` when git has no record of it
   */
  indexPathFor(absolutePath: string): string | null {
    return this.indexPaths.get(safePath.resolve(absolutePath).toLowerCase()) ?? null;
  }

  /**
   * The spelling git records for a DIRECTORY, or `null` when only the disk can say.
   *
   * Git names no directory, only the files beneath one, and it follows no symbolic link: a
   * directory above a path a snapshot staged is a real one, spelled as that path spells it. So a
   * caller that asks with exactly that spelling needs no look at the disk. Without a snapshot the
   * answer is always `null`: the index still names what stood beneath a directory since deleted, or
   * replaced by a link.
   *
   * ⚠️ Exactly, unlike {@link indexPathFor}: `null` for any other casing, for a name with a
   * character outside ASCII (a filesystem may fold or normalize it), where git holds two spellings
   * a case-insensitive filesystem would call one directory, for a directory git lists nothing
   * beneath (an ignored one, or one it could not open), and for the root itself.
   *
   * @param absolutePath - Absolute path of the directory
   * @returns Its root-relative, forward-slashed spelling, or `null` to ask the disk
   */
  indexDirectoryFor(absolutePath: string): string | null {
    if (!this.listedFromSnapshot) return null;
    const relativePath = toForwardSlash(safePath.relative(this.normalizedProjectRoot, safePath.resolve(absolutePath)));
    this.directorySpellings ??= directorySpellingsOf(this.normalizedProjectRoot, this.activeSet);
    return this.directorySpellings.get(foldedSpelling(relativePath)) === relativePath && isAscii(relativePath) ? relativePath : null;
  }

  /**
   * Get cache statistics.
   */
  getStats(): { cacheSize: number; activeSetSize: number; activeAncestorsSize: number } {
    return {
      cacheSize: this.cache.size,
      activeSetSize: this.activeSet.size,
      activeAncestorsSize: this.activeAncestors.size,
    };
  }

  /**
   * Clear the cache.
   */
  clear(): void {
    this.cache.clear();
    this.activeSet.clear();
    this.activeAncestors.clear();
    this.indexPaths.clear();
    this.directorySpellings = undefined;
    this.listedFromSnapshot = false;
    this.unlistableDirectories.length = 0;
    this.initialized = false;
    this.activeSetPopulated = false;
    this.gitAnswered = false;
  }
}

/** A spelling as a case-insensitive filesystem compares it: upper case first, which also folds the letters lower case alone leaves apart. */
function foldedSpelling(path: string): string {
  return path.toUpperCase().toLowerCase();
}

/** Whether every character is ASCII. */
function isAscii(path: string): boolean {
  return Buffer.byteLength(path, 'utf8') === path.length;
}

/**
 * Every directory between a root and some paths beneath it, by folded spelling.
 *
 * Read off the paths as git spelled each, never off a map keyed by a folded one: two files of one
 * folded name in two spellings of a directory are what makes that directory ambiguous.
 *
 * @param root - The root, absolute and forward-slashed
 * @param paths - The paths, absolute and forward-slashed
 * @returns Each directory's one root-relative spelling, or `null` for two that fold alike
 */
function directorySpellingsOf(root: string, paths: Iterable<string>): Map<string, string | null> {
  const prefix = root.endsWith('/') ? root.length : root.length + 1;
  const spellings = new Map<string, string | null>();
  const seen = new Set<string>();
  for (const absolutePath of paths) {
    const path = absolutePath.slice(prefix);
    for (let slash = path.lastIndexOf('/'); slash > 0; slash = path.lastIndexOf('/', slash - 1)) {
      const directory = path.slice(0, slash);
      // Seen before, so everything above it was too.
      if (seen.has(directory)) break;
      seen.add(directory);
      const folded = foldedSpelling(directory);
      spellings.set(folded, spellings.has(folded) ? null : directory);
    }
  }
  return spellings;
}
