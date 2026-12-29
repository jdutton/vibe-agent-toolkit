/**
 * A **dirty-corrected git tree snapshot**, rebased onto absolute paths.
 *
 * `@vibe-validate/git`'s `getGitTreeSnapshot` answers the question git is
 * uniquely good at: every path git can see under a directory, each with a blob
 * OID naming *the bytes that are actually on disk right now* — dirty working-tree
 * edits included, not the stale committed-index SHA — plus one deterministic
 * `write-tree` hash over the whole set. Membership is `git add --all` without
 * `--force`, i.e. `tracked ∪ (untracked ∧ ¬ignored)`.
 *
 * This module is the thin layer VAT needs on top, and it exists for one reason
 * that is easy to get wrong: **git spells those paths relative to the repository
 * root, not to the directory you asked about.** A caller scanning
 * `<repo>/packages/foo` gets back `packages/foo/x.md`, and a caller that joined
 * those onto its own root would build `<repo>/packages/foo/packages/foo/x.md` —
 * a path that does not exist, so every consumer reads it as "absent" rather than
 * as a bug. Resolving against the repository root here makes that unrepresentable
 * at the call site.
 *
 * ## ⚠️ This is not a pure read
 *
 * Taking a snapshot runs `git add --all` against a throwaway index, which
 * **writes loose blob objects into the target repository's `.git/objects`** for
 * any content git has not already stored. The real index and working tree are
 * never touched, and the objects are ordinary unreferenced blobs that `git gc`
 * reclaims — but a command that advertises itself as read-only is, at the byte
 * level, not. `vibe-validate` accepts this cost on every commit it gates; a VAT
 * lane that adopts it inherits the same trade rather than a different one.
 *
 * Each entry carries git's blob OID and git's spelling of its path. Git's own
 * questions about the entry use them (`gitTreeKey`'s LFS pass asks `check-attr`
 * and `cat-file` with them), and a key's members (`gitMembersOf`) take the OID
 * as the content key of a regular file whose bytes are then read from git's
 * object store by it. The OID never stands in for a read of the WORKING TREE:
 * one OID can name two different working-tree byte strings (clean/smudge,
 * `working-tree-encoding`, `eol`); see `packages/resources/src/content-key.ts`.
 *
 * ## ⚠️ Two consumers want the SAME snapshot — see {@link withGitSnapshotCache}
 *
 * One command takes this snapshot twice, of one repository, sequentially, and
 * keeps a different half of each: the projection store keeps `hash` as its
 * cache key, and the git crawl source keeps `entries`. Bracketing the command
 * makes that one snapshot. Everything outside the bracket still pays per call,
 * deliberately.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomUUID } from 'node:crypto';

import { fsFaultOf, isPathAbsentError } from '../../errors/errno-table.js';
import { toForwardSlash , safePath } from '../../path-core.js';
import { countWork } from '../../work-counters.js';
import { normalizedTmpdir } from '../fs/path-io.js';
import { lstatSync, openForReadingSync, outside } from '../fs/primitives.js';

import { gitRepositoryOf } from './git-root.js';
import { type GitRunResult, runGit } from './git-run.js';
import { gitLsFiles } from './git-utils.js';
import { getGitTreeSnapshot, GIT_MODE_GITLINK, GIT_MODE_SYMLINK } from './primitives.js';

/** How many unreadable paths a refusal names before it summarizes the rest. */
const NAMED_UNREADABLE_PATHS = 5;

/** One path in a {@link GitTreeSnapshot}, located absolutely. */
export interface GitSnapshotEntry {
  /** Absolute, forward-slashed path, resolved against the repository root. */
  absolutePath: string;
  /** Root-relative, forward-slashed, spelled exactly as git spelled it: what git is asked about the entry with. */
  gitPath: string;
  /**
   * The blob OID of the bytes git would store for the path now (after a clean filter: an LFS
   * pointer's, not the content's), a commit's for a submodule. A member's content key, naming the
   * object's bytes, never the working tree's (see above).
   */
  oid: string;
  /** Git's six-digit mode, verbatim: `100644`, `100755`, `120000`, `160000`. */
  mode: string;
  /** Mode `120000`. */
  isSymlink: boolean;
  /**
   * Mode `160000` — a submodule.
   *
   * The OID is a **commit**, not a blob, so `cat-file` on it yields no file
   * bytes, and none of the submodule's own files appear anywhere in the
   * snapshot. A consumer that needs them takes a second snapshot rooted there.
   */
  isSubmodule: boolean;
}

/** One repository's snapshot. */
export interface GitTreeSnapshot {
  readonly ok: true;
  /**
   * `git write-tree` over the snapshot — a deterministic key for the whole set.
   *
   * Byte-identical content always produces it, because a tree object carries no
   * timestamp. (A `stash create` would not: a stash is a commit, and two calls
   * over identical content agree only within the same wall-clock second.)
   */
  hash: string;
  /** The repository root every entry was resolved against, forward-slashed. */
  repositoryRoot: string;
  /** Every path git can see, in git's own order. */
  entries: GitSnapshotEntry[];
}

/**
 * A snapshot git would not take, and git's own account of why: what one REAL `git add --all` into
 * another throwaway index did (an index that does not exist yet, so the real one is neither read
 * nor locked; real, not `--dry-run`, which writes no object and runs no clean filter, so it cannot
 * meet the faults those raise). `getGitTreeSnapshot` keeps git's error to itself, so this second
 * attempt, made on the failure path only, is how the error reaches a caller.
 *
 * Classify it with `gitSnapshotFailureOf` (`git-no-answer.ts`), the one classifier — never by
 * reading `attempt` at the call site.
 */
export interface GitSnapshotFailure {
  readonly ok: false;
  /** Git took no snapshot. */
  readonly kind: 'not-taken';
  /** The directory the snapshot was asked from, as given. */
  readonly cwd: string;
  /** The repository root git resolved, or `null` when it resolved none. */
  readonly repositoryRoot: string | null;
  /** What the diagnostic `git add --all` did, in the C locale. */
  readonly attempt: GitRunResult;
}

/** A snapshot, or why there is none. */
export type GitSnapshotOutcome = GitTreeSnapshot | GitSnapshotFailure;

/** One index entry whose working-tree bytes the snapshot does not read, and the flag that hides them. */
export interface GitHiddenEntry {
  /** Repository-relative, as a message shows it (`shownName`: quoted, escaped). */
  readonly shownPath: string;
  readonly flag: 'assume-unchanged' | 'skip-worktree' | 'assume-unchanged and skip-worktree';
}

/**
 * A snapshot git took but cannot key the tree with (`gitTreeKey`): its sparse index hides an edit
 * from it, two of its paths are one file on disk, an LFS pointer's file is absent or no regular
 * file, an LFS file could not be looked at, or git would not say whether any is so. Classified by
 * `gitSnapshotFailureOf`.
 */
export type GitTreeKeyFailure =
  | {
    readonly ok: false;
    /**
     * Skip-worktree entries on disk while the index is a sparse index holding a directory collapsed:
     * the hash holds a collapsed directory's staged bytes, not the disk's.
     */
    readonly kind: 'index-hides';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The first such entries, in git's order. */
    readonly hidden: readonly GitHiddenEntry[];
    /** How many such entries in all. */
    readonly hiddenCount: number;
  }
  | {
    readonly ok: false;
    /** Two snapshot paths that fold alike and that the volume holds as one file (`caseCollisionOf`). */
    readonly kind: 'case-collision';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The two paths, repository-relative, as a message shows them (`shownName`), in git's order. */
    readonly paths: readonly [string, string];
  }
  | {
    readonly ok: false;
    /** A flag listing (`git ls-files -v`, or `--sparse`) gave no usable answer. */
    readonly kind: 'flags-unlisted';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The command, as a reason names it. */
    readonly command: string;
    /** What the listing did. */
    readonly attempt: { readonly ok: boolean; readonly stderr: string; readonly error?: Error };
  }
  | {
    readonly ok: false;
    /** git wrote a flag listing VAT cannot read (cut short: no closing NUL). */
    readonly kind: 'flags-unreadable';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** VAT's account of the listing, never git's words. */
    readonly reason: string;
  }
  | {
    readonly ok: false;
    /**
     * An LFS pointer's file is absent or not a regular file (a race with the snapshot): the hash
     * holds the pointer, and VAT cannot tell which bytes the disk holds.
     */
    readonly kind: 'lfs-undecidable';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The first such paths, repository-relative, as a message shows them (`shownName`), sorted. */
    readonly undecidable: readonly string[];
    /** How many such paths in all. */
    readonly undecidableCount: number;
  }
  | {
    readonly ok: false;
    /** The OS would not let VAT `lstat` an LFS pointer's file, or read one small enough to be a pointer. */
    readonly kind: 'lfs-file-unread';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The first such path, repository-relative, as a message shows it (`shownName`). */
    readonly path: string;
    readonly operation: 'lstat' | 'read';
    /** The errno the OS answered for it. */
    readonly errno: string;
    /** How many such paths in all. */
    readonly unreadCount: number;
  }
  | {
    readonly ok: false;
    /** A git command of the LFS pass (`check-attr`, `cat-file`, `config`) gave no usable answer. */
    readonly kind: 'lfs-unlisted';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The command, as a reason names it (`git check-attr`). */
    readonly command: string;
    /** What it did. */
    readonly attempt: { readonly ok: boolean; readonly stderr: string; readonly error?: Error };
  }
  | {
    readonly ok: false;
    /** A git command of the LFS pass wrote an answer VAT cannot read. */
    readonly kind: 'lfs-unreadable';
    readonly cwd: string;
    readonly repositoryRoot: string;
    /** The command, as a reason names it. */
    readonly command: string;
    /** VAT's account of the answer, never git's words. */
    readonly reason: string;
  };

/** One LFS pointer in a keyed tree. */
export interface LfsPointer {
  /** Absolute, forward-slashed. */
  readonly absolutePath: string;
  /** The sha256, hex, the pointer names: the content's, or for an extended pointer its extensions' output's. */
  readonly lfsOid: string;
  /** The disk holds the content (`true`) or a pointer (`false`). */
  readonly pulled: boolean;
  /** The pointer has `ext-` lines: a pulled file holds the extensions' input, whose sha256 is not `lfsOid`. */
  readonly extended: boolean;
}

/** What `gitTreeKey` read of the tree's Git LFS files. */
export interface LfsReading {
  /** Every entry the snapshot holds as an LFS pointer, in the snapshot's order. */
  readonly pointers: readonly LfsPointer[];
  /**
   * Whether the repository configures a `filter.lfs.*` key. Asked only when there are pointers, so
   * `not-asked` with none.
   */
  readonly filter: 'configured' | 'not-configured' | 'not-asked';
}

/**
 * A tree's key: the snapshot, its hash extended by what the snapshot alone does not describe (absent
 * skip-worktree paths, which LFS pointers are pulled), what it read of the tree's LFS files, and the
 * absent skip-worktree entries themselves.
 */
export type GitTreeKey = GitTreeSnapshot & {
  readonly lfs: LfsReading;
  /**
   * The snapshot entries skip-worktree with nothing on disk (a sparse checkout's files), absolute and
   * forward-slashed as {@link GitSnapshotEntry.absolutePath} spells them: listed with their staged
   * bytes, but no file is there.
   */
  readonly absent: ReadonlySet<string>;
};

/** A key for the tree, or why git cannot give one. */
export type GitTreeKeyOutcome = GitTreeKey | GitSnapshotFailure | GitTreeKeyFailure;

/**
 * The snapshots taken inside the bracket now open, keyed by repository root.
 *
 * `AsyncLocalStorage` rather than a module-level `Map`, and the distinction is
 * the whole design. A blanket memo would dedupe the same two calls — and would
 * then hand a stale snapshot to anything that mutates a repository and
 * re-snapshots it in the same process, which is what a vitest worker running
 * many suites does all day. Scoping it to a bracket makes the memo's lifetime
 * something a caller states rather than something the module assumes; outside
 * one, {@link gitTreeSnapshot} behaves exactly as it did before this existed.
 *
 * Async-scoped rather than a plain variable because the bracket spans a whole
 * command's `await`s, and two commands may be open at once in one process —
 * `crawl-timing.ts` reaches for the same primitive for the same reason.
 *
 * A failure is a stored value, not an absence: "git could not answer" costs a full
 * `add`/`write-tree` attempt (and a second `add` to ask why) to discover, so
 * repeating it is pure cost. Absence is `undefined`, which `Map.get` returns and
 * this module never stores.
 */
const snapshotsInBracket = new AsyncLocalStorage<Map<string, GitSnapshotOutcome>>();

/**
 * Run work that may snapshot the same repository more than once, and pay for
 * each repository ONCE.
 *
 * ## What this buys, in both currencies
 *
 * A snapshot is not a read — it copies the index, runs `git add --all` into it
 * and then `git write-tree`. One `vat` command took two of them, of the same
 * repository, back to back: `openPopulationCache` needs `hash` to key the
 * projection store, and `GitCrawlSource` needs `entries` to enumerate. Measured
 * on a large monorepo, the pair cost 195.22 ms and 158.55 ms.
 *
 * The cost is the smaller half. Two snapshots taken 195 ms apart are two
 * *different answers* whenever the working tree changes in between, and the
 * command then files the second one's extent under the first one's key — a
 * cache entry whose key does not describe its contents, produced silently and
 * discoverable only as a wrong answer much later. One snapshot removes the race
 * rather than merely the duplicate.
 *
 * ## Where to open it
 *
 * At the level that already brackets the whole command, so that it encloses
 * *every* snapshotting consumer. Opened deeper than one of them, the dedupe
 * silently does nothing and looks exactly like a dedupe that works.
 *
 * ## What it deliberately does NOT do
 *
 * Inside the bracket, a working-tree edit made between two calls is not
 * observed by the second — the first snapshot is the answer for the whole
 * bracket. That is the race being closed, not a limitation to work around. Work
 * that must see edits as they land does not belong inside one bracket.
 *
 * Nesting is safe and inner-most wins: an inner bracket starts an empty memo,
 * and the outer one's entries are restored when it returns.
 *
 * @param run - The work to run with the memo open. Sync or async — the return
 *   value is passed straight through, so an async `run` keeps the memo for the
 *   whole promise it returns
 * @returns Whatever `run` returned
 *
 * @example
 * ```typescript
 * return withGitSnapshotCache(async () => {
 *   const opened = await openPopulationCache(options); // snapshots
 *   return work(opened?.cache);                        // crawls, snapshots
 * });
 * ```
 */
export function withGitSnapshotCache<T>(run: () => T): T {
  return snapshotsInBracket.run(new Map<string, GitSnapshotOutcome>(), run);
}

/**
 * Snapshot everything git can see under a directory.
 *
 * Inside a {@link withGitSnapshotCache} bracket the answer for a given
 * repository is taken once and reused — including a failure. Outside one, every
 * call spawns git, which is what it has always done.
 *
 * @param options - Where to look
 * @param options.cwd - Any directory inside the repository of interest. Git
 *   resolves upward to the worktree root, and the snapshot covers that whole
 *   root — NOT only the subtree named here. Narrowing is the caller's job, and
 *   is why {@link GitSnapshotEntry.absolutePath} is absolute
 * @returns The snapshot, or the {@link GitSnapshotFailure} carrying git's own
 *   account when git could not answer — no `git` on `PATH`, not a repository, a
 *   bare or unreadable one. An empty `entries` is a real answer (an initialized
 *   repository with no files) and stays distinguishable from it
 */
export function gitTreeSnapshot(options: { cwd: string }): GitSnapshotOutcome {
  // Resolved from the filesystem BEFORE spawning anything, and deliberately not
  // from a `rev-parse` of our own: `getGitTreeSnapshot` has already paid for that
  // question internally, and asking it twice invites the two answers to disagree
  // on a worktree, where the git directory and the worktree root are different
  // places. `gitFindRoot` is memoized, so this is free after the first call.
  const repositoryRoot = gitRepositoryOf(options.cwd)?.real;
  if (repositoryRoot === undefined) {
    // Not memoized: there is no key to file it under — the memo is keyed by
    // repository root, and this is the case with none. The one diagnostic spawn
    // tells a git missing from PATH from a directory in no repository.
    return snapshotFailure(options.cwd, null);
  }

  // Keyed by the RESOLVED root rather than by `options.cwd`, because a snapshot
  // covers the whole repository however deep the directory it was asked from.
  // The two call sites this bracket exists for pass different directories — the
  // corpus root and the project root — so keying on `cwd` would produce two
  // entries holding the identical answer, i.e. a dedupe that does nothing in
  // exactly the case it was written for.
  const memo = snapshotsInBracket.getStore();
  const memoized = memo?.get(repositoryRoot);
  if (memoized !== undefined) return memoized;

  const snapshot = takeSnapshot(options.cwd, repositoryRoot);
  memo?.set(repositoryRoot, snapshot);
  return snapshot;
}

/**
 * A snapshot taken NOW, whatever bracket is open — never read from or written to
 * its memo.
 *
 * ⛔ The bracket makes two consumers agree with EACH OTHER; it cannot make them
 * agree with files read later. A population keyed inside a bracket reads the
 * working tree afterwards, so an edit landing in between is read and then filed
 * under the pre-edit key. This is how a caller checks, before filing, that the
 * bracket's answer still describes the tree. It costs a full snapshot, so it
 * belongs on the write path, never on a hit.
 *
 * @param options - Where to look
 * @param options.cwd - Any directory inside the repository of interest
 * @returns The snapshot, or why there is none
 */
export function freshGitTreeSnapshot(options: { cwd: string }): GitSnapshotOutcome {
  return snapshotsInBracket.exit(() => gitTreeSnapshot(options));
}

/**
 * The snapshot this bracket ALREADY holds for a repository — never a new one.
 *
 * The difference from {@link gitTreeSnapshot} is the whole reason this exists:
 * that function TAKES a snapshot when the memo misses, and a snapshot is three
 * spawns and a `git add --all`. This one only ever reports what a previous
 * caller already paid for, so a consumer can prefer it and fall back to its own
 * cheaper question without any risk of turning a miss into the most expensive
 * git operation in the package.
 *
 * That asymmetry is what makes it safe to reach for from shared code. The
 * {@link GitTracker} does exactly this: inside the projection's git lane a
 * snapshot is already in hand and describes precisely the set its own
 * `git ls-files --cached --others --exclude-standard` would spawn to rebuild,
 * while on the incumbent walk no snapshot is ever taken and the tracker must
 * keep spawning. One consumer, two lanes, and neither pays for the other's
 * strategy.
 *
 * @param cwd - Any directory inside the repository of interest
 * @returns The memoized snapshot, or `undefined` when this bracket has none —
 *   which includes there being no bracket open at all, and includes a memoized
 *   failure (git could not answer). Callers treat all three the same way: ask
 *   your own question instead
 */
export function peekGitTreeSnapshot(cwd: string): GitTreeSnapshot | undefined {
  const memo = snapshotsInBracket.getStore();
  if (memo === undefined) return undefined;

  // Resolved the same way `gitTreeSnapshot` resolves it, because the memo is
  // keyed by repository root and not by the directory anyone asked from. A peek
  // keyed on `cwd` would miss every time the snapshot was taken from a different
  // depth — which is the normal case, and a miss here is silent.
  const repositoryRoot = gitRepositoryOf(cwd)?.real;
  if (repositoryRoot === undefined) return undefined;

  const memoized = memo.get(repositoryRoot);
  return memoized?.ok === true ? memoized : undefined;
}

/**
 * Ask git, and rebase the answer onto absolute paths.
 *
 * Split out so {@link gitTreeSnapshot} reads as "key, look up, or take one" —
 * the memo has to sit above the spawn, and a memo interleaved with the mapping
 * is how a later edit ends up caching the wrong half.
 *
 * @param cwd - The directory to ask git from
 * @param repositoryRoot - The already-resolved root every entry is rebased onto
 * @returns The snapshot, or why there is none
 */
function takeSnapshot(cwd: string, repositoryRoot: string): GitSnapshotOutcome {
  // One call, however many git processes the snapshot starts inside it: that
  // number is `@vibe-validate/git`'s and is not knowable here. The primitive
  // counts the spawn; the snapshot taken is this function's to count.
  countWork('git.snapshots', 1);
  const snapshot = getGitTreeSnapshot({ cwd });
  if (snapshot === null) return snapshotFailure(cwd, repositoryRoot);

  return {
    ok: true,
    hash: snapshot.hash,
    repositoryRoot,
    entries: snapshot.entries.map((entry) => ({
      absolutePath: safePath.resolve(repositoryRoot, entry.path),
      gitPath: entry.path,
      oid: entry.oid,
      mode: entry.mode,
      isSymlink: entry.mode === GIT_MODE_SYMLINK,
      isSubmodule: entry.mode === GIT_MODE_GITLINK,
    })),
  };
}

/**
 * Ask git ONCE why the snapshot failed — see {@link GitSnapshotFailure}.
 *
 * @param cwd - The directory the snapshot was asked from
 * @param repositoryRoot - The root git resolved, or `null`
 * @returns The failure, carrying what the second attempt did
 */
function snapshotFailure(cwd: string, repositoryRoot: string | null): GitSnapshotFailure {
  const index = safePath.join(normalizedTmpdir(), `vat-snapshot-probe-${randomUUID()}.index`);
  try {
    // `LC_ALL=C`: what this is read for (`fatal:`/`error:`) is git's C-locale wording.
    const attempt = runGit(['add', '--all'], { cwd, env: { GIT_INDEX_FILE: index, LC_ALL: 'C' } });
    return { ok: false, kind: 'not-taken', cwd, repositoryRoot, attempt };
  } finally {
    outside.rmSync('vatState', index, { force: true });
  }
}

/**
 * Why git could not snapshot the repository at `root`, when the cause is a file
 * in it the OS will not read; `undefined` when it is not.
 *
 * A snapshot runs `git add --all`, which hashes every un-ignored file — so one
 * unreadable file anywhere, referenced by nothing, refuses the whole snapshot.
 * This lists what `git add --all` would read and opens each — on the failure
 * path only, for the one classifier (`gitSnapshotFailureOf`).
 *
 * @param root - The repository root whose snapshot was refused
 * @returns The reason naming the unreadable paths, repository-relative, and the fix
 */
export function unreadableSnapshotReason(root: string): string | undefined {
  // A directory git could not list is a warning to `git add`, not a refusal of
  // the snapshot, so it is not this function's cause to report.
  const listed = gitLsFiles({ cwd: root, includeUntracked: true, unreadable: { degrade: () => undefined } });
  if (listed === null) return undefined;
  const unreadable = listed.filter((relative) => !gitCanRead(safePath.join(root, relative)));
  if (unreadable.length === 0) return undefined;
  const named = unreadable.slice(0, NAMED_UNREADABLE_PATHS).map((relative) => toForwardSlash(relative)).join(', ');
  const more = unreadable.length > NAMED_UNREADABLE_PATHS ? ` and ${unreadable.length - NAMED_UNREADABLE_PATHS} more` : '';
  return `git could not snapshot the repository at ${toForwardSlash(root)}: the OS will not let it read ${named}${more}. `
    + 'A snapshot reads every file git does not ignore, so fix the permissions, or add the path to .gitignore.';
}

/**
 * Whether `git add` can read `path`: a regular file it can open, or anything it
 * does not read as bytes (a symlink, a gone tracked file, a submodule).
 */
function gitCanRead(path: string): boolean {
  try {
    if (!lstatSync(path).isFile()) return true;
    openForReadingSync(path).close();
    return true;
  } catch (error) {
    if (isPathAbsentError(error)) return true;
    if (fsFaultOf(error) !== undefined) return false;
    throw error;
  }
}
