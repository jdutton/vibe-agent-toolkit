/**
 * The **per-run** content cache: one read, one SHA-256, per file read from disk per population; a
 * file git holds is read by its object id, never hashed.
 *
 * ## The defect this exists for
 *
 * `readContentWithKey` caches nothing — every call is a fresh `readFile` plus a
 * fresh digest. A path realized by both the git extent and the filesystem extent
 * was therefore read and hashed **twice**, and `blob-population.ts` then read it
 * a **third** time to parse it. Measured on this repository: base pass 1 12.9s
 * (filesystem 8.2s, git 4.4s) plus ~13s of blob population, over a 40.8 MB
 * corpus that is 4,882 files. The corpus bytes were traversed ~3× per run.
 *
 * ## Why it is an object threaded through the run, and never a module global
 *
 * A module-level memo would outlive the run: it would leak across two
 * populations in one process (every test file in this package runs in one
 * process), and — the part that is correctness rather than hygiene — two
 * populations of a *changed* tree would silently share bytes, so the second run
 * would describe the first run's corpus. The lifetime of this cache is exactly
 * the lifetime of the `ProjectionBuilder` that holds it, which is exactly one
 * population.
 *
 * ## The key covers the parser kind, not only the path
 *
 * `content-key.ts` states the rule this follows: *a key must cover every input
 * the cached value depends on*. A {@link KeyedContent} is a function of the
 * bytes **and** the parser they route to — `computeContentKey` qualifies the key
 * with the parser kind, because identical bytes at `x.md` and `x.html`
 * legitimately produce different parse results. Keying on the path alone would
 * let a caller asking for the `markdown` reading of a path be served the `html`
 * reading of the same path: a well-formed entry with the wrong contents, the one
 * failure class fail-soft handling explicitly does not cover.
 *
 * The path component is `toForwardSlash(safePath.resolve(path))` — deliberately
 * the **same** spelling `ResourceIdentityMap.idFor` memoizes on, and deliberately
 * **not** a `realpath`. Node's two `realpath` implementations disagree about the
 * casing they return (`realpathSync` preserves the casing asked for, the async
 * one returns the casing on disk), and this module is not the place to add a
 * third opinion about canonicalization. The cost of not resolving symlinks here
 * is that a link and its target are two entries holding the same bytes — a
 * missed saving, never a wrong answer.
 *
 * ## What this changes about mid-run corpus changes — decided, not accidental
 *
 * See {@link RunContentCache.read}. A population now describes **one consistent
 * instant** rather than a smear across whichever contributor read first.
 *
 * ## Memory
 *
 * A file read from disk is held for the whole run and nothing evicts it: its first
 * read is the only copy of the bytes the run describes, and an LRU would make the
 * semantics above depend on eviction order. A file git holds is held only while its
 * read is in flight ({@link isHeldForRun}): asked again, git gives the same bytes for
 * the same object id, whatever has been written to the file since. So a run over a
 * repository holds the text of the files it is working on, and a run that reads the
 * tree from disk (a build, a run with no store) still holds all of it: an open
 * defect in `docs/contributing/known-defects.md`, not a property to rely on.
 */

import { countWork, decodeTextContent, isVatError, relativeEscapesRoot, safePath, TextTooLargeError, toForwardSlash } from '@vibe-agent-toolkit/utils';
import type { GitMember, GitMembers } from '@vibe-agent-toolkit/utils/git';
import { openOnceSync, readTextContent } from '@vibe-agent-toolkit/utils/io';
import { openAhead, type OpensAhead } from '@vibe-agent-toolkit/utils/process';

import {
  type ContentKey,
  decisionId,
  type FileDecision,
  formatContentKey,
  isHeldForRun,
  type KeyedContent,
  keyedFromBytes,
  hasParser,
  type ParserKind,
  readContentWithKey,
  readKeyedBytes,
  refuseContentBySize,
} from '../content-key.js';
import { isParseLimitError, type ParseLimits, resolveParseLimits } from '../parse-limits.js';

import { admitsGitContent, type EnumeratedPath, type FilePlace, placeOfMember } from './crawl-source.js';
import { lookUpPlace, type RunRoot, runRootOf } from './identity.js';
import { OPENS_WORTH_A_THREAD } from './opens-worth-a-thread.js';
import { decideCopy, decideMarkdown } from './router.js';

/**
 * The limits every population parses under. A population takes no limits of its own: its
 * dispatcher, its reads' input cap ({@link RunContentCache}) and the store key that says which
 * cap its rows were derived under all read this one value, so the three cannot disagree. Its
 * `inputBytes` is never above `MAX_DECODABLE_BYTES` (pinned by `projection-content-cache.test.ts`),
 * so a file too large to decode is always one past the cap.
 */
export const POPULATION_PARSE_LIMITS: ParseLimits = resolveParseLimits(undefined);

/**
 * Whether a read was refused by the file's size alone, before a byte was read: too large to
 * decode (`TextTooLargeError`), or a kind a parser reads past the run's input cap. The one test
 * for a realization's `oversize` state, so the eager and the demand-promoted read agree on it.
 *
 * @param error - What a read threw
 * @returns True for a refusal by size
 */
export function isSizeRefusal(error: unknown): boolean {
  return isVatError(error, TextTooLargeError.code) || (isParseLimitError(error) && error.limit === 'inputBytes');
}

/**
 * A run's git members under `root`, resolved once, at the cache's first key or read of a path
 * inside `root`: so membership is fixed before the run reads anything under it, and a run that
 * reads nothing there (a lone path outside the project) never takes the snapshot that decides
 * it. A path outside `root` is never a member: it keys from disk whatever the members are.
 * `resolve` answers `null` for a root whose files all key from disk (not a repository, a declined
 * key).
 */
export interface RunMembersSource {
  /** The root the members were built for, as its caller spells it. */
  readonly root: string;
  /** The members, asked for at most once, each path under the root's real path ({@link RunContentCache.rootOf}). */
  readonly resolve: () => GitMembers | null;
}

/** A run's members ({@link RunMembersSource}), or `null` for a run whose files all key from disk. */
export type RunMembersOf = RunMembersSource | null;

/** A run with no members: every file keys from disk. */
export const NO_GIT_MEMBERS = null;

/** Why a file cannot be opened now: what its open threw. */
interface OpenRefusal {
  readonly refused: unknown;
}

/**
 * What refuses opening a file now, if anything: the one readability probe, made where no read of
 * the file's own bytes is (a member's bytes come from git; a warm admission's from the store),
 * counted as the stat it is. An open and a close, reading nothing: it fails exactly as a disk
 * read's own open would, a Windows sharing lock included, where a permission check (`access`)
 * succeeds. Never waits on a named pipe.
 *
 * Synchronous: an open and a close take microseconds, and a turn of the event loop and a thread per
 * file cost several times that over a whole tree. So nothing else of the process runs between two
 * members of a run that finds every size in the store.
 *
 * With `openedAhead`, "now" is when the helper thread reached the file, earlier in the same
 * derivation: one locked or taken away since is not seen here.
 *
 * @param absolutePath - The file
 * @param openedAhead - Whether a helper thread has already opened it for this probe
 * @returns The refusal, or `null` when the file can be opened
 */
function openRefusal(absolutePath: string, openedAhead: boolean): OpenRefusal | null {
  countWork('fs.stat', 1);
  if (openedAhead) return null;
  try {
    openOnceSync(absolutePath);
    return null;
  } catch (error) {
    return { refused: error };
  }
}

/** A path's member, and the members it was found in. */
interface FoundMember {
  readonly member: GitMember;
  readonly members: GitMembers;
}

/** What one run's cache did, for anyone measuring it. */
export interface ContentCacheStats {
  /** Reads served from an entry already held for the same path. */
  readonly hits: number;
  /** Reads that were not held: a member's, from git or shared with the read of its object in flight, any other file's from disk. */
  readonly misses: number;
  /** Distinct `(path, parserKind)` pairs held. */
  readonly entries: number;
  /** Raw bytes held, summed over the entries: none of a git member's ({@link isHeldForRun}). */
  readonly bytesHeld: number;
}

/** One read of a file. */
interface ContentRead {
  readonly keyed: KeyedContent;
  /** The bytes it was decoded from, or `null` when its decode is plain UTF-8: its content is then their own reading. */
  readonly bytes: Uint8Array | null;
}

/**
 * One population's read-and-key memo.
 *
 * Construct one per run and thread it — `populate` → `ProjectionBuilder` →
 * `ProjectionBase` → a contributor's `RealizationContext` → `collectRealization`,
 * and the blob-derivation stage reads it back off the same base. See the module
 * docstring for why it is not a singleton.
 */
export class RunContentCache {
  /** Each read held for the run ({@link isHeldForRun}), by settled path and parser kind. */
  readonly #entries = new Map<string, ContentRead>();
  readonly #markdownFiles = new Map<string, FileDecision<'markdown'>>();
  readonly #copies = new Map<string, string>();
  readonly #places = new Map<string, Exclude<FilePlace, 'look'>>();
  /**
   * Each size refusal this run gave, by the same key: a file past the cap is
   * refused once per run, by its size and before a byte is read, and every later
   * lane that asks is handed the same refusal rather than a second `stat` and a
   * second count of it. Any other read failure is not held (see {@link read}).
   */
  readonly #refused = new Map<string, unknown>();
  #hits = 0;
  #misses = 0;
  #bytesHeld = 0;
  readonly #membersOf: RunMembersOf;
  readonly #roots = new Map<string, RunRoot>();
  /** The members, or why resolving them threw: asked once per run, a failure held and rethrown, never retried. */
  #members: { readonly members: GitMembers | null } | { readonly failed: unknown } | undefined;
  /**
   * Each member read in flight, by its member key, so the lanes that ask for one object together, at
   * whatever paths, read it from git once; each path still passes its own admission.
   */
  readonly #memberReads = new Map<string, Promise<ContentRead>>();
  /** The size of each member the store already holds facts of, by member key ({@link learnSizes}): git is asked for no other. */
  readonly #storedSizes = new Map<ContentKey, number>();
  /** {@link openRefusal}'s answer by resolved path: one probe (one `fs.stat`) per file per run, whichever lane asks. */
  readonly #openRefusals = new Map<string, OpenRefusal | null>();
  /** The members being opened in a helper thread, while a population that will probe them runs. */
  #opensAhead: OpensAhead | undefined;

  /**
   * @param membersOf - The run's git members ({@link RunMembersOf}). Required: a run that keys
   *   every file from disk says so with {@link NO_GIT_MEMBERS}
   */
  constructor(membersOf: RunMembersOf) {
    this.#membersOf = membersOf;
  }

  /**
   * A root of this run, settled once per spelling: a second lane that names it costs no `realpath`.
   *
   * @param root - The root, in any spelling
   */
  rootOf(root: string): RunRoot {
    const resolved = safePath.resolve(root);
    const held = this.#roots.get(resolved);
    if (held !== undefined) return held;
    const settled = runRootOf(resolved);
    this.#roots.set(resolved, settled);
    // Its real path is its own real path.
    this.#roots.set(settled.real, { ...settled, typed: settled.real });
    return settled;
  }

  /** `path` under its members' root's real path when it was asked by the typed one, so one file is one entry however it was reached. */
  #settled(path: string): string {
    const resolved = toForwardSlash(safePath.resolve(path));
    if (this.#membersOf === null) return resolved;
    const { real, typed } = this.rootOf(this.#membersOf.root);
    if (real === typed) return resolved;
    const relative = safePath.relative(typed, resolved);
    return relativeEscapesRoot(relative) ? resolved : safePath.join(real, relative);
  }

  /**
   * Take the packager's record of the files it copied, each copy by its forward-slashed path with its
   * source, so that {@link markdownFile} judges a copy by its source: its own name may not say what it holds.
   */
  noteCopies(sources: ReadonlyMap<string, string>): void {
    for (const [copy, source] of sources) {
      this.#copies.set(copy, source);
      this.#markdownFiles.delete(copy);
    }
  }

  /** `decideMarkdown`, asked once per path per run: it looks up where the file really lies. */
  markdownFile(path: string): FileDecision<'markdown'> {
    const absolutePath = safePath.resolve(path);
    let file = this.#markdownFiles.get(absolutePath);
    if (file === undefined) {
      const source = this.#copies.get(absolutePath);
      file = source === undefined ? decideMarkdown(absolutePath) : decideCopy(absolutePath, this.markdownFile(source));
      this.#markdownFiles.set(absolutePath, file);
    }
    return file;
  }

  #cacheKey(file: FileDecision): string {
    return cacheKey(this.#settled(file.path), file);
  }

  /**
   * How this run ACTUALLY keys the files under `root` that git holds: by their object IDs (`'git'`)
   * or by a hash of their disk bytes (`'disk'`). Two runs that differ here file one path under
   * different content keys, so a stored extent answers only runs of its own kind.
   *
   * Derived from the members the run resolved, never from what it was configured with: a run built
   * with {@link NO_GIT_MEMBERS}, a `root` the members' root neither holds nor lies inside, and
   * members that resolved to none (a declined key; a partial clone, or a repository git could not
   * say is not one, on a git that cannot refuse a lazy fetch) all key every file from disk. Asking
   * resolves the members, as a first read under their root would, and rethrows a failed resolve.
   *
   * @param root - The root whose files are asked about
   * @returns `'git'` when files under `root` key by object ID, `'disk'` when every one keys from disk
   */
  memberKeysUnder(root: string): 'git' | 'disk' {
    const source = this.#membersOf;
    if (source === null) return 'disk';
    const [members, asked] = [this.rootOf(source.root).real, this.rootOf(root).real];
    const overlaps = !relativeEscapesRoot(safePath.relative(members, asked)) || !relativeEscapesRoot(safePath.relative(asked, members));
    if (!overlaps) return 'disk';
    return this.#resolvedMembers() === null ? 'disk' : 'git';
  }

  /**
   * Learn, in one read of the store, the size of every member under `root` it already holds, of
   * those that can be git content ({@link admitsGitContent}): the size is a fact of the object, so
   * {@link key} asks git only for an object new to the store. A run whose files key from disk
   * learns nothing.
   *
   * @param root - The root about to be keyed
   * @param kindOf - The parser a path's bytes are handed to, by absolute path
   * @param sizesOf - The stored byte size of each of these keys the store holds
   * @returns Whether the store lacks such a member a parser reads: one this run will parse, unless it is refused
   */
  async learnSizes(
    root: string,
    kindOf: (absolutePath: string, place: FilePlace) => ParserKind,
    sizesOf: (keys: readonly ContentKey[]) => Promise<ReadonlyMap<ContentKey, number>>,
  ): Promise<boolean> {
    if (this.memberKeysUnder(root) === 'disk') return false;
    const kinds = new Map<ContentKey, ParserKind>();
    for (const [path, member] of this.#membersUnder(root)) {
      const kind = kindOf(path, this.placeOf(path, undefined));
      kinds.set(memberKey(member, kind), kind);
    }
    const sizes = await sizesOf([...kinds.keys()]);
    for (const [key, size] of sizes) this.#storedSizes.set(key, size);
    return [...kinds].some(([key, kind]) => hasParser(kind) && !sizes.has(key));
  }

  /**
   * Start the probe ({@link openRefusal}) of every member under `root` that can be git content
   * ({@link admitsGitContent}) in a helper thread, for a population about to key them all: a tracked
   * `node_modules` is never keyed, so it is neither opened nor counted here. Each file is still
   * probed once, but for those `openAhead` names, and only a file the helper opened skips its probe
   * here. Too few such members, or files keyed from disk, start nothing.
   *
   * @param root - The root about to be keyed
   * @returns Ends the helper, or undefined when none was started
   */
  startOpening(root: string): (() => Promise<void>) | undefined {
    if (this.memberKeysUnder(root) === 'disk') return undefined;
    const paths = this.#membersUnder(root).map(([path]) => path).filter((path) => !this.#openRefusals.has(path));
    if (paths.length < OPENS_WORTH_A_THREAD) return undefined;
    const opens = openAhead(paths);
    this.#opensAhead = opens;
    return async () => {
      this.#opensAhead = undefined;
      await opens.stop();
    };
  }

  /** Each member under `root` that can be git content, by absolute path: what a population of `root` keys. */
  #membersUnder(root: string): [string, GitMember][] {
    const members = this.#resolvedMembers();
    return [...(members?.paths() ?? [])].flatMap((path) => {
      const member = admitsGitContent(path, root) ? members?.memberAt(path) : undefined;
      return member === undefined ? [] : [[path, member] as [string, GitMember]];
    });
  }

  /** What a crawl of this run says of where its files lie, for {@link placeOf}. */
  notePlaces(enumerated: readonly EnumeratedPath[]): void {
    for (const { absolutePath, place } of enumerated) {
      if (place !== 'look') this.#places.set(absolutePath, place);
    }
  }

  /** Where a file of this run lies: as its crawl or git's snapshot says, else looked up, once. */
  placeOf(absolutePath: string, root: RunRoot | undefined): Exclude<FilePlace, 'look'> {
    let place = this.#places.get(absolutePath);
    if (place === undefined) {
      const members = this.#memberAt(absolutePath)?.members;
      place = (members === undefined ? undefined : placeOfMember(members, absolutePath)) ?? lookUpPlace(absolutePath, root);
      this.#places.set(absolutePath, place);
    }
    return place;
  }

  /** The run's members, resolved at most once; a failed resolve is held and rethrown. */
  #resolvedMembers(): GitMembers | null {
    if (this.#membersOf === null) return null;
    this.#members ??= resolvedMembers(this.#membersOf);
    if ('failed' in this.#members) throw this.#members.failed;
    return this.#members.members;
  }

  /**
   * The content key of a path, reading as little as it can.
   *
   * A git member is keyed by its object name, `<parserKind>.<git-sha1|git-sha256>.<oid>`, with no
   * read and no hash. A parsed kind is still refused by size first, by its object's size, with the
   * same error and count a disk read gives ({@link refuseContentBySize}); that refusal is held as
   * {@link read}'s is. Any other path is {@link read} and its key.
   *
   * @returns The key
   * @throws What {@link read} throws, and a member's `GitObjectMissingError` when git does not hold
   *   its object
   */
  async key(file: FileDecision): Promise<ContentKey> {
    const found = this.#memberAt(file.path);
    if (found === undefined) return (await this.read(file)).key;
    await this.#admitMember(found, file, this.#cacheKey(file));
    return memberKey(found.member, file.filedAs);
  }

  /**
   * What refuses reading a file now, if anything: {@link openRefusal} once per resolved path per
   * run, so every lane asking about one file (a member's key or read, a warm admission, a stored
   * document) pays one probe between them and gets one answer.
   *
   * @param absolutePath - The file
   * @returns The refusal, or `null` when the file can be read
   */
  openRefusal(absolutePath: string): OpenRefusal | null {
    const resolved = this.#settled(absolutePath);
    const held = this.#openRefusals.get(resolved);
    if (held !== undefined) return held;
    const refusal = openRefusal(absolutePath, this.#opensAhead?.opened(resolved) ?? false);
    this.#openRefusals.set(resolved, refusal);
    return refusal;
  }

  /**
   * Read and key a path, or return what this run already read there. A git member is read from git
   * again, by the same object id, so the answer is the same.
   *
   * ## First read wins, and that is the semantics being chosen
   *
   * A file rewritten *during* a population is not re-observed: every later
   * consumer in the run is handed the bytes the run first saw. This is a
   * deliberate behaviour change, and it is what makes a population describe one
   * consistent instant instead of a smear across whichever contributor happened
   * to read first — a projection whose realization row names one blob while its
   * `blobs` row describes different bytes is not a more truthful projection, it
   * is an inconsistent one.
   *
   * **What it costs:** `blob-population.ts`'s `BLOB_CONTENT_CHANGED` and
   * `BLOB_UNREADABLE` conditions become *unreachable for any path this run
   * already read* — which, inside `populate()`, is every path a blob is derived
   * from. (`BLOB_CONTENT_CHANGED` has fired in practice: an editor saving during
   * a 33-second whole-corpus run, recorded in `docs/architecture/zones.md`.)
   * Both guards deliberately stay: `populateBlobs` also derives from rows that
   * reached a builder without a read through its cache (rows assembled by hand),
   * where a target's bytes genuinely were not read by this run, and a fresh read
   * there can still disagree with the key the row carries. Filing *those* bytes under *this* key would be the well-formed-
   * entry-wrong-contents failure, cache or no cache.
   *
   * Pinned by `projection-blob-population.test.ts` — "serves the bytes the base
   * read" (rows keyed through the cache) alongside "refuses to derive a blob from
   * bytes that no longer key to it" (rows that were not). The pair is what stops either semantics
   * drifting silently.
   *
   * A read failure is **not** cached: it is not a value, and a caller that
   * treats an unreadable file as a fact about the corpus (`collectRealization`
   * records a null key) has already handled it.
   *
   * A file of a parsed kind past the run's input cap is refused by its size and never read, as
   * the parse would refuse it ({@link isSizeRefusal}); that refusal is held, so the run refuses the
   * file once and every later lane is handed the same refusal.
   *
   * @returns The content, its key, and the parser it routes to
   * @throws Whatever `readFile` throws — callers decide whether that is fatal — and a
   *   `ParseLimitError` (`inputBytes`) for a parsed kind past the run's input cap
   */
  async read(file: FileDecision): Promise<KeyedContent> {
    return (await this.readWithBytes(file)).keyed;
  }

  /**
   * {@link read}, with the bytes the content was decoded from when its decode is not plain UTF-8
   * (`null` when it is: the content is then exactly the bytes' UTF-8 reading), for a lane that
   * scans a file's undecoded text rather than its decoded content. The same read: a member's bytes
   * from git, any other file's from disk, held to the same cap and refused the same way.
   *
   * @returns The read, and its bytes when its decode is not plain UTF-8
   * @throws What {@link read} throws
   */
  async readWithBytes(file: FileDecision): Promise<ContentRead> {
    const key = this.#cacheKey(file);
    const held = this.#entries.get(key);
    if (held !== undefined) {
      this.#hits += 1;
      return held;
    }

    if (this.#refused.has(key)) throw this.#refused.get(key);

    const found = this.#memberAt(file.path);
    this.#misses += 1;
    if (found !== undefined) return this.#hold(key, await this.#readMember(found, file, key));

    // The population's own cap, never a caller's: the dispatcher, the store key and the refusal
    // sentence read the same {@link POPULATION_PARSE_LIMITS}, so no run reads past the cap on one
    // lane and refuses at it on the next.
    let read: ContentRead;
    try {
      const { keyed, bytes } = await readKeyedBytes(file, POPULATION_PARSE_LIMITS.inputBytes);
      read = contentReadOf(keyed, bytes);
    } catch (error) {
      if (isSizeRefusal(error)) this.#refused.set(key, error);
      throw error;
    }
    return this.#hold(key, read);
  }

  /**
   * A file's decoded text, read whole whatever its size, from the same source {@link read} reads:
   * a member's bytes from git, any other file's from disk. For a lane that scans the text of a file
   * {@link read} refused by its size (it does not parse it), so even that read is the run's.
   *
   * Never held (the file is past the cap the run holds content to) and never keyed: each call reads
   * again, counted as a read is (`content.gitRead` for a member's object, `content.read` for a file
   * from disk), and no fact is derived under a key these bytes could disagree with. A member is
   * refused as {@link read} refuses one that cannot be opened now.
   *
   * @param absolutePath - Absolute path to read
   * @returns The decoded text
   * @throws Whatever `readFile` throws, a member's readability refusal, and `TextTooLargeError` for
   *   a file too large to decode
   */
  async readPastCap(absolutePath: string): Promise<string> {
    const found = this.#memberAt(absolutePath);
    if (found === undefined) {
      const { text } = await readTextContent(absolutePath);
      countWork('content.read', 1);
      return text;
    }
    const refusal = this.openRefusal(absolutePath);
    if (refusal !== null) throw refusal.refused;
    return decodeTextContent(await found.members.bytesOf(found.member)).text;
  }

  /**
   * The member at `absolutePath`'s real spelling, asking for the run's members on the first use
   * of a path inside their root. A path outside it asks nothing: it is no member.
   */
  #memberAt(absolutePath: string): FoundMember | undefined {
    const source = this.#membersOf;
    if (source === null) return undefined;
    const settled = this.#settled(absolutePath);
    if (relativeEscapesRoot(safePath.relative(this.rootOf(source.root).real, settled))) return undefined;
    const members = this.#resolvedMembers();
    const member = members?.memberAt(settled);
    return members === null || member === undefined ? undefined : { member, members };
  }

  /**
   * Admit a member as a disk read would: refused if its file cannot be opened now (readability is
   * about the file now, not its bytes, so a file git still holds but the run may not open is
   * unreadable store-on as store-off), then by its object's size, which git is asked for only when
   * the store does not hold the object ({@link learnSizes}), holding that refusal under `key` as a
   * disk read's is.
   */
  async #admitMember({ member, members }: FoundMember, file: FileDecision, key: string): Promise<void> {
    if (this.#refused.has(key)) throw this.#refused.get(key);
    const refusal = this.openRefusal(file.path);
    if (refusal !== null) throw refusal.refused;
    const size = this.#storedSizes.get(memberKey(member, file.filedAs)) ?? await members.sizeOf(member);
    try {
      refuseContentBySize(size, file.parserKind, POPULATION_PARSE_LIMITS.inputBytes);
    } catch (error) {
      this.#refused.set(key, error);
      throw error;
    }
  }

  /** A member's bytes from git, decoded under its member key once its size is admitted. */
  async #readMember(
    found: FoundMember,
    file: FileDecision,
    key: string,
  ): Promise<ContentRead> {
    await this.#admitMember(found, file, key);
    const contentKey = memberKey(found.member, file.filedAs);
    const reading = `${file.parserKind} ${contentKey}`;
    let read = this.#memberReads.get(reading);
    if (read === undefined) {
      read = found.members.bytesOf(found.member).then((bytes) => contentReadOf(keyedFromBytes(bytes, file, contentKey), bytes));
      this.#memberReads.set(reading, read);
      // Answered or failed, the next path that asks reads again.
      const settle = (): void => { this.#memberReads.delete(reading); };
      read.then(settle, settle).catch(() => undefined);
    }
    return read;
  }

  /** Hold one read for the rest of the run, when its key says to ({@link isHeldForRun}). */
  #hold(key: string, read: ContentRead): ContentRead {
    if (isHeldForRun(read.keyed.key)) {
      this.#entries.set(key, read);
      this.#bytesHeld += read.keyed.byteLength;
    }
    return read;
  }

  /** What this cache has done so far. */
  get stats(): ContentCacheStats {
    return {
      hits: this.#hits,
      misses: this.#misses,
      entries: this.#entries.size,
      bytesHeld: this.#bytesHeld,
    };
  }
}

/** One read, keeping its bytes only when its content is not their own reading. */
function contentReadOf(keyed: KeyedContent, bytes: Uint8Array): ContentRead {
  return { keyed, bytes: isPlainUtf8Decoding(keyed.decoding) ? null : bytes };
}

/**
 * Read through a run's cache, or, for a caller outside a population that wants
 * the bytes themselves, straight from disk with no cap.
 *
 * One function rather than the same three-line conditional at every call site:
 * `collectRealization` and the blob-derivation stage must read *identically* or
 * the second one is not reusing the first one's read.
 *
 * @param cache - The run's cache, or `null` for a caller outside a population that parses nothing it reads
 * @returns The content, its key, and the parser it routes to
 */
export function readKeyedContent(
  file: FileDecision,
  cache: RunContentCache | null,
): Promise<KeyedContent> {
  // `null` is a caller outside a population whose read no parse of this run follows (the CLI's
  // enumeration oracle): it is for the bytes themselves, so it has no cap.
  return cache === null
    ? readContentWithKey(file, null)
    : cache.read(file);
}

/**
 * Key a path, through a run's cache, or, for a caller outside a population, from disk with no cap:
 * {@link readKeyedContent}'s rule for a caller that needs only the key.
 *
 * @param cache - The run's cache, or `null` for a caller outside a population that parses nothing it reads
 * @returns The key
 */
export async function keyOfContent(
  file: FileDecision,
  cache: RunContentCache | null,
): Promise<ContentKey> {
  return cache === null
    ? (await readContentWithKey(file, null)).key
    : cache.key(file);
}

/**
 * Whether a decode is the plain UTF-8 reading of its bytes: UTF-8 assumed, with no BOM. Any other
 * (a BOM-marked UTF-8, UTF-16 or UTF-32 file) decodes to other text than `readFileSync(path, 'utf-8')`.
 *
 * @param decoding - How the bytes were decoded
 * @returns `true` for plain UTF-8
 */
export function isPlainUtf8Decoding(decoding: Pick<KeyedContent['decoding'], 'encoding' | 'encodingSource'>): boolean {
  return decoding.encoding === 'utf-8' && decoding.encodingSource === 'assumed';
}

/** A members source's answer, or why it threw: held, so a failed resolve is never asked again. */
function resolvedMembers(source: RunMembersSource): { readonly members: GitMembers | null } | { readonly failed: unknown } {
  try {
    return { members: source.resolve() };
  } catch (error) {
    return { failed: error };
  }
}

/** A member's key: its object name, under the parser kind its content routes to. */
function memberKey(member: GitMember, parserKind: ParserKind): ContentKey {
  return formatContentKey({ parserKind, keyKind: member.keyKind, hex: member.oid });
}

function cacheKey(absolutePath: string, file: FileDecision): string {
  // The space is a separator, not decoration — the same construction
  // `mintResourceId` uses. A parser kind contains no space, so no two distinct
  // readings can spell one key.
  return `${decisionId(file)} ${toForwardSlash(safePath.resolve(absolutePath))}`;
}
