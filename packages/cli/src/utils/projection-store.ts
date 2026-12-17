/**
 * Selecting, opening and keying the **projection store** — the cross-process
 * cache that makes a second population of an unchanged tree cheap.
 *
 * ## Why the CLI owns this and `resources` does not
 *
 * `@vibe-agent-toolkit/resources` states the {@link FactStore} contract
 * and never picks a backend, for the same reason it states the parse contract
 * and never picks a parser: it is the toolkit's most widely installed package,
 * and a storage engine is a *choice*. The choice is made here, at the edge that
 * already owns every other optional backend — see `optional-backend.ts`, whose
 * header names a projection store as one of the shapes it exists for.
 *
 * So `populate()` takes a {@link PopulationCache} it is handed, and this module
 * is the only place in the toolkit that knows `@vibe-agent-toolkit/projection-
 * sqlite` exists (the `projection-sqlite-import-boundary` check, which runs in the full
 * validate tier and CI, not in the pre-commit tier or the editor). It also opens the
 * run database a query runs on, which that package declares and no port does.
 *
 * ## The key, and why it is a whole-repository tree hash
 *
 * A stored extent is filed under `(rootId, treeHash)`. `populate()` derives the
 * root id itself so a caller cannot file one root's contents under another's;
 * this module supplies the other half.
 *
 * {@link gitTreeKey} answers it with `git write-tree` against a throwaway
 * index, which covers staged edits, unstaged edits and untracked files, and
 * carries **no timestamp** — byte-identical content always produces the same
 * hash. It declines a tree whose index flags a file assume-unchanged or
 * skip-worktree that is on disk: git does not read such a file, so the hash
 * would not describe its bytes, and the run populates without a store. A sparse
 * checkout's absent files hide nothing, so it keys (see `git-tree-key.ts`).
 * 🪤 Never `git stash create`: a stash is a *commit*, so two calls over
 * identical content agree only within the same wall-clock second, and every
 * read would miss.
 *
 * ⚠️ That hash covers the whole **repository**, not the subtree the root names.
 * An edit anywhere in the repository therefore cools the cache for every root
 * inside it. This is conservative in the safe direction and cheap to be
 * conservative about — `git write-tree` against a throwaway index is the same
 * call `vibe-validate` makes on every commit.
 *
 * ## An opted-in cache that quietly does nothing is worse than no cache
 *
 * Every failure here is loud, and that is deliberate rather than harsh. A
 * selector nobody honours produces a measurement arm that believes it is
 * testing a cache and is testing an ordinary cold run — the "subject that
 * exercises nothing looks like a clean result" failure that has already cost
 * this project one whole A/B. So an uninstalled backend exits with the seam's
 * standard legible error, and a tree that cannot be keyed says so on stderr
 * rather than silently declining.
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { readFileSync } from 'node:fs';

import type * as ProjectionSqlite from '@vibe-agent-toolkit/projection-sqlite';
import {
  contentKeyParts,
  isProjectionTable,
  NO_DATA_STAGE_SEAMS,
  NO_GIT_MEMBERS,
  StoreQuestionUnavailableError,
  storedRelationSpecs,
  type DataStageSeams,
  type FactStore,
  type PopulationCache,
  type PopulationMembersOf,
  type QueryProjection,
  type QueryReferenceSource,
  type RealizedContentKeys,
  type RowSetId,
  type RowSetSource,
  type RowSetTableName,
  type StoredRelationSpec,
  vatCacheRoot,
} from '@vibe-agent-toolkit/resources';
import {
  fsFaultOf,
  isPathAbsentError,
  isReadOnlyFilesystemError,
  parseEnvBoolean,
  relativeEscapesRoot,
  safePath,
  TEST_USER_STATE_UNDER,
  toForwardSlash,
  VAT_CACHE_DIR_ENV,
} from '@vibe-agent-toolkit/utils';
import {
  freshGitTreeKey,
  gitMembersOf,
  gitSnapshotFailureOf,
  gitTreeKey,
  type GitTreeKey,
  type LfsPointer,
  withGitSnapshotCache,
} from '@vibe-agent-toolkit/utils/git';

import { noticeToOperator, withNoticeLedger } from './operator-notices.js';
import { isModuleMissing, missingBackendError, type OptionalBackend } from './optional-backend.js';
import type { HydrationPlan } from './projection-lenses.js';
import { RUN_MEMBER_BYTES, type RunVerb } from './run-lanes.js';
import { installSqliteWarningFilter } from './sqlite-experimental-warning.js';

/**
 * The env var that selects — or now, DESELECTS — a projection store for this
 * process.
 *
 * 🔑 **The store is on by default, so this is the escape hatch rather than the
 * selector.** Any value the
 * off-parser does not read as false leaves the store selected, including the
 * historical `sqlite`, so every script and lab arm that names it explicitly
 * keeps working and keeps MEANING the same thing. See
 * {@link PROJECTION_STORE_OFF} for the one way out.
 *
 * An environment switch rather than a config field, for the same reason
 * `VAT_INVENTORY_CRAWL` and `VAT_EXTENT_SOURCE` are: it selects which
 * INSTRUMENT runs, not what the project means, and it has to be reachable from
 * the lab, which spawns the binary and controls its environment. A config field
 * would put the A and B arms inside the subject's own tree, where a measurement
 * edits the thing it measures.
 *
 * 🔑 It is read from the environment, and **every phase now runs in the process
 * that read it**, so `vat validate`'s phases cannot fail to see the selection
 * their orchestrator did. Which lanes share a store within one verb and across
 * invocations, with the measurements, and the ⚠️ one packaging enumeration still
 * on the walk: `docs/architecture/resource-scanning-and-caching.md` §3.7.
 */
export const PROJECTION_STORE_ENV = 'VAT_PROJECTION_STORE';

/**
 * {@link PROJECTION_STORE_ENV}'s value that names the SQLite backend. Redundant
 * with the default now, and kept — see
 * `docs/architecture/resource-scanning-and-caching.md` §3.7.
 */
export const PROJECTION_STORE_SQLITE = 'sqlite';

/**
 * The value that turns the store OFF while leaving VAT's other caches on.
 *
 * Read through the same {@link parseEnvBoolean} as every other VAT switch, so
 * `0`, `false`, `no` and `n` work too. The empty string joins them: unlike
 * `VAT_CACHE_DIR`, where empty falls back to a default directory that means
 * something, there is nothing else for a cleared selector to mean.
 *
 * Where the store lives is not this module's question: it is
 * `<vatCacheRoot()>/<namespace>/projection-<shapeDigest>/`, and `VAT_CACHE_DIR`
 * moves the whole cache root — see `cache-root.ts` in `@vibe-agent-toolkit/resources`.
 */
export const PROJECTION_STORE_OFF = 'off';

/**
 * The env var that turns VAT's disk caches off for a run.
 *
 * Not this module's invention — `ParseCache` has read it since the parse cache
 * shipped, and `vat`'s root `--no-cache` exports it from a `preAction` hook so
 * the decision reaches every spawned phase. Named here rather than spelled
 * inline so the projection store is visibly the same tenant as the caches the
 * flag was written for.
 */
export const CACHE_ENV = 'VAT_CACHE';


/**
 * The backend as a user is told to install it.
 *
 * Named separately from the RAG backend's entry because the *reason* it ships
 * apart is different, and the install message is the only place a user learns
 * it: RAG carries a platform-native binary, while this one carries a Node
 * version floor.
 */
/** What Node throws for `import('node:sqlite')` when it is absent or still flagged. */
const UNKNOWN_BUILTIN_MODULE = 'ERR_UNKNOWN_BUILTIN_MODULE';

const PROJECTION_STORE_BACKEND: OptionalBackend = {
  feature: 'The projection store',
  packageName: '@vibe-agent-toolkit/projection-sqlite',
};

/**
 * Whether this process should read and write a projection store.
 *
 * **On unless turned off** (rationale: `docs/architecture/resource-scanning-and-caching.md` §3.7).
 *
 * Read from the environment at each call rather than memoized at module load:
 * `vitest.setup.js` deletes every `VAT_*` variable before any test module
 * loads, so a module-level binding would make the switch unobservable to every
 * test that sets it.
 *
 * ## The two switches are AND-ed, and the second one is a veto
 *
 * {@link PROJECTION_STORE_ENV} turns off THIS cache; {@link CACHE_ENV} says
 * whether this run caches at all. A store selected while `VAT_CACHE=0` was
 * measured writing a 9.8 MB, 18,079-row store on this repository and hitting it
 * on the next run — a user who asked for no cache silently got one, and
 * `vat cache`'s own help text described three caches while a fourth was being
 * written beside them.
 *
 * 🪤 Read through `parseEnvBoolean`, never for truthiness — `VAT_CACHE=1` is
 * the value an operator writes to turn caching ON, and a truthiness test would
 * read it as a reason to decline. It shares one parser with `ParseCache`
 * (`@vibe-agent-toolkit/utils`) so the variable cannot be read two ways.
 *
 * Only an explicit `false` vetoes. `parseEnvBoolean` returns `undefined` for a
 * value it cannot read, and an unreadable value is not something the operator
 * said — the veto has to be a statement, not a shrug. That reading is why both
 * variables can be read through ONE parser even though they now sit on
 * opposite default sides: each asks only whether the operator SAID no.
 *
 * @returns `true` when a store is selected
 */
export function projectionStoreSelected(): boolean {
  if (parseEnvBoolean(process.env[CACHE_ENV]) === false) return false;
  const selector = process.env[PROJECTION_STORE_ENV];
  // Unset is the default and the default is on.
  if (selector === undefined) return true;
  // `VAT_PROJECTION_STORE=` — see PROJECTION_STORE_OFF on why empty is off here
  // and unset-equivalent in `VAT_CACHE_DIR`.
  if (selector.trim() === '') return false;
  return parseEnvBoolean(selector) !== false;
}

/**
 * An open store, the key half it is used with, and the way to let it go.
 *
 * ⚠️ **Deliberately NOT typed for SQL, and do not re-widen it.** This handle
 * reaches the database under the cache root (`VAT_CACHE_DIR`), which is one
 * file per VAT release shared by every root that uses that cache root —
 * holding other repositories' link text, heading text and frontmatter, so
 * arbitrary SQL over it would answer from trees the asker never named.
 * `populate()` needs the engine-free {@link PopulationCache} and nothing more; a
 * query lane builds its own store (see `projection-query.ts`).
 */
export interface OpenedPopulationCache {
  /** Hand this to `populate()`. */
  readonly cache: PopulationCache;
  /**
   * Close the underlying connection.
   *
   * Must be called. A `DatabaseSync` left open holds its file handle and, in
   * WAL mode, its read transaction — see `projection-sqlite`'s note on why an
   * unfinalized read statement pins a connection to a stale snapshot.
   */
  close(): Promise<void>;
}

/**
 * The snapshot that keys `root`'s store entry, or `null` — after telling the operator, once per
 * root per command run (the notice scope {@link withPopulationCache} enters), that the run
 * populates without a cache.
 *
 * `gitTreeKey` returns a failure for every "git could not answer" case — no `git` on PATH, not
 * a repository, a bare or unreadable one — and for an index that hides files from the snapshot
 * (assume-unchanged, skip-worktree); an empty snapshot of an initialized repository stays
 * distinguishable from it. The notice names the cause the one classifier (`gitSnapshotFailureOf`) decides.
 *
 * 🪤 Once per root: `vat validate`'s orchestrator scope and each lane's own scope inside it both ask
 * when the outer one could not key ({@link joinableCache} "asks again" for a root it cannot vouch
 * for), and the answer — and the notice — is the same every time.
 *
 * @param root - The absolute corpus root
 * @returns The snapshot, or `null` when the tree cannot be keyed
 */
function storeKeyOrNotice(root: string): GitTreeKey | null {
  const snapshot = gitTreeKey({ cwd: root });
  if (snapshot.ok) {
    noticeLfsFilterAbsent(snapshot, root);
    return withTestTreeHash(snapshot);
  }
  // Not "the selector is set": the store is on by default, so most users who
  // see this never wrote the variable.
  noticeToOperator(
    'store',
    'The projection store is on, but git cannot key this tree, so there is no deterministic key to store a'
    + ` projection under: ${gitSnapshotFailureOf(snapshot).reason}`
    + ` Populating without a cache. Set ${PROJECTION_STORE_ENV}=${PROJECTION_STORE_OFF} to silence this.`,
    root,
  );
  return null;
}

/**
 * Tell the operator, once per root per command run, that the tree holds pulled Git LFS files and
 * this environment configures no `filter.lfs.*` key. The key still holds (a pulled file whose index
 * stat is clean keys as it does with the filter), but git cannot re-clean a pulled file whose stat
 * moved: it hashes the content in place of the pointer, so the tree's key moves and the store
 * misses until the stat is recorded again with the filter configured. A file not pulled is its
 * pointer on disk, which git hashes to the same blob with or without the filter: no notice.
 *
 * @param key - The tree's key
 * @param root - The absolute corpus root
 */
function noticeLfsFilterAbsent(key: GitTreeKey, root: string): void {
  if (key.lfs.filter !== 'not-configured' || !key.lfs.pointers.some((pointer) => pointer.pulled)) return;
  noticeToOperator(
    'store',
    `The projection store keys ${root} with Git LFS files in it, but this environment configures no git-lfs filter`
    + ' (no filter.lfs.* key): a pulled LFS file whose stat changes is hashed as its content, and the store misses.'
    + ' Install the filter (git lfs install) and run git update-index --refresh to record the files\' stat again.',
    `lfs-filter-absent:${root}`,
  );
}

/**
 * The variable a TEST names a file with: while the file exists, the store is keyed with the hash
 * it holds in place of the snapshot's. Honoured only in a test process ({@link TEST_USER_STATE_UNDER}
 * set); no user sets either.
 *
 * It exists for one proof, the edit oracle's red seed (`cache-differential.ts`): a run made to key
 * the pre-edit tree after an edit is served the pre-edit extent, and the oracle must name the
 * edited path. The stale key cannot come from the environment instead: `runGit` scrubs an inherited
 * `GIT_INDEX_FILE`, so a test cannot point the snapshot at another index. A file, not a value, so
 * one cell's environment can prime on the real key (no file yet) and measure on the primed one.
 *
 * ⚠️ Under the seam a run can be served but never file an extent: `treeUnchanged` compares a fresh
 * snapshot's hash with the seamed one, which never agree, so every miss is `skipped-tree-changed`.
 * No seed may rely on a write made under the seam. An empty (whitespace-only) file throws.
 */
export const TEST_TREE_HASH_FILE_ENV = 'VAT_TEST_TREE_HASH_FILE';

/**
 * `snapshot`, keyed by {@link TEST_TREE_HASH_FILE_ENV}'s file when a test process named one that
 * exists; otherwise `snapshot` itself. Only the hash changes: the entries stay the snapshot's.
 *
 * @param snapshot - The snapshot that keys the tree
 * @returns The snapshot, its hash replaced under the test seam
 */
function withTestTreeHash(snapshot: GitTreeKey): GitTreeKey {
  const file = process.env[TEST_TREE_HASH_FILE_ENV]?.trim() ?? '';
  const inTest = (process.env[TEST_USER_STATE_UNDER]?.trim() ?? '') !== '';
  if (file === '' || !inTest) return snapshot;
  let hash: string;
  try {
    hash = readFileSync(file, 'utf-8').trim();
  } catch (error) {
    if (isPathAbsentError(error)) return snapshot;
    throw error;
  }
  if (hash.length === 0) throw new Error(`${TEST_TREE_HASH_FILE_ENV} names ${file}, which holds no tree hash`);
  return { ...snapshot, hash };
}

/**
 * Open the projection store this process selected, keyed to one tree.
 *
 * Returns `undefined` when no store is selected, when the tree cannot be
 * keyed, and when a damaged store file could not be replaced (see
 * {@link loadStore}) — the "carry on without a cache" answers, each but the
 * first told to the operator. It does **not** return
 * `undefined` for an uninstalled backend: the store is on unless a user turned it
 * off, and answering that by silently not having one is how a default-on cache
 * becomes an unmeasured one.
 *
 * @param options - Where the corpus is
 * @param options.root - The absolute corpus root. Used to find the repository;
 *   the resulting hash covers that whole repository, not this subtree
 * @returns The cache and its closer, or `undefined` to populate uncached
 */
export function openPopulationCache(options: {
  root: string;
}): Promise<OpenedPopulationCache | undefined> {
  return openCacheWith(options.root, () => loadStore(undefined));
}

/**
 * Open a second connection to the projection store for a run's stored-document
 * questions, one that never waits on a lock: its busy timeout is zero, so a
 * store another process is writing refuses at once instead of holding the
 * question for the store's busy timeout.
 *
 * Opened through the run's own open ({@link loadStore}) with only the busy
 * timeout changed, so a damaged store file is discarded, and the operator told,
 * whichever connection meets it first: a verb that only asks questions never
 * leaves a damaged file cold for every later run. Keyed exactly as
 * {@link openPopulationCache} keys the run's own connection, from the same
 * snapshot when both are inside one scope.
 *
 * The question is optional, so the failures it expects (another process's lock,
 * a read-only cache directory or store file, a read-only filesystem) are coded
 * `StoreQuestionUnavailableError`, at the open and at every store call on this
 * connection, and the population answers the question with nothing for them;
 * every other failure stays itself and refuses. Decided by SQLite's result code
 * (`isStoreUnavailableNow`) and by the errno ({@link isReadOnlyFsFault}), never
 * by message. The run's own connection ({@link openPopulationCache}) codes none
 * of these: it meets them as themselves.
 *
 * @param options - Where the corpus is
 * @param options.root - The absolute corpus root
 * @returns The cache and its closer, or `undefined` to answer without a store
 */
export function openQuestionCache(options: {
  root: string;
}): Promise<OpenedPopulationCache | undefined> {
  return openCacheWith(options.root, async () => {
    const backend = await loadBackend();
    const coded = (error: unknown): unknown =>
      backend.isStoreUnavailableNow(error) || isReadOnlyFsFault(error) ? new StoreQuestionUnavailableError(error) : error;
    const store = await loadStore({ busyTimeoutMs: 0 }).catch((error: unknown) => {
      throw coded(error);
    });
    return store === undefined ? undefined : codingFailures(store, coded);
  });
}

/**
 * Whether `error` is a filesystem fault that says the cache cannot be written
 * here: a permission refusal (the `refused` class), or a read-only filesystem
 * (`EROFS`, which the errno table classes `unsupported` beside faults that are
 * defects here, so it is asked by its own predicate, not its class).
 *
 * @param error - Anything the open or a store call threw
 * @returns True for a read-only cache
 */
function isReadOnlyFsFault(error: unknown): boolean {
  return fsFaultOf(error)?.faultClass === 'refused' || isReadOnlyFilesystemError(error);
}

/**
 * `store`, with every read and write failure passed through `coded`. The close
 * is the store's own: it has its own contract ({@link closeTellingOperator}).
 *
 * @param store - An open store
 * @param coded - The error to throw for a failure
 * @returns The same store, coding its failures
 */
function codingFailures(store: FactStore, coded: (error: unknown) => unknown): FactStore {
  const rethrowCoded = (error: unknown): never => {
    throw coded(error);
  };
  return {
    writeBlobFacts: (write) => store.writeBlobFacts(write).catch(rethrowCoded),
    readBlobFacts: (contentKeys, request) => store.readBlobFacts(contentKeys, request).catch(rethrowCoded),
    writeExtent: (key, rows) => store.writeExtent(key, rows).catch(rethrowCoded),
    readExtent: (key, request) => store.readExtent(key, request).catch(rethrowCoded),
    writeRowSets: (write) => store.writeRowSets(write).catch(rethrowCoded),
    readRowSets: (ids, request) => store.readRowSets(ids, request).catch(rethrowCoded),
    readReduces: (subjects, limit) => store.readReduces(subjects, limit).catch(rethrowCoded),
    writeReduces: (writes, held) => store.writeReduces(writes, held).catch(rethrowCoded),
    readReducedRows: (keys, relation) => store.readReducedRows(keys, relation).catch(rethrowCoded),
    close: () => store.close(),
    // Uncoded: an eviction `work` throws keeps its own code, which the query lane retries on.
    attachedTo: (target, schema, work) => store.attachedTo(target, schema, work),
  };
}

/**
 * {@link openPopulationCache}'s body, opening the store with `open`.
 *
 * @param root - The absolute corpus root
 * @param open - Opens the store, or answers `undefined` for no store
 * @returns The cache and its closer, or `undefined` to populate uncached
 */
async function openCacheWith(root: string, open: () => Promise<FactStore | undefined>): Promise<OpenedPopulationCache | undefined> {
  if (!projectionStoreSelected()) return undefined;

  // Before the import, so a corpus outside a repository costs nothing and says
  // why.
  const snapshot = scopeKeyOf()(root);
  if (snapshot === null) return undefined;

  noticeCacheRootInsideTree(root);
  const store = await open();
  if (store === undefined) return undefined;
  return {
    cache: {
      store,
      treeHash: snapshot.hash,
      treeUnchanged: (realized) => treeStillKeyedBy(snapshot, root, realized),
    },
    close: () => store.close(),
  };
}

/**
 * How this scope keys a root: the enclosing population scope's memoized answer, so the store and
 * everything keyed beside it read one snapshot, or, outside any scope, a key of its own.
 *
 * @returns The keyer
 */
function scopeKeyOf(): (root: string) => GitTreeKey | null {
  return populationScope.getStore()?.keyOf ?? storeKeyOrNotice;
}

/**
 * A run's git members: the members of the snapshot that keys `root`'s store, the same one
 * {@link openCacheWith} keys it by, for a run that reads members from git; none for any other run,
 * whose files all key from disk. The keyer is taken from the scope now, at the run's construction,
 * and asked at the run's first read of a path under `root`, so a run that reads nothing there takes
 * no snapshot for it.
 *
 * ONE predicate decides it for every run: the run holds a store (by default, the store is selected:
 * {@link projectionStoreSelected}), and its verb reads members from git (its `RUN_MEMBER_BYTES`
 * entry is `'git'`, never a build lane's). Not "the store opened": a lazily opened run fixes its
 * membership at construction, before its store is asked for, and a store that declines to open over
 * a tree git keyed still leaves a snapshot whose members key the same bytes.
 *
 * @param root - The run's home root
 * @param verb - The verb opening the run
 * @param holdsStore - Whether the run holds a store; the store's selection unless the run says otherwise
 * @returns The run's members
 */
export function storeMembersOf(root: string, verb: RunVerb, holdsStore = projectionStoreSelected()): PopulationMembersOf {
  if (!holdsStore || RUN_MEMBER_BYTES[verb] !== 'git') return NO_GIT_MEMBERS;
  const keyOf = scopeKeyOf();
  return {
    root,
    resolve: (objects) => {
      const key = keyOf(root);
      return key === null ? null : gitMembersOf(key, objects);
    },
  };
}

/**
 * Whether `key` still describes the tree and the bytes the run read: a fresh key's hash is the
 * bracket's, and every pulled LFS file under `root` was read as its pointer's oid.
 *
 * The second half is what the hash cannot say. A pulled file's hash is its pointer's, and its
 * pulled bit is read from the file's bytes, so a pulled file edited after the snapshot (git
 * trusting a clean stat) keys alike; the run's own read of it does not. Only what the run read
 * is asked about: a file outside `root`, one not pulled, one the run realized without reading its
 * bytes, and one the run realized nothing at (its crawl does not include it, as an LFS image beside
 * the markdown usually is) fed no fact to the extent, and the key already carries its pulled bit.
 *
 * @param key - The bracket's key
 * @param root - The absolute corpus root
 * @param realized - What the run realized at each path under `root`
 * @returns True when the extent may be filed under `key`
 */
function treeStillKeyedBy(key: GitTreeKey, root: string, realized: RealizedContentKeys): boolean {
  // A second tree key in a run that writes, and not the first one repeated: the first was taken
  // before the run read the tree, and this one asks whether the tree is still that tree now, after
  // the reads. So it is a fresh snapshot, never the bracket's memo, with its own flag listing
  // (`ls-files -v`: a file marked assume-unchanged or skip-worktree mid-run) and LFS attribute
  // pass (a `git lfs pull` mid-run). A run that hits the store files nothing and never takes it.
  const fresh = freshGitTreeKey({ cwd: root });
  if (!fresh.ok || fresh.hash !== key.hash) return false;
  return key.lfs.pointers.every((pointer) => pulledPointerReadAsItsOid(pointer, root, realized));
}

/**
 * {@link treeStillKeyedBy}'s check of one LFS pointer: the run keyed its pulled file as the
 * content the pointer names (a `sha256` key, the plain SHA-256 of the bytes, which is what an LFS
 * oid is). A pointer with extension lines is not asked about: its oid is the extensions' output's,
 * and the working tree holds their input, so no read of it would ever match.
 *
 * @param pointer - One pointer of the bracket's key
 * @param root - The absolute corpus root
 * @param realized - What the run realized at each path under `root`
 * @returns True when the pointer raises no doubt about the run's reads
 */
function pulledPointerReadAsItsOid(pointer: LfsPointer, root: string, realized: RealizedContentKeys): boolean {
  if (!pointer.pulled || pointer.extended || relativeEscapesRoot(safePath.relative(root, pointer.absolutePath))) return true;
  const read = realized(pointer.absolutePath);
  if (read?.contentKey == null) return true;
  const { keyKind, hex } = contentKeyParts(read.contentKey);
  return keyKind === 'sha256' && hex === pointer.lfsOid;
}

/**
 * Whether VAT's cache root ({@link vatCacheRoot}) is `root` or lies beneath it: the run then writes
 * its own state (the store, the parse cache) inside the tree it scans. The one answer for the
 * operator's notice ({@link noticeCacheRootInsideTree}) and for whether a read-only run may keep
 * what it reads there (`withRunContext`).
 *
 * @param root - The tree a run scans, absolute or relative to cwd
 */
export function cacheRootInsideTree(root: string): boolean {
  const tree = `${toForwardSlash(safePath.resolve(root)).replace(/\/$/u, '')}/`;
  return `${toForwardSlash(vatCacheRoot())}/`.startsWith(tree);
}

/**
 * Tell the operator, once, when the cache root sits inside the tree being
 * scanned — a relative `VAT_CACHE_DIR` in a CI workspace, typically, or the
 * default `<tmpdir>/.vat-cache` when the scanned tree contains the temp
 * directory. The message names whichever chose the root. The cache
 * then lives among the files VAT scans and a CI cache save carries it beside
 * the checkout; `$RUNNER_TEMP/vat-cache` is the place for it in GitHub Actions. A notice,
 * not a refusal: the run is still correct.
 *
 * @param root - The absolute corpus root
 */
function noticeCacheRootInsideTree(root: string): void {
  if (!cacheRootInsideTree(root)) return;
  const cacheRoot = vatCacheRoot();
  const configured = process.env[VAT_CACHE_DIR_ENV];
  const chosenBy = configured === undefined || configured === ''
    ? `The default cache root (${cacheRoot}, under the temp directory) is inside the scanned tree ${root}. Set ${VAT_CACHE_DIR_ENV} to a directory`
    : `${VAT_CACHE_DIR_ENV} (${cacheRoot}) is inside the scanned tree ${root}. Point it at a directory`;
  noticeToOperator(
    'store',
    `${chosenBy} outside the checkout (in GitHub Actions, $RUNNER_TEMP/vat-cache) so the cache is neither scanned nor saved with the tree.`,
    cacheRoot,
  );
}

/** How long a connection waits on a lock: the backend's own option, and only it. */
type StorePatience = Pick<ProjectionSqlite.SqliteStoreOptions, 'busyTimeoutMs'>;

/**
 * Load the selected backend, or throw its `BACKEND_UNAVAILABLE` refusal when it is uninstalled.
 *
 * 🪤 Only `ERR_MODULE_NOT_FOUND` means "not installed". A Node older than
 * 22.13.0 has no `node:sqlite` at all and fails with a *different* code, which
 * must propagate as itself: "install this package" would be the wrong repair
 * for "upgrade Node", and diagnosing a version floor as a missing dependency
 * sends a user round a loop that cannot terminate.
 *
 * ## A damaged store file is a miss, not a failed run
 *
 * The store is a cache, and with `VAT_CACHE_DIR` it is one CI saves and
 * restores — so a truncated, corrupt or not-a-database `projection.db` is a
 * real input, not a defect. When the backend reports an EXISTING file it
 * could not open as a database (`isStoreUnopenableError`), the operator is told
 * once on stderr (the path and SQLite's own error), the file is discarded and a
 * fresh store opened in its place; if that fails too, the run carries on with no
 * store, saying so.
 *
 * 🪤 Only the open is forgiven. Any other open failure (a lock, a permission, a path SQLite cannot open,
 * a full disk) still throws, and a store that fails MID-RUN on a read or write
 * still surfaces through `populate()` — a cache that silently stops working is
 * how a week of full-price runs goes unnoticed.
 *
 * @param patience - How long the connection waits on a lock: `undefined` for
 *   the store's own busy timeout (the run's connection), zero for its questions'
 * @returns The opened store — the engine-free port, which is all the backend's
 *   factory returns, so the population path has no query to grow — or
 *   `undefined` when a damaged store could not be replaced
 */
async function loadStore(patience: StorePatience | undefined): Promise<FactStore | undefined> {
  const backend = await loadBackend();
  try {
    return openBudgetedStore(backend, patience);
  } catch (error) {
    if (!backend.isStoreUnopenableError(error)) throw error;
    return replaceUnopenableStore(backend, error, patience);
  }
}

/**
 * Open the backend's store under the CLI's byte budgets, one per stored tier.
 *
 * The one place the CLI states the bounds: the backend requires all three, and all
 * the first open and the replacement of a damaged file open under the same ones.
 *
 * @param backend - The loaded backend
 * @param patience - The connection's busy timeout, as {@link loadStore} was asked
 * @returns The opened store
 */
function openBudgetedStore(backend: typeof ProjectionSqlite, patience: StorePatience | undefined): FactStore {
  return backend.openSqliteFactStore({
    ...patience,
    blobTierBudgetBytes: backend.DEFAULT_BLOB_TIER_BUDGET_BYTES,
    rowSetTierBudgetBytes: backend.DEFAULT_ROW_SET_TIER_BUDGET_BYTES,
    reduceTierBudgetBytes: backend.DEFAULT_REDUCE_TIER_BUDGET_BYTES,
  });
}

/**
 * Discard the store file `error` names and open a fresh one, telling the operator.
 *
 * @param backend - The loaded backend
 * @param error - Its refusal to open the existing file
 * @param patience - The fresh connection's busy timeout, as {@link loadStore} was asked
 * @returns The fresh store, or `undefined` when it could not be replaced
 */
function replaceUnopenableStore(
  backend: typeof ProjectionSqlite,
  error: ProjectionSqlite.StoreUnopenableError,
  patience: StorePatience | undefined,
): FactStore | undefined {
  try {
    backend.discardStoreDatabase(error.databasePath);
    const store = openBudgetedStore(backend, patience);
    noticeToOperator('store', `${error.message}. Discarded it and started an empty projection store; this run populates without a warm cache.`, error.databasePath);
    return store;
  } catch (retryError) {
    const reason = retryError instanceof Error ? retryError.message : String(retryError);
    noticeToOperator('store', `${error.message}. Could not replace it (${reason}); this run populates without a projection store.`, error.databasePath);
    return undefined;
  }
}

/**
 * What hydration fills a run database from: the run's own query projection, where its
 * `blob_references` come from (a stored source carries the store the hit read), and the data stage's
 * source for each row-set table the plan names.
 */
interface RunHydrationSources {
  /** The run's populated query projection: every relation's rows but `blob_references`. */
  readonly projection: QueryProjection;
  /** Where `blob_references` come from: the run's own rows, or the store the hit read, for its keys. */
  readonly blobReferences: QueryReferenceSource;
  /**
   * Each named row-set table's source, from the data stage: the rows in hand (store off) or a copy
   * from the store for exactly the run's `facts` row sets. Empty when the plan names none.
   */
  readonly rowSets: ReadonlyMap<RowSetTableName, RowSetSource>;
}

/**
 * Hydrate the run database from one run's population: the one handle SQL runs on,
 * holding exactly the projection tables the plan names, each with this run's rows.
 *
 * 🔑 **This is what keeps the query surface an ANSWER rather than a privilege.**
 * A caller with no store selected — CI's first run, or a developer who never set
 * the selector — still gets the same SQL over the same schema; the fact store
 * only makes the second run cheap. Without it, "what does this tree contain"
 * would be answerable only where a cache happened to exist, and two callers
 * would hold differently-shaped views of one tree.
 *
 * 🚨 The rows are the run's own — its projection, or on a store hit the store's
 * rows for exactly the content keys the hit admitted, copied inside SQLite —
 * never the store at large: the shared store holds every other repository's rows
 * too. A relation the plan does not name is absent, so a statement reaching it is refused.
 *
 * Nothing survives the close.
 *
 * @param sources - The run's projection and its `blob_references` source
 * @param plan - The relations to hydrate, by SQL name
 * @returns The open run database; close it when done
 * @throws Error When the projection has no root row: a driver invariant, since
 *   `populate()` adds exactly one, and without it there is no id to file the
 *   extent-scoped rows under
 */
export async function hydrateRunDatabase(
  sources: RunHydrationSources,
  plan: Pick<HydrationPlan, 'relations'>,
): Promise<ProjectionSqlite.RunDatabase> {
  const { projection } = sources;
  // The key is read OFF the projection rather than re-derived from the root.
  // The driver mints `roots.id` with `rootIdFor` and every
  // `resolution_contexts.rootId` is a foreign key into it, so taking it from
  // the rows means the key provably describes them.
  const rootId = projection.roots[0]?.id;
  if (rootId === undefined) {
    throw new Error(
      'The population produced no root row, so there is no id to file its extent under.'
      + ' This is a driver invariant rather than a user error — `populate()` adds exactly'
      + ' one, and a projection without it cannot be stored or queried.',
    );
  }
  const specOf = new Map(storedRelationSpecs().map((spec) => [spec.name, spec]));
  const relations = new Map(plan.relations.map((name) => {
    const spec = specOf.get(name);
    if (spec === undefined) throw new Error(`"${name}" is not a stored relation, so hydration has no rows for it.`);
    return [name, relationSource(sources, spec)] as const;
  }));
  return (await loadBackend()).hydrateRunDatabase({ rootId, relations });
}

/**
 * Where one stored relation's rows come from. `blob_references` is the one projection table the
 * query projection does not hold in full: its source is the population's, every other projection
 * table's the projection's own rows. A row-set table's is the data stage's.
 *
 * @param sources - The run's sources
 * @param spec - The relation's registry entry
 * @returns Its source
 * @throws Error For a row-set table the data stage gave no source for: the plan names one only
 *   beside the demand that runs the stage, so this is a lane invariant, never a user error
 */
function relationSource(sources: RunHydrationSources, spec: StoredRelationSpec): ProjectionSqlite.RelationSource {
  if (!isProjectionTable(spec)) {
    const source = sources.rowSets.get(spec.key);
    if (source === undefined) throw new Error(`"${spec.name}" is a row-set table the data stage gave no source for.`);
    return source;
  }
  if (spec.key !== 'blobReferences') return { rows: sources.projection[spec.key] };
  return sources.blobReferences;
}

/**
 * The variable a TEST names query attempts with (`1`, or `1,2`): at the data stage's write point of
 * each listed attempt, the run's first `facts` row set is evicted from the store, as the row-set
 * budget would, so the copy that follows finds it gone. Honoured only in a test process
 * ({@link TEST_USER_STATE_UNDER} set); no user sets it.
 */
export const TEST_EVICT_ROW_SET_ENV = 'VAT_TEST_EVICT_ROW_SET';

/** As {@link TEST_EVICT_ROW_SET_ENV}, at the point just before `data__values` reads its nodes. */
export const TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV = 'VAT_TEST_EVICT_ROW_SET_BEFORE_VALUES';

/** As {@link TEST_EVICT_ROW_SET_ENV}, at the point just before a resolve step's declared read reads the store. */
export const TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV = 'VAT_TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ';

/**
 * The test seam for a reduce-tier eviction between validation and copy: on each listed attempt, the first
 * stored answer a step is about to read the rows of is evicted from the store first, as the reduce budget would.
 */
export const TEST_EVICT_REDUCE_BEFORE_COPY_ENV = 'VAT_TEST_EVICT_REDUCE_BEFORE_COPY';

/**
 * The test seam for a failed reduce write: on each listed attempt, the run's write of reduce answers (and
 * its re-stamp of the keys it holds) throws before it reaches the store.
 */
export const TEST_FAIL_REDUCE_WRITE_ENV = 'VAT_TEST_FAIL_REDUCE_WRITE';

/**
 * The data stage's seams for one query attempt: {@link NO_DATA_STAGE_SEAMS} unless a test process
 * listed this attempt in {@link TEST_EVICT_ROW_SET_ENV}, {@link TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV} or
 * {@link TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV}, {@link TEST_EVICT_REDUCE_BEFORE_COPY_ENV} or {@link TEST_FAIL_REDUCE_WRITE_ENV}
 * and the run has a store. The eviction is the backend's `./testing` function, never a port member.
 *
 * @param store - The run's store, or `undefined` with the store off
 * @param attempt - The query attempt, from 1
 * @returns The seams
 */
export async function dataStageSeamsFor(store: FactStore | undefined, attempt: number): Promise<DataStageSeams> {
  const inTest = (process.env[TEST_USER_STATE_UNDER]?.trim() ?? '') !== '';
  const afterWrite = attemptListed(TEST_EVICT_ROW_SET_ENV, attempt);
  const beforeValues = attemptListed(TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV, attempt);
  const beforeDeclaredRead = attemptListed(TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV, attempt);
  const beforeReducedRead = attemptListed(TEST_EVICT_REDUCE_BEFORE_COPY_ENV, attempt);
  const failReducedWrite = attemptListed(TEST_FAIL_REDUCE_WRITE_ENV, attempt);
  if (store === undefined || !inTest || (!afterWrite && !beforeValues && !beforeDeclaredRead && !beforeReducedRead && !failReducedWrite)) return NO_DATA_STAGE_SEAMS;
  const { evictReduceForTest, evictRowSetForTest } = await import('@vibe-agent-toolkit/projection-sqlite/testing');
  const evictFirst = (facts: readonly RowSetId[]): void => {
    const [first] = facts;
    if (first !== undefined) evictRowSetForTest(store, first);
  };
  return {
    afterWrite: afterWrite ? evictFirst : NO_DATA_STAGE_SEAMS.afterWrite,
    beforeValues: beforeValues ? evictFirst : NO_DATA_STAGE_SEAMS.beforeValues,
    beforeDeclaredRead: beforeDeclaredRead ? evictFirst : NO_DATA_STAGE_SEAMS.beforeDeclaredRead,
    beforeReducedRead: beforeReducedRead
      ? (keys) => {
        const [first] = keys;
        if (first !== undefined) evictReduceForTest(store, first);
      }
      : NO_DATA_STAGE_SEAMS.beforeReducedRead,
    beforeReducedWrite: failReducedWrite
      ? () => {
        // Shaped as node:sqlite reports a busy database (its own code, not a VAT one, and SQLITE_BUSY). On a write
        // that files answers it fails the run; on a re-stamp alone the data stage reports it as not landed, as the backend does.
        const nodeSqliteCode = 'ERR_SQLITE_ERROR';
        throw Object.assign(new Error(`${TEST_FAIL_REDUCE_WRITE_ENV}: the reduce write was made to fail`), { code: nodeSqliteCode, errcode: 5 });
      }
      : NO_DATA_STAGE_SEAMS.beforeReducedWrite,
  };
}

/**
 * Whether the comma-separated attempt list in `variable` names `attempt`.
 *
 * @param variable - The environment variable
 * @param attempt - The attempt
 * @returns True when listed
 */
function attemptListed(variable: string, attempt: number): boolean {
  return (process.env[variable] ?? '').split(',').some((entry) => entry.trim() === String(attempt));
}

/**
 * Open a compile-only probe over the full queryable schema, derived relations
 * included — for checking statements BEFORE any population or lens has run.
 *
 * ⚠️ Not {@link hydrateRunDatabase}: that database has no table for a relation
 * the run did not hydrate or a lens did not fill, which is how one is refused.
 *
 * @returns An open probe; close it when done
 */
export async function openCompileProbe(): Promise<ProjectionSqlite.ProjectionCompileProbe> {
  return (await loadBackend()).openProjectionCompileProbe();
}

/**
 * Whether a running VAT has the projection store in `directory` open — asked of
 * the backend, which owns the database file's name and its locking.
 *
 * @param directory - A store directory
 * @returns True when another connection holds its database open
 */
export async function storeInUse(directory: string): Promise<boolean> {
  return (await loadBackend()).isStoreInUse(directory);
}

/**
 * Load the selected backend module, or throw its `BACKEND_UNAVAILABLE` refusal when it is uninstalled.
 *
 * @returns The backend's module namespace
 */
async function loadBackend(): Promise<typeof ProjectionSqlite> {
  // `node:sqlite` emits one ExperimentalWarning as it loads, even on a Node that
  // needs no flag for it. `projection-sqlite` refuses to suppress that itself —
  // correctly, since a blanket NODE_NO_WARNINGS hides real warnings — and
  // assigns the filter to whichever caller turns the backend on by default.
  // That caller is this module, and this import is the boundary.
  //
  // Restored immediately afterwards: the warning fires at module evaluation, so
  // holding the filter open any longer would start hiding warnings this import
  // did not cause.
  const restoreWarnings = installSqliteWarningFilter();
  try {
    return await import('@vibe-agent-toolkit/projection-sqlite');
  } catch (error) {
    const floor = nodeSqliteFloorFailure(error);
    if (floor !== undefined) throw floor;
    if (!isModuleMissing(error)) throw error;
    // Thrown into the verb's own catch, which publishes BACKEND_UNAVAILABLE in its shape.
    throw missingBackendError(PROJECTION_STORE_BACKEND);
  } finally {
    restoreWarnings();
  }
}

/**
 * The legible failure for "your Node is too old", or `undefined` when this is
 * some other failure — including "the package is absent".
 *
 * Exported, and returning the error rather than throwing it, so the DIAGNOSIS
 * is unit-testable without a mocked dynamic import. A test cannot make a mocked
 * `import()` reject with a plain `{ code }` — the test runner wraps whatever a
 * module factory throws in its own error, so the code never survives to be
 * read — and the branch's whole value is the message it produces.
 *
 * 🪤 The two are **different error codes**, and only one of them reaches
 * {@link isModuleMissing}. `@vibe-agent-toolkit/projection-sqlite` imports
 * `node:sqlite`, which loads unflagged from Node 22.13.0 (it was added in 22.5.0
 * behind `--experimental-sqlite`); on 22.0–22.12 an ordinary import fails
 * with `ERR_UNKNOWN_BUILTIN_MODULE`, not `ERR_MODULE_NOT_FOUND`. Without this
 * branch the user gets a bare `No such built-in module: node:sqlite` — which
 * names neither the version floor nor the fix.
 *
 * ⚠️ It is reachable on an ordinary run and is not a corner: the query lane has
 * always run its SQL on {@link hydrateRunDatabase}, store selected or not, so
 * `node:sqlite` is required on a default `vat resources query` whichever way
 * the lane resolves its store.
 *
 * 🪤 `check` reaches a store only when the project declares checks for it to
 * evaluate, so a repo with none never loads the backend; `query` alone
 * establishes the floor.
 *
 * ✅ **VAT's declared floor is `>=22.16.0` (raised past 22.13.0 for
 * `StatementSync.columns()`), so this does not fire on a SUPPORTED Node.** The branch stays load-bearing
 * for the Node that is merely *installed* rather than supported — `engines` is
 * a warning in npm and nothing at all under most runners, so a user on 22.4
 * still reaches this and still deserves to be told which number is wrong.
 *
 * The repair stays distinct from the missing-package one on purpose:
 * "install this package" is the wrong instruction for "upgrade Node", and
 * sending someone round that loop cannot terminate.
 *
 * @param error - Whatever the dynamic import threw
 * @returns The error to raise when Node itself lacks the builtin; `undefined`
 *   when this failure is something else and the caller should keep diagnosing
 */
export function nodeSqliteFloorFailure(error: unknown): Error | undefined {
  const isFloor =
    typeof error === 'object'
    && error !== null
    && 'code' in error
    && (error as { code?: unknown }).code === UNKNOWN_BUILTIN_MODULE;
  if (!isFloor) return undefined;
  return new Error(
    'The projection store needs `node:sqlite`, which this Node does not have.'
    // States the NODE fact (when the module arrived), never VAT's floor. The
    // floor lives in `engines.node` and `vat doctor` derives it from there
    // precisely so it has one home; restating it in a string would be the
    // second copy that change exists to remove, and it would go stale silently
    // the next time the floor moves.
    + ` \`node:sqlite\` loads unflagged from Node 22.13.0 (added in 22.5.0 behind`
    + ` \`--experimental-sqlite\`) — you are on ${process.version}.`
    + ' Upgrade Node to the floor `vat doctor` reports. Installing a package will not help:'
    + ' the module is built into Node, not published to npm.',
  );
}

/**
 * The population scope this async context is already inside, if any.
 *
 * `AsyncLocalStorage` and not a module-level variable, for the reason
 * `withGitSnapshotCache` uses one: a scope has to end when its own frame ends
 * and not when some other frame happens to finish, and a plain binding would
 * leak the outer scope into anything that ran after it in the same tick.
 */
const populationScope = new AsyncLocalStorage<ActivePopulationScope>();

/**
 * What an open scope publishes to the scopes nested inside it.
 *
 * 🪤 A WRAPPER around the opened cache rather than the cache itself: a scope
 * that opened nothing is still a scope, and storing its `undefined` bare would
 * make `getStore()` answer `undefined` for both "no scope above me" and "a scope
 * above me with no store" — two states that take opposite actions.
 */
interface ActivePopulationScope {
  /**
   * What the enclosing scope opened, or `undefined` if it opened nothing. Opened
   * on first ask (a scope's store is opened by its first consumer), and the same
   * answer every later time, a refusal included.
   */
  readonly opened: () => Promise<OpenedPopulationCache | undefined>;
  /**
   * The store key of a root, or `null` where git cannot key it (told once), asked
   * once per root per scope: the run's own connection and its stored-document
   * questions' connection ({@link openQuestionCache}) key one tree with one
   * answer, a failed one included, which the snapshot memo does not hold.
   */
  readonly keyOf: (root: string) => GitTreeKey | null;
}

/**
 * The already-open cache this scope may join, or `undefined` to open its own.
 *
 * Wrapped in a one-field object rather than returned bare, because `undefined`
 * is a legitimate thing to JOIN — a run with the store off — and a bare return
 * could not tell that from "open your own".
 *
 * @param active - The scope already open in this async context
 * @param root - The corpus root the nested caller named
 * @returns The cache to reuse (possibly `undefined`), or `undefined` to open
 */
function joinableCache(
  active: OpenedPopulationCache | undefined,
  root: string,
): { readonly cache: PopulationCache | undefined } | undefined {
  // No store in this process, so there is nothing to key and every scope's
  // answer is the same `undefined`. Also keeps uncached nesting free: no
  // snapshot, no `gitFindRoot`.
  if (!projectionStoreSelected()) return { cache: undefined };
  // Selected, but the enclosing scope could not key its own root — outside a
  // readable repository. That says nothing about THIS root, so ask again.
  if (active === undefined) return undefined;
  // Memoized by the enclosing `withGitSnapshotCache` bracket, so a map lookup
  // for a repository it has visited and a real snapshot only for one it has not.
  const snapshot = gitTreeKey({ cwd: root });
  // 🔑 The tree hash, never "a scope is open". An extent is filed under
  // `(rootId, treeHash)`, so a lane in another repository handed this one's hash
  // would file its extent under a key that does not describe it — silently. Two
  // roots inside ONE repository do share a hash: the key covers the repository.
  return snapshot.ok && snapshot.hash === active.cache.treeHash ? { cache: active.cache } : undefined;
}

/** The scope's store, opened on first ask: the cache, or `undefined` when there is none to give. */
type PopulationCacheOf = () => Promise<PopulationCache | undefined>;

/**
 * Run the work inside a scope whose store is opened on its first ask, and closed
 * when the scope ends if it was opened.
 *
 * A close that fails never decides the outcome. When the work threw, its error
 * is the one rethrown and the close failure is told to the operator — a
 * `finally` that let the close throw would replace the real error. When the
 * work finished, the store is a cache: its result stands, and a close the
 * store or the OS refused (a checkpoint hitting a full disk, say) is a warning,
 * not a failed verb. A close that throws something no OS or SQLite raised is
 * a defect and still surfaces after a successful run.
 *
 * @param options - Where the corpus is
 * @param options.root - The absolute corpus root
 * @param work - Given the scope's store, opened on first ask
 * @returns Whatever `work` returned
 */
function runOwnedScope<T>(
  options: { root: string },
  work: (cacheOf: PopulationCacheOf) => Promise<T>,
): Promise<T> {
  let opening: Promise<OpenedPopulationCache | undefined> | undefined;
  const opened = (): Promise<OpenedPopulationCache | undefined> => (opening ??= openPopulationCache(options));
  const keys = new Map<string, GitTreeKey | null>();
  const keyOf = (root: string): GitTreeKey | null => {
    const held = keys.get(root);
    if (held !== undefined) return held;
    const key = storeKeyOrNotice(root);
    keys.set(root, key);
    return key;
  };
  // Registered even when nothing is opened, so a nested scope can tell "no
  // store in this process" from "no scope above me" — and so the nested scope
  // stays inside THIS scope's git-snapshot memo either way.
  return runThenClose(() => populationScope.run({ opened, keyOf }, () => work(async () => (await opened())?.cache)), () => opening);
}

/**
 * Run `work`, then close the store `opening` names if it opened one, through
 * the one close contract every connection to the store shares
 * ({@link closeTellingOperator}): a close that fails never decides the outcome.
 * The run's own connection closes this way ({@link runOwnedScope}), and so does
 * its stored-document questions' ({@link openQuestionCache}).
 *
 * @param work - The work the store served
 * @param opening - The store's open, read after `work` ends, or `undefined` when nothing asked
 * @returns Whatever `work` returned
 */
export async function runThenClose<T>(
  work: () => Promise<T>,
  opening: () => Promise<OpenedPopulationCache | undefined> | undefined,
): Promise<T> {
  let result: T;
  try {
    result = await work();
  } catch (error) {
    await closeTellingOperator(await openedOrNone(opening()), { workFailed: true });
    throw error;
  }
  await closeTellingOperator(await openedOrNone(opening()), { workFailed: false });
  return result;
}

/**
 * The store a scope opened, if its first ask opened one. A store that refused to
 * open has nothing to close: its refusal was its asker's.
 *
 * @param opening - The scope's open, or `undefined` when nothing asked
 * @returns The opened store, or `undefined`
 */
async function openedOrNone(opening: Promise<OpenedPopulationCache | undefined> | undefined): Promise<OpenedPopulationCache | undefined> {
  if (opening === undefined) return undefined;
  const [settled] = await Promise.allSettled([opening]);
  return settled?.status === 'fulfilled' ? settled.value : undefined;
}

/**
 * Close a scope's store; a failure is told on stderr instead of thrown — see
 * {@link runOwnedScope} for when, and for the one case that still throws.
 *
 * @param opened - The scope's store, if it opened one
 * @param outcome - Whether the scope's work had already failed
 */
async function closeTellingOperator(opened: OpenedPopulationCache | undefined, outcome: { readonly workFailed: boolean }): Promise<void> {
  try {
    await opened?.close();
  } catch (error) {
    const raisedBySystem = error instanceof Error && typeof (error as { code?: unknown }).code === 'string';
    if (!raisedBySystem && !outcome.workFailed) throw error;
    const reason = error instanceof Error ? error.message : String(error);
    noticeToOperator(
      'store',
      `The projection store did not close cleanly (${reason}). `
      + (outcome.workFailed ? 'Reporting the run\'s own failure instead.' : 'The run\'s result stands; the next run reads the cache as it was left.'),
    );
  }
}

/**
 * The scope for `work`: the enclosing one's store when it may be joined, else a
 * scope of its own.
 *
 * @param options - Where the corpus is
 * @param options.root - The absolute corpus root
 * @param work - Given the scope's store, opened on first ask
 * @returns Whatever `work` returned
 */
function withPopulationScope<T>(
  options: { root: string },
  work: (cacheOf: PopulationCacheOf) => Promise<T>,
): Promise<T> {
  try {
    const active = populationScope.getStore();
    if (active !== undefined) {
      // 🪤 No new git bracket on either path: an inner scope stays inside the
      // outer one's memo, which is where the deduplication lives. A fresh bracket
      // here would start an empty memo and re-snapshot the same repository — a
      // dedupe that does nothing while looking exactly like one that works.
      return active.opened().then((opened) => {
        const joinable = joinableCache(opened, options.root);
        return joinable === undefined ? runOwnedScope(options, work) : work(() => Promise.resolve(joinable.cache));
      });
    }
    // ONE git snapshot for the whole scope, and this is the level that gets it:
    // `openPopulationCache` takes one to derive the store key, and the crawl that
    // runs inside `work` takes another to enumerate the extent — same repository,
    // sequentially, ~195 ms and ~159 ms measured on a large monorepo.
    //
    // The correctness half matters more than the saving. Taken separately, a
    // working-tree edit landing between them makes the two snapshots DIFFERENT
    // answers, and the extent from the second is then filed under the key from the
    // first: a cache entry whose key does not describe its contents, written
    // silently. The bracket closes that race rather than merely deduplicating.
    //
    // Opened here rather than around either consumer because it must enclose BOTH
    // — a bracket opened deeper than one of them dedupes nothing while looking
    // exactly like a bracket that works. Every CLI entry into the projection lane
    // reaches the store through this scope, and a run holds one OUTSIDE all of
    // them, which the nesting above is what makes safe.
    //
    // And the notice scope: the "cannot key this root" notice is printed once per root per
    // command run — this outermost scope's ledger, which every nested scope joins.
    return withNoticeLedger(() => withGitSnapshotCache(() => runOwnedScope(options, work)));
  } catch (error) {
    return Promise.reject(error as Error);
  }
}

/**
 * Run one VAT run's work in a projection-store scope whose store is opened by
 * its first consumer rather than up front.
 *
 * For a run that may finish without enumerating anything: a phase that refuses
 * at its own guards, or finds nothing to check, never opens the store or takes
 * the snapshot that keys it, so its refusal text and stderr are its own. A store
 * that will not open rejects its first asker, and every later asker with the same
 * error (`withRunContext` makes that the run's one refusal). Otherwise the same scope as {@link withPopulationCache}: one
 * snapshot memo, one notice ledger, and nested scopes join it.
 *
 * @param options - Where the corpus is
 * @param options.root - The absolute corpus root
 * @param work - Given the scope's store, opened on first ask
 * @returns Whatever `work` returned
 */
export function withLazyPopulationCache<T>(
  options: { root: string },
  work: (cacheOf: PopulationCacheOf) => Promise<T>,
): Promise<T> {
  return withPopulationScope(options, work);
}

/**
 * Run one command's work with a projection store open for its whole duration,
 * and closed however it ends.
 *
 * A scope rather than a bare open/close pair, because the store must outlive the
 * call that builds a population source and not merely the call that uses it: the
 * inventory extractor MEMOIZES its population provider and may reach it well
 * after the frame that supplied it has returned. A store closed at the end of
 * that frame would be closed under its own consumer.
 *
 * It is also the `withGitSnapshotCache` bracket for the work inside it, so the
 * key and the extent filed under it come from ONE git snapshot — see the note
 * in the body.
 *
 * `undefined` on a run with no store selected, which is the shape every
 * population lane wants: no store means re-derive, not fail.
 *
 * ⚠️ A caller that wants to run SQL must NOT query this store. It is one
 * database per VAT release, shared by every root on the machine, so arbitrary
 * SQL over it answers from other repositories — see `projection-query.ts`.
 * That is also why this is the ONLY scope over the opened store: there is no
 * separate "opened handle" bracket for a caller wanting more than the cache,
 * because there is nothing legitimate for such a caller to want.
 *
 * ## 🔑 It NESTS, and the outermost scope wins
 *
 * A scope opened inside another over the same repository **joins** it: same
 * cache by identity, no second database, no second `git write-tree`, and the
 * inner scope does not close what it did not open. That lets an orchestrator
 * hold one bracket over a whole run (`vat validate` does) while each lane
 * underneath keeps its own and stays correct run alone. Reuse is gated on the
 * TREE HASH, never on "a scope is open" — see {@link joinableCache}.
 *
 * ⚠️ The whole nest shares ONE snapshot, so work that must see its own edits as
 * they land must not run inside a single scope. That is why a hoist is a
 * decision rather than a refactor.
 *
 * @param options - Where the corpus is
 * @param options.root - The absolute corpus root
 * @param work - Given the cache, or `undefined` when there is none to give
 * @returns Whatever `work` returned
 */
export function withPopulationCache<T>(
  options: { root: string },
  work: (cache: PopulationCache | undefined) => Promise<T>,
): Promise<T> {
  return withPopulationScope(options, async (cacheOf) => work(await cacheOf()));
}
