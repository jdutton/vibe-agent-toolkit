import { posix } from 'node:path';

import { compareCodeUnits, decodeUtf8Exactly, isTimedOutError, safePath, shownName, toForwardSlashAnyPlatform, VatError, visibleText, withFsFaultSync } from '@vibe-agent-toolkit/utils';
import {
  frameBatchRecord,
  nonInteractiveGitOverrides,
  OBJECT_READ_ENV,
  parseBatchHeader,
  runGit as runGitSafely,
  runGitBytes,
  type GitBytesRunResult,
  type GitRunResult,
  type ParsedGitUrl,
} from '@vibe-agent-toolkit/utils/git';
import { treeContainment, treeChain, untrustedLinkRefusal, COPY_LINK_ESCAPES_SOURCE_CODE, refuseEscapingLinks, isWithinUnder, HOST_PATH_FLAVOR, outside } from '@vibe-agent-toolkit/utils/io';

import { hideUrlSecrets, shownUrl } from './shown-url.js';

/** Hard wall-clock cap on any single git invocation (clone or rev-parse). */
const GIT_TIMEOUT_MS = 60_000;
/** Generous stdout/stderr cap (64 MiB) so large clones don't trip the default 1 MiB limit. */
const GIT_MAX_BUFFER = 64 * 1024 * 1024;

/** Result of a shallow git clone: the resolved ref, full commit SHA, and target dir. */
export interface GitCloneResult {
  /** The ref cloned (the requested `--branch <ref>`, or 'HEAD' for the default branch). */
  ref: string;
  /** Full 40-char resolved HEAD commit SHA. */
  commit: string;
  /** The (subpath-resolved) directory the caller should consume. */
  targetDir: string;
}

/**
 * Run git with a wall-clock timeout and a generous output buffer. On timeout,
 * spawnSync sets `.error` (code `ETIMEDOUT`) and kills the process — surface a
 * clear error instead of letting a generic non-zero-status message swallow it.
 *
 * `envOverlay` is merged over the inherited environment, *after* the inherited
 * `GIT_*` redirection is scrubbed — every invocation here targets the clone
 * destination, a caller-supplied path. Measured: the clone itself survives an
 * inherited `GIT_DIR`, but the `rev-parse HEAD` that follows reports the
 * *ambient* repository's commit, so a correctly-cloned source is stamped with a
 * provenance SHA from somewhere else. `envOverlay` is empty for every
 * invocation except the clone of a shorthand-inferred URL — see
 * `nonInteractiveGitOverrides`.
 */
function runGit(args: string[], envOverlay: Record<string, string>, cwd?: string): GitRunResult {
  const result = runGitSafely(args, {
    ...(cwd === undefined ? {} : { cwd }),
    env: envOverlay,
    timeout: GIT_TIMEOUT_MS,
    maxBuffer: GIT_MAX_BUFFER,
  });
  refuseTimedOut(args, result);
  return result;
}

/**
 * The options every read of the clone's object store runs with: inside the clone, scrubbed, capped,
 * and with replace refs off ({@link OBJECT_READ_ENV}), so a name reads the object it names.
 * The reads themselves call `runGitBytes` with their argv inline — `local/no-text-git-object-read`
 * holds every object-store argv to it — so what the store holds arrives as the BYTES git wrote,
 * never through a UTF-8 decode, and each judgment decodes them itself.
 */
function objectStoreRead(cloneDir: string, input?: string): Parameters<typeof runGitBytes>[1] {
  return { cwd: cloneDir, ...(input === undefined ? {} : { input }), env: OBJECT_READ_ENV, timeout: GIT_TIMEOUT_MS, maxBuffer: GIT_MAX_BUFFER };
}

/**
 * The bytes an object-store read returned, or the clone's refusal.
 *
 * @param subcommand - The read's subcommand, for a timeout's refusal
 * @param what - What is read, for the refusal ("list the cloned commit's tree")
 * @throws GitCloneFailedError when git failed or timed out
 */
function objectStoreBytes(result: GitBytesRunResult, subcommand: string, what: string): Buffer {
  refuseTimedOut([subcommand], result);
  if (!result.ok) throw new GitCloneFailedError(`Failed to ${what}:${gitSaid(result.stderr)}`);
  return result.stdout;
}

/**
 * A git run its timeout killed is the clone's failure, said as a timeout rather than as an exit
 * status. The spawn's error is not its cause: it lists git's arguments, the url's login among them.
 */
function refuseTimedOut(args: readonly string[], result: { readonly error?: Error }): void {
  if (result.error !== undefined && isTimedOutError(result.error)) {
    throw new GitCloneFailedError(
      `git ${args[0] ?? ''} timed out after ${(GIT_TIMEOUT_MS / 1000).toString()}s ` +
        `(possible unreachable remote or hang).`,
    );
  }
}

/**
 * The code a clone that did not happen is thrown with: the remote would not hand the
 * repository over (unreachable, refused, a ref it does not have, a timeout), or the commit
 * holds a path VAT cannot name (not UTF-8), so no checkout is written. The source the
 * caller named could not be read — never a defect in VAT.
 */
export const GIT_CLONE_FAILED_CODE = 'GIT_CLONE_FAILED';

/**
 * A git source that could not be cloned. Reason `preflight`: the operator fixes the URL, the ref
 * or the network — or, for a path that is not UTF-8, renames it in the repository.
 */
export class GitCloneFailedError extends VatError {
  readonly reason = 'preflight' as const;
  constructor(message: string, options?: ErrorOptions) {
    super(GIT_CLONE_FAILED_CODE, message, options);
  }
}

/**
 * The code a subpath the clone does not hold — absent, or escaping the repo —
 * is thrown with. The source WAS read; the subpath is the caller's argument, so
 * a caller maps it to a usage mistake by code, never by the message.
 */
export const GIT_SUBPATH_INVALID_CODE = 'GIT_SUBPATH_INVALID';

/**
 * Shallow-clone `parsed` into the caller-provided `targetTempdir`, validate any
 * subpath, and return the resolved ref/commit/targetDir.
 *
 * Neutral domain primitive: it does NOT create or clean the tempdir, and carries
 * no audit/provenance coupling. Callers (audit's withClonedRepo, the url skill
 * source) own tempdir lifecycle. Extracted verbatim from the original audit helper
 * so audit behavior is unchanged (spec §11c regression requirement).
 */
export function cloneGitSource(parsed: ParsedGitUrl, targetTempdir: string): GitCloneResult {
  // Cloned WITHOUT a checkout, so no link exists on disk until every committed link's text has
  // been read from the object store and judged: checking a link out is already a resolution on
  // Windows (Git for Windows opens a new link to decide whether it names a file or a directory),
  // and a link to `\\host\share` resolved there offers the operator's NTLM credentials to the host.
  const ref = cloneShallow(parsed, targetTempdir);
  const commit = revParseHead(targetTempdir);
  const { subpath } = parsed;
  refuseCommittedLinkTexts(targetTempdir, commit, subpath, HOST_PATH_FLAVOR);
  checkOut(targetTempdir, commit);
  const targetDir = subpath ? safePath.join(targetTempdir, subpath) : targetTempdir;

  // Containment is judged on REAL paths, after the chain to the subpath is read by its text: the
  // repository being cloned is untrusted, and a committed `skills -> /somewhere/outside` passes
  // any lexical check while every later read lands outside the clone.
  const placement = subpathPlacement(targetTempdir, targetDir);
  if (placement === 'outside') throw subpathEscapes(subpath);
  if (placement === 'absent') {
    // The names are the repository's own, checked out: shown, never printed raw, and only the
    // first {@link LISTED_NAMES_LIMIT} of them, so a root of a million entries is not the message.
    // Sorted by code unit, so every host lists the same names (ext4 lists in hash order, NTFS and
    // APFS sorted, and a locale's order is the host's).
    const names = outside.readdirSync('vatState', targetTempdir).toSorted(compareCodeUnits);
    const left = names.length - LISTED_NAMES_LIMIT;
    const topLevel = names.slice(0, LISTED_NAMES_LIMIT).map((name) => shownName(name)).join(', ') + (left > 0 ? ` and ${left.toString()} more` : '');
    throw new VatError(
      GIT_SUBPATH_INVALID_CODE,
      `Subpath not found in cloned repo: ${subpath ?? '(none)'}. Repo root contains: ${topLevel}.`,
    );
  }
  // Every consumer of `targetDir` (the audit walk, staging) follows links, so one committed
  // `docs/keys -> ~/.ssh` would read the operator's own files as the repository's content. The
  // second lock behind the object-store check: every link's chain is read before the kernel
  // resolves it. A probe the OS refuses is a fault on the input's side, as in the install lane.
  refuseEscapingLinks({
    root: targetTempdir,
    subtree: targetDir,
    skip: safePath.join(targetTempdir, '.git'),
    placement: 'in-place',
    side: 'source',
    flavor: HOST_PATH_FLAVOR,
    tree: 'the cloned repository',
    within: 'the clone',
    consequence: 'Every reader of the source follows links, so it would read files the repository does not hold',
  });

  return { ref, commit, targetDir };
}

/** One committed symbolic link: where it is in the tree, and its blob. */
interface CommittedLink {
  readonly path: string;
  readonly blob: string;
}

/**
 * Every mode-`120000` entry of `commit`'s tree, from `ls-tree -r -z` read as bytes — and the refusal
 * of a commit holding ANY path that is not UTF-8 ({@link committedPathText}). The checkout writes
 * every path, so every path is judged, not only the links'.
 *
 * @throws GitCloneFailedError when git cannot list the tree, its listing is not records of
 *   `<mode> SP <type> SP <object> TAB <path> NUL`, or a path is not UTF-8
 */
function committedLinks(cloneDir: string, commit: string): CommittedLink[] {
  const what = "list the cloned commit's tree";
  const listing = objectStoreBytes(runGitBytes(['ls-tree', '-r', '-z', '--full-tree', commit], objectStoreRead(cloneDir)), 'ls-tree', what);
  const links: CommittedLink[] = [];
  let at = 0;
  while (at < listing.length) {
    const end = listing.indexOf(0x00, at);
    const record = listing.subarray(at, end < 0 ? listing.length : end);
    const tab = record.indexOf(0x09);
    const entry = TREE_ENTRY.exec(record.subarray(0, Math.max(tab, 0)).toString('latin1'));
    if (end < 0 || tab < 0 || entry === null) {
      throw new GitCloneFailedError(`Failed to ${what}: git wrote a record that is not \`<mode> <type> <object>\\t<path>\\0\` (${shownName(record)}).`);
    }
    const path = committedPathText(record.subarray(tab + 1));
    if (entry[1] === '120000' && entry[2] !== undefined) links.push({ path, blob: entry[2] });
    at = end + 1;
  }
  return links;
}

/** The fields of an `ls-tree` record before its TAB: a mode, an object type, the object (SHA-1 or SHA-256). */
const TREE_ENTRY = /^(\d{6}) (?:blob|tree|commit) ([\da-f]{40}|[\da-f]{64})$/;

/** How many of the repository root's names an absent subpath's refusal lists. */
const LISTED_NAMES_LIMIT = 50;

/** How much of git's stderr a message quotes ({@link gitSaid}): its end, where git puts the cause. */
const GIT_SAID_LIMIT = 4096;

/** What starts every line of git's words in a message: none of them can pass as VAT's own. */
const GIT_LINE = '\n  git: ';

/**
 * What git said on stderr, as a message shows it after a colon: line by line (LF or CRLF), each on
 * its own line behind {@link GIT_LINE}, each `visibleText` — unquoted, so `"` and `\` stay as git
 * wrote them. The marker, not the line break, sets git's words off: a line break in them may not
 * be git's own (git prints a committed path raw in `invalid path '…'`, and a remote's words reach
 * clone's stderr), so a line break a repository wrote still starts a line marked as git's. (A
 * terminal that wraps a long line shows its tail unmarked; the marker answers line breaks only.)
 * Only its last {@link GIT_SAID_LIMIT} UTF-16 units, so a flood cannot become the message; how
 * much was left out is counted in characters.
 */
/** How many characters (code points) `text` holds before UTF-16 offset `end`, which falls on a character's start. */
function charactersBefore(text: string, end: number): number {
  let count = 0;
  let offset = 0;
  while (offset < end) {
    offset += (text.codePointAt(offset) ?? 0) > 0xff_ff ? 2 : 1;
    count += 1;
  }
  return count;
}

function gitSaid(stderr: string): string {
  const trimmed = stderr.trim();
  if (trimmed === '') return ' git said nothing.';
  // The cut never splits a character: past the BMP, one is two units, and its second alone is no character.
  const cut = Math.max(0, trimmed.length - GIT_SAID_LIMIT);
  // At a second half, `codePointAt` answers that half alone.
  const unit = trimmed.codePointAt(cut) ?? 0;
  const start = cut > 0 && unit >= 0xdc_00 && unit <= 0xdf_ff ? cut + 1 : cut;
  const omitted = start > 0 ? `\n[${charactersBefore(trimmed, start).toString()} earlier characters omitted]` : '';
  const lines = trimmed.slice(start).split(/\r?\n/);
  return omitted + lines.map((line) => GIT_LINE + visibleText(line)).join('');
}
/**
 * A committed path as text, or the clone's refusal. A path that is not UTF-8 has no faithful
 * spelling in VAT: every judgment and every later read names files by string, a lossy decode can
 * map distinct committed paths onto one string, POSIX writes the bytes verbatim, and Git for
 * Windows converts the path from UTF-8 to UTF-16 to create the file — so the name judged is not the
 * name written. (Paths that are distinct UTF-8 but one file on a case- or normalization-folding
 * file system, and paths no Windows host can hold, are not judged here: a known defect.)
 *
 * @throws GitCloneFailedError naming the path's bytes
 */
function committedPathText(bytes: Buffer): string {
  const text = decodeUtf8Exactly(bytes);
  if (text !== undefined) return text;
  throw new GitCloneFailedError(
    `Refusing the cloned repository: it holds a path that is not UTF-8 (${shownName(bytes)}), so VAT cannot name ` +
      'the file the checkout would write. Rename it in the repository to a UTF-8 name.',
  );
}

/**
 * The bytes of each link's blob, from ONE `cat-file --batch` read as bytes and framed by its byte
 * counts ({@link framedTexts}) — so no blob, valid UTF-8 or not, can shift the framing.
 */
function linkTexts(cloneDir: string, links: readonly CommittedLink[]): Buffer[] {
  const input = links.map((link) => `${link.blob}\n`).join('');
  const batch = runGitBytes(['cat-file', '--batch'], objectStoreRead(cloneDir, input));
  return framedTexts(objectStoreBytes(batch, 'cat-file', "read the cloned repository's link texts"), links);
}

/** Why the link texts are refused, as the clone words it. */
function linkTextsRefused(why: string): GitCloneFailedError {
  return new GitCloneFailedError(`Failed to read the cloned repository's link texts: ${why}.`);
}

/**
 * The one record at `at`, which must be `link`'s blob, framed by the one `cat-file` reader
 * (`frameBatchRecord`): its bytes and where the next record starts.
 */
function linkTextAt(bytes: Buffer, at: number, link: CommittedLink): { text: Buffer; next: number } {
  const headerEnd = bytes.indexOf(0x0a, at);
  const headerBytes = bytes.subarray(at, headerEnd < 0 ? bytes.length : headerEnd);
  const header = parseBatchHeader(headerBytes);
  if (headerEnd < 0 || header?.kind !== 'object' || header.oid !== link.blob || header.type !== 'blob') {
    throw linkTextsRefused(`${shownName(link.path)}: its header (${shownName(headerBytes)}) is not \`${link.blob} blob <size>\``);
  }
  const framed = frameBatchRecord(bytes, at);
  if (framed.kind !== 'object') throw linkTextsRefused(`${shownName(link.path)}: its bytes do not end where its header says`);
  return { text: framed.body, next: framed.next };
}

/**
 * `cat-file --batch` output, framed by its bytes: `<object> SP blob SP <size> LF`, `<size>` bytes,
 * LF — exactly one object per link, the one asked, in order, and nothing after. Anything else means
 * the texts are not the links': refuse rather than judge them.
 */
function framedTexts(bytes: Buffer, links: readonly CommittedLink[]): Buffer[] {
  const texts: Buffer[] = [];
  let at = 0;
  for (const link of links) {
    if (at >= bytes.length) throw linkTextsRefused(`git returned ${texts.length.toString()} of ${links.length.toString()} objects`);
    const { text, next } = linkTextAt(bytes, at, link);
    texts.push(text);
    at = next;
  }
  if (at < bytes.length) throw linkTextsRefused(`git wrote ${(bytes.length - at).toString()} bytes after the last link`);
  return texts;
}

/** Why a committed link is refused by its text alone. */
type CommittedLinkRefusal = NonNullable<ReturnType<typeof untrustedLinkRefusal>>;

/**
 * Why a committed link's text alone may not be checked out: `unportable` for bytes that are not
 * UTF-8 — POSIX creates them verbatim while Git for Windows converts the text from UTF-8 to UTF-16
 * to create the link, so no one string is what both kernels
 * would be handed — else the one untrusted-link rule (`untrustedLinkRefusal`, shared with the
 * link-chain walk) on the decoded text.
 */
function committedLinkRefusal(path: string, bytes: Buffer): CommittedLinkRefusal | undefined {
  const text = decodeUtf8Exactly(bytes);
  return text === undefined ? 'unportable' : untrustedLinkRefusal(path, text);
}

/** How each refusal reads in a refusal message, after "is a symbolic link ". */
const REFUSAL_TEXT: Readonly<Record<CommittedLinkRefusal, (shown: string) => string>> = {
  network: (shown) => `whose target leads through a network path (${shown}), which names a place outside the clone`,
  absolute: (shown) => `whose target leads through an absolute path (${shown}), which names a place outside the clone`,
  'drive-relative': (shown) => `whose target leads through a drive-relative path (${shown}), which names a place outside the clone`,
  unportable: (shown) =>
    `whose text is not portable (${shown}): it holds a NUL, a component ending in a dot or a space, ` +
    'or bytes that are not UTF-8, so the link the OS would create is not the text judged',
  'climbs-out': (shown) => `to a path outside the clone (${shown})`,
};

/** The subpath's escape refusal: the subpath is the caller's argument, so a usage mistake by code. */
function subpathEscapes(subpath: string | undefined): VatError {
  return new VatError(
    GIT_SUBPATH_INVALID_CODE,
    `Subpath escapes the cloned repository: ${subpath ?? '(none)'}. ` +
      `Subpaths must be relative paths inside the repo (no \`..\` traversal, no symbolic link out of it).`,
  );
}

/**
 * Refuse a commit holding a symbolic link whose TEXT leaves the repository — absolute, drive-relative
 * or a network path under either host's rules, a climb above its root, or a text the OS would not
 * create as written — read from the object store before any link exists on disk
 * ({@link cloneGitSource}). EVERY link of the commit, not only those under the subpath: the checkout
 * writes them all, and writing one is already resolving it on Windows. A link that IS the subpath,
 * or one of its directories, is the subpath's refusal — matched under `flavor`'s rules, so case-blind
 * (the ordinal fold) under win32, where `Skills` and `skills` are one directory.
 *
 * @throws VatError `GIT_SUBPATH_INVALID` for a link on the subpath; `COPY_LINK_ESCAPES_SOURCE` naming
 *   the first other such link; GitCloneFailedError when git cannot list or read the commit, or the
 *   commit holds a path that is not UTF-8 ({@link committedPathText})
 */
function refuseCommittedLinkTexts(cloneDir: string, commit: string, subpath: string | undefined, flavor: typeof HOST_PATH_FLAVOR): void {
  const links = committedLinks(cloneDir, commit);
  if (links.length === 0) return;
  const onSubpath = subpath === undefined ? undefined : posix.normalize(toForwardSlashAnyPlatform(subpath)).replace(/\/$/, '');
  for (const [index, bytes] of linkTexts(cloneDir, links).entries()) {
    const link = links[index];
    const refused = link === undefined ? undefined : committedLinkRefusal(link.path, bytes);
    if (link !== undefined && refused !== undefined) {
      if (onSubpath !== undefined && isWithinUnder(onSubpath, link.path, flavor)) throw subpathEscapes(subpath);
      throw new VatError(
        COPY_LINK_ESCAPES_SOURCE_CODE,
        `Refusing the cloned repository: ${shownName(link.path)} is a symbolic link ${REFUSAL_TEXT[refused](shownName(bytes))}. ` +
          'Every reader of the source follows links, so it would read files the repository does not hold — replace the link with the files, or point it inside with a relative target.',
      );
    }
  }
}

/** Write the commit's tree to disk — index and working tree — once its links' texts are judged. */
function checkOut(cloneDir: string, commit: string): void {
  const result = runGit(['read-tree', '--reset', '-u', commit], {}, cloneDir);
  if ((result.status ?? 1) !== 0) throw new GitCloneFailedError(`Failed to check out the cloned commit:${gitSaid(result.stderr)}`);
}

/**
 * Where the subpath stands relative to the clone, decided by the one link-chain resolver
 * (`treeChain`) before the kernel is asked anything: a chain through an absolute, drive-relative
 * or network text, or above the clone's root, escapes; a chain that leads to nothing — absent, or
 * a cycle — names nothing, as a dangling link does in every lane. Only a chain read and shown local
 * is handed to the kernel, whose real path is the second lock. Every probe runs inside the
 * classifier: a refusal by the OS is the input's fault, as in the install lane.
 */
function subpathPlacement(cloneRoot: string, targetDir: string): 'inside' | 'outside' | 'absent' {
  return withFsFaultSync({ side: 'source', origin: 'content', action: 'examine the subpath of the cloned repository', path: targetDir }, () => {
    const chain = treeChain(cloneRoot, targetDir, HOST_PATH_FLAVOR);
    if (chain.kind === 'refused') return 'outside';
    if (chain.kind === 'nothing') return 'absent';
    return treeContainment(cloneRoot, targetDir) === 'outside' ? 'outside' : 'inside';
  });
}

function cloneShallow(parsed: ParsedGitUrl, tempdir: string): string {
  // A shorthand-inferred URL clones non-interactively so a typo'd `owner/repo`
  // fails immediately instead of blocking on a credential prompt; an explicitly
  // typed URL keeps interactive auth, which may be exactly what the user wants.
  const { env, configArgs } = nonInteractiveGitOverrides(parsed);
  // `-c` overrides must precede the subcommand.
  const args = [...configArgs, 'clone', '--no-checkout', '--depth', '1', '--single-branch'];
  if (parsed.ref !== undefined) args.push('--branch', parsed.ref);
  // `--` ends option parsing so a cloneUrl/tempdir that begins with `-` can never
  // be read as a git option (defense in depth — parseGitUrl already rejects such
  // URLs, but the separator makes the guarantee local to the spawn).
  args.push('--', parsed.cloneUrl, tempdir);

  const result = runGit(args, env);
  const status = result.status ?? 1;
  if (status !== 0) {
    throw cloneFailure(parsed, gitSaid(hideUrlSecrets(result.stderr, parsed.cloneUrl)));
  }
  return parsed.ref ?? 'HEAD';
}

/** Turn a non-zero `git clone` into the most specific refusal we can justify. */
function cloneFailure(parsed: ParsedGitUrl, stderr: string): GitCloneFailedError {
  if (parsed.ref !== undefined && /not found|did not match/i.test(stderr)) {
    return new GitCloneFailedError(
      `Reference not found in ${shownUrl(parsed.cloneUrl)}: ${parsed.ref}. ` +
        `Hint: --depth 1 cloning cannot resolve arbitrary deep commit SHAs; try a branch or tag name.`,
    );
  }
  if (parsed.inferredFromShorthand) {
    // With prompts disabled, a nonexistent-or-private repo surfaces as an
    // authentication failure. Name the expansion, because the user never typed it.
    return new GitCloneFailedError(
      `Clone failed:${stderr}\n` +
        `Hint: shorthand was expanded to ${parsed.cloneUrl}. Check the owner/repo spelling; ` +
        `if the repository is private, pass the full URL to authenticate interactively.`,
    );
  }
  return new GitCloneFailedError(`Clone failed:${stderr}`);
}

function revParseHead(tempdir: string): string {
  // No overlay: this runs inside the finished clone and never touches a remote.
  const result = runGit(['rev-parse', 'HEAD'], {}, tempdir);
  const status = result.status ?? 1;
  if (status !== 0) {
    throw new GitCloneFailedError(`Failed to resolve HEAD commit in cloned repo:${gitSaid(result.stderr)}`);
  }
  // Full 40-char SHA: the commit is the git cache key, so truncation risks cross-repo collisions.
  return (result.stdout ?? '').trim();
}
