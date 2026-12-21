/**
 * Internal utility functions for the resources package.
 * These are not exported from the public API.
 */

import path from 'node:path';

import { type FsFaultContext, LINK_CHAIN_REFUSED_CODE, linkResolutionFault, safePath, toForwardSlash, toForwardSlashAnyPlatform, toNfc } from '@vibe-agent-toolkit/utils';
import { type RealpathTable, realpathRowFrom, isLinkChainRefusedError, followedRealpathSync, normalizePath } from '@vibe-agent-toolkit/utils/io';
import picomatch from 'picomatch';

/**
 * The root a `ValidationIssue.location` is expressed against when the caller
 * did not supply one.
 *
 * `location` is contractually project-relative, so "no root" is not an option —
 * something has to be chosen. The process CWD is the honest default for a
 * library entry point invoked without a project: it is the directory the paths
 * a user would type are relative to. Every VAT-internal caller passes a real
 * root, so this only ever applies to direct library consumers.
 */
export function locationRoot(projectRoot: string | undefined): string {
  return projectRoot ?? process.cwd();
}

/**
 * Check if a file path matches a glob pattern.
 *
 * Uses picomatch with Unix-style paths for cross-platform compatibility.
 * Implements two matching strategies:
 * 1. matchBase for simple filename patterns
 * 2. Segment-based matching for directory patterns
 *
 * @param filePath - File path to match (will be normalized to Unix-style)
 * @param pattern - Glob pattern to match against
 * @returns True if the path matches the pattern
 *
 * @example
 * ```typescript
 * matchesGlobPattern('/project/docs/README.md', 'docs/**')  // true
 * matchesGlobPattern('/project/src/index.ts', '*.md')       // false
 * ```
 */
export function matchesGlobPattern(filePath: string, pattern: string): boolean {
  const matcherWithBase = picomatch(pattern, { matchBase: true });
  const matcher = picomatch(pattern);
  const unixPath = toForwardSlash(filePath);

  // Strategy 1: Try with matchBase for simple filename matching
  if (matcherWithBase(unixPath)) {
    return true;
  }

  // Strategy 2: For directory patterns, try matching against path segments
  const segments = unixPath.split('/');
  for (let i = Math.min(10, segments.length); i > 0; i--) {
    const partialPath = segments.slice(-i).join('/');
    if (matcher(partialPath)) {
      return true;
    }
  }

  return false;
}

/**
 * Split an href into file path and anchor parts.
 *
 * @param href - The href to split (e.g., "./file.md#anchor")
 * @returns Tuple of [filePath, anchor], where anchor is undefined if no anchor exists
 *
 * @example
 * ```typescript
 * splitHrefAnchor('./file.md#heading')  // ['./file.md', 'heading']
 * splitHrefAnchor('./file.md')          // ['./file.md', undefined]
 * ```
 */
export function splitHrefAnchor(href: string): [string, string | undefined] {
  const anchorIndex = href.indexOf('#');
  if (anchorIndex === -1) {
    return [href, undefined];
  }

  const filePath = href.slice(0, anchorIndex);
  const anchor = href.slice(anchorIndex + 1);
  return [filePath, anchor];
}

/**
 * Discriminated union returned by {@link resolveLocalHref}.
 *
 * - `anchor_only` — the href was `#fragment` only (no file component).
 * - `resolved` — the href resolved to an absolute filesystem path.
 * - `absolute_no_root` — the href is an RFC 3986 §4.2 absolute-path
 *   reference (starts with `/`) but no `projectRoot` was supplied.
 * - `absolute_escapes_root` — the absolute-path reference resolved to a
 *   location outside `projectRoot` (e.g., via `..` traversal or a symlink
 *   pointing outside the project). Carries `resolvedPath` — the candidate
 *   this function already computed — so a consumer that reports WHERE the
 *   reference went (the edge lens's `outside-root`) can say so without
 *   resolving the href a second time against a rule it does not own.
 */
export type ResolveLocalHrefResult =
  | { kind: 'anchor_only' }
  | { kind: 'resolved'; resolvedPath: string; anchor: string | undefined }
  | { kind: 'absolute_no_root'; href: string; anchor: string | undefined }
  | { kind: 'absolute_escapes_root'; href: string; resolvedPath: string; anchor: string | undefined };

/**
 * Decode ONE path segment of an href.
 *
 * RFC 3986 §2.2: a percent-encoded reserved character is **not equivalent** to
 * the character itself. `%2F` inside a segment is a `/` in the file's NAME —
 * which no filesystem can hold — not a boundary between two segments. So a
 * segment whose decoding would contain a separator is kept exactly as written:
 * it then names a file that does not exist, which is what every browser and
 * GitHub conclude about the same href. Decoding it into a boundary is how
 * `./sub%2Ftarget.md` validated green against `sub/target.md` (a 404 everywhere
 * else) — the one direction a link check must never err in.
 *
 * `%2e%2e` still decodes to `..`: `.` is unreserved (§2.3), so the two spellings
 * ARE equivalent and the escape gates downstream see the same resolved path.
 *
 * Malformed encoding (`%ZZ`) falls back to the raw segment, per segment — the
 * well-formed segments around it still decode.
 */
function decodeHrefSegment(segment: string): string {
  let decoded: string;
  try {
    decoded = decodeURIComponent(segment);
  } catch (error) {
    // `URIError` is the one thing `decodeURIComponent` throws: malformed escape.
    if (!(error instanceof URIError)) throw error;
    return segment;
  }
  // Both separators: `%5C` is a backslash in the NAME by the same rule, and a
  // decoded backslash is also the one byte that would put `..` back into the
  // resolved path — `safePath.resolve` forward-slashes its RESULT, after
  // `path.resolve` has already taken the byte as part of a filename.
  return decoded.includes('/') || decoded.includes('\\') ? segment : decoded;
}

/**
 * The href's path component as a decoded, forward-slashed, RELATIVE-OR-ROOTED
 * string, ready for `path.resolve`.
 *
 * ⚠️ **Separators first, then decoding, segment by segment — the order is the
 * fix.** An href is a URL reference, and in a URL reference a backslash IS a
 * separator: the WHATWG URL parser reads `\` as `/` for every special scheme, so
 * a browser following `[x](..\outside\secret.md)` fetches `../outside/secret.md`.
 * `path.resolve` on POSIX disagreed — it took the backslashes as filename bytes,
 * yielded `/proj/docs/..\outside\secret.md`, and `safePath` then forward-slashed
 * the RESULT into `/proj/docs/../outside/secret.md`: a "resolved" path still
 * carrying `..`, which is the one shape the spelling judge refuses as a
 * programming error. That throw was a live exit-2 crash of `vat resources
 * validate` on any Windows-authored relative link, with the absolute walk root
 * in the message.
 *
 * Splitting on `/` AFTER the backslash pass is what lets {@link decodeHrefSegment}
 * see one segment at a time; splitting before it would hand a `\`-joined path
 * to the decoder as a single segment.
 *
 * This is only ever called on an href `classifyLink` judged local — the
 * validating lanes resolve nothing else (`resolveLinkEntry` skips every other
 * type), and any href carrying a scheme or a `//` authority is `external` or
 * `unknown` there. A URL's backslashes are never reinterpreted by this path.
 */
function decodeHrefPath(fileHref: string): string {
  return toForwardSlashAnyPlatform(fileHref).split('/').map(decodeHrefSegment).join('/');
}

/**
 * Resolve a markdown link href to a filesystem path or a typed failure.
 *
 * Performs the standard href → path conversion used by both audit and validate:
 * 1. Strips anchor fragment (`#section`)
 * 2. Reads `\` as the separator it is in a URL reference (see
 *    {@link decodeHrefPath}), then decodes URL-encoded characters per segment
 *    (`%20` → space, `%26` → `&`; an encoded separator stays in its segment —
 *    see {@link decodeHrefSegment})
 * 3. Resolves the path:
 *    - Leading `/` (RFC 3986 §4.2 absolute-path reference) → resolve against
 *      `projectRoot`. Requires a `projectRoot`; must not escape it.
 *    - Otherwise → resolve relative to the source file's directory.
 *
 * The returned `resolvedPath` never carries a `.` or `..` segment, whatever the
 * href spelled. That is `path.resolve`'s own contract — for the separators it
 * recognises, which on POSIX is `/` alone — and {@link decodeHrefPath} hands it
 * nothing else: every `\` was turned into `/` before the split, and a decoded
 * segment that would reintroduce one is kept encoded. ⚠️ Do not "harden" this
 * with `path.posix.normalize` on the result: it collapses a Windows UNC root
 * (`//server/share` → `/server/share`), and `path.normalize` on POSIX is as
 * blind to `\` as `path.resolve` is — the guarantee lives in what reaches the
 * resolver, and the tests pin it.
 *
 * @param href - Raw href from a markdown link
 * @param sourceFilePath - Absolute path of the file containing the link
 * @param projectRoot - Optional project root for absolute-path references.
 * @returns A {@link ResolveLocalHrefResult} discriminating success vs failure modes.
 *
 * @example
 * ```typescript
 * resolveLocalHref('My%20Folder/doc.md#intro', '/project/README.md')
 * // { kind: 'resolved', resolvedPath: '/project/My Folder/doc.md', anchor: 'intro' }
 *
 * resolveLocalHref('#heading', '/project/README.md')
 * // { kind: 'anchor_only' }
 *
 * resolveLocalHref('/docs/foo.md', '/project/docs/sub/page.md', '/project')
 * // { kind: 'resolved', resolvedPath: '/project/docs/foo.md', anchor: undefined }
 * ```
 */
export function resolveLocalHref(
  href: string,
  sourceFilePath: string,
  projectRoot?: string,
): ResolveLocalHrefResult {
  const [fileHref, anchor] = splitHrefAnchor(href);
  if (fileHref === '') {
    return { kind: 'anchor_only' };
  }

  const decodedHref = decodeHrefPath(fileHref);

  // RFC 3986 §4.2 absolute-path reference — resolve against projectRoot.
  if (decodedHref.startsWith('/')) {
    if (!projectRoot) {
      return { kind: 'absolute_no_root', href: fileHref, anchor };
    }
    const candidate = safePath.resolve(projectRoot, decodedHref.slice(1));
    if (!isWithinProject(candidate, projectRoot)) {
      return { kind: 'absolute_escapes_root', href: fileHref, resolvedPath: candidate, anchor };
    }
    return { kind: 'resolved', resolvedPath: candidate, anchor };
  }

  // Relative reference — resolve against the source file's directory.
  const sourceDir = path.dirname(sourceFilePath);
  const resolvedPath = safePath.resolve(sourceDir, decodedHref);
  return { kind: 'resolved', resolvedPath, anchor };
}

/**
 * The containment rule itself: is `normalizedFile` at or under `normalizedRoot`?
 *
 * Pure — **both arguments must already be canonical and forward-slashed**; this
 * normalizes nothing and touches no filesystem. The parameter names say so, and
 * are also what satisfies the `local/no-path-startswith` rule: the guarantee it
 * enforces is discharged by the two callers below, which canonicalize through
 * `toForwardSlash` (`canonicalizeSync`) or read an already-forward-slashed row
 * out of the filled table (`realpathRowFrom`).
 *
 * It exists so the two `isWithinProject*` forms share **one** definition of
 * containment. Two copies of the `startsWith(root + '/') || === root` pair would
 * be free to drift, and a drift here silently changes which links are reported
 * as gitignored leaks.
 *
 * Lexical, argument order (file, root) — deliberately NOT named like the utils
 * sink helper `isUnderRoot(root, candidate)`, which asks the filesystem and
 * takes its arguments the other way round; an import swap must not compile.
 */
function isPathUnderRoot(normalizedFile: string, normalizedRoot: string): boolean {
  // The trailing slash prevents false positives like `/project-other` reading
  // as being inside `/project`.
  return normalizedFile.startsWith(normalizedRoot + '/') || normalizedFile === normalizedRoot;
}

/**
 * Whether two path strings name the **same directory**, as the filesystem would
 * judge it.
 *
 * The identity question, not the containment question — {@link isPathUnderRoot}
 * answers the latter and is deliberately a different function. This one exists
 * for `RunPopulation`'s home-root question, where the two sides arrive from
 * different producers (one from the CLI boundary that resolved the run's home,
 * one from a crawl's `baseDir`) and any of four legitimate spelling differences
 * must NOT read as two roots:
 *
 * - a trailing separator (`/project/` against `/project`);
 * - a non-normalised traversal (`/project/out/..`);
 * - a symlinked ancestor (macOS `/var/folders/…` against `/private/var/folders/…`);
 * - differing case, **where the filesystem folds case** and only there.
 *
 * ⚠️ The asymmetry between over- and under-strictness is what shapes this. An
 * over-strict answer treats the home root as a stranger: it is enumerated with
 * no store, and its symptom is not an error but a cache that quietly stopped
 * answering — unfalsifiable from the outside. So the comparison is made twice: once on the
 * resolved strings, which is pure and settles the first two cases, and once on
 * what the filesystem reports on disk, which settles the last two.
 *
 * The second pass goes through `normalizePath` — `realpathSync.native` with
 * fallbacks — and NOT through {@link canonicalizeSync}. That is a deliberate
 * split from this file's containment rule and the reason is the one
 * {@link canonicalizeSync} documents: Node's JS realpath preserves the casing the
 * CALLER asked for, which is exactly the difference being tested here, while the
 * native route reports the casing on disk. Containment verdicts need the former
 * and must not change; identity needs the latter.
 *
 * A path that is not on disk has no on-disk spelling, so `normalizePath` returns
 * its input and two different spellings of a nonexistent path stay different —
 * which is the honest answer rather than a gap: nothing observed them to be one
 * directory.
 *
 * @param left - A path, absolute or relative to the process CWD
 * @param right - The path to compare it against
 * @returns True when both name one directory
 *
 * @example
 * sameDirectory('/project', '/project/')             // true
 * sameDirectory('/project', '/project/out/..')       // true
 * sameDirectory('/project', '/project/out/demo')     // false
 */
export function sameDirectory(left: string, right: string): boolean {
  const leftResolved = safePath.resolve(left);
  const rightResolved = safePath.resolve(right);
  // NFC on both sides for the reason `toNfc`'s docblock states: a decomposed and
  // a composed spelling of the same name are the same file on macOS, and this is
  // a comparison rather than a path on its way to a syscall.
  if (toNfc(leftResolved) === toNfc(rightResolved)) return true;
  return toNfc(onDiskSpelling(leftResolved)) === toNfc(onDiskSpelling(rightResolved));
}

/**
 * What the filesystem calls this path — symlinks resolved, and the casing it
 * actually stores rather than the casing the caller typed.
 *
 * Both sides are the operator's OWN roots (a crawl base and the run's home
 * root), so each is its own `within`: the kernel
 * answers the operator's input directly, as `link-following.ts` rules for an edge.
 *
 * @param resolvedPath - An already-resolved absolute path the operator named
 * @returns Its on-disk, forward-slashed spelling, or the input when it is not on
 *   disk (`normalizePath`'s own last resort)
 */
function onDiskSpelling(resolvedPath: string): string {
  return toForwardSlash(normalizePath(resolvedPath, { within: resolvedPath }));
}

/**
 * Canonicalize one path synchronously. A path that cannot be canonicalized is
 * answered from its **deepest existing ancestor** — that ancestor's realpath with
 * the missing remainder re-appended — because a path that does not exist has no
 * realpath and a caller comparing paths still needs an answer.
 *
 * ⚠️ **The fallback has to land in the same NAMESPACE as the success path, and a
 * lexical `safePath.resolve()` does not.** Every consumer here compares one
 * canonical path against another, so where the root traverses a symlink — macOS
 * `/tmp → /private/tmp`, a bind mount, a worktree under a symlinked path — the
 * lexical answer keeps the link's spelling while the root gains the target's, and
 * the comparison is nonsense. It was user-visible: a merely BROKEN root-absolute
 * markdown link came back as *escaping the project*. `FsLookupCache.realpath` in
 * `packages/utils/src/io/fs/fs-utils.ts` carries the measured truth table; this is its
 * synchronous twin.
 *
 * The walk widens containment nowhere, because the deepest existing ancestor is
 * exactly where an escaping directory symlink lives — a missing file behind one
 * still canonicalizes outside the root. The errno decides only that a bug (no
 * errno) stays loud: EACCES on an existing file and ELOOP on a cycle land in the
 * same catch as ENOENT, and the ancestor's namespace beats the lexical answer for
 * all three. ⛔ Never a throw on a filesystem errno — this is a containment
 * answer inside read lanes, and a declined target is reported against its link by
 * the lane's own existence check, not by stopping the run.
 *
 * **The fixpoint guard is mandatory.** `path.dirname` is idempotent at a
 * filesystem root (`'/'` on posix, `'C:/'` for a drive, `'//server/share/'` for a
 * UNC share), so without it the walk never terminates — it fails by hanging, not
 * by asserting.
 *
 * ⚠️ **Answers byte for byte what `FsLookupCache.realpath` answers, and that
 * equivalence is what makes {@link isWithinProject} and
 * {@link isWithinProjectFrom} interchangeable.** The reason is a deliberate
 * choice on the async side, not an accident of shape: **Node ships two different
 * realpaths and they do not agree.** `fs.realpathSync` (used here) and the
 * `fs.realpath` *callback* form run Node's own JS implementation — an
 * lstat/readlink walk that preserves the casing the caller asked for.
 * `fs/promises.realpath` and `fs.realpath.native` call `uv_fs_realpath`, which
 * reports the casing **on disk**. On a case-insensitive filesystem — macOS and
 * Windows — those are different strings, so a column filled through the native
 * route flips containment verdicts against this function and emits findings the
 * un-refactored code never emitted. `FsLookupCache.realpath` therefore
 * canonicalizes with `promisify(nodeFs.realpath)` **on purpose**; its docblock in
 * `packages/utils/src/io/fs/fs-utils.ts` carries the measured three-way comparison and
 * names the test that pins it.
 *
 * Secondary observation, and explicitly NOT the argument: the *fallback*
 * branches agree too — both compose the deepest existing ancestor's canonical
 * path with the missing remainder, and `safePath.join` associates, so this
 * function's single join answers what the async form's per-level recursion does.
 * Comparing only the fallbacks and assuming the success paths were the same
 * function is exactly how the native-route divergence above shipped green. The
 * success paths are where this equivalence has to be argued.
 *
 * Change either form and you must change the other, or the filled column and the
 * live syscall start answering differently.
 *
 * Exported **only so that equivalence can be asserted on the string itself**.
 * Every other consumer reaches this function through a boolean containment
 * verdict, and a verdict cannot observe the remainder: a walk that re-appended
 * nothing answers the same `true`/`false` on every fixture that can be built,
 * because dropping components off a path's tail never moves it across a root
 * boundary. `src/index.ts` does not re-export it, so the package's public API is
 * unchanged.
 */
export function canonicalizeSync(filePath: string, within: string): string {
  // Resolve up front so the walk only ever sees absolute, `..`-free paths.
  // Costs nothing: Node's `fs.realpathSync` opens with the same `path.resolve`.
  const absolutePath = safePath.resolve(filePath);
  // Components peeled off so far, nearest-the-root first — re-appended to
  // whichever ancestor finally canonicalizes.
  const missingRemainder: string[] = [];
  let candidate = absolutePath;

  for (;;) {
    try {
      // The kernel is asked only once the link chain beneath `within` has been read and shown local.
      return safePath.join(toForwardSlash(followedRealpathSync(candidate, within)), ...missingRemainder);
    } catch (error) {
      // A chain VAT will not hand the kernel (a link to a network or device path, a chain that never
      // ends) has no namespace at all: it is never inside, so no ancestor answers for it.
      if (isLinkChainRefusedError(error)) throw error;
      // A containment answer, never a verdict on the target: it resolves to
      // nothing (ENOENT, ELOOP on a cycle) or the OS declined or could not look
      // (EACCES, EIO) — for every one the ancestor's namespace is the answer, the
      // ruling `FsLookupCache.realpath` documents and this function must match.
      // A target outside the root is outside whatever refused beneath it; the
      // refusal itself is the lane's existence check to report against the link
      // (`LINK_TARGET_UNREADABLE`), never a reason to stop the run. A bug (no
      // errno) stays loud.
      linkResolutionFault(error);
      const parent = toForwardSlash(path.dirname(candidate));
      // Fixpoint at a filesystem root, where `dirname` returns its own input.
      // Nothing left to walk, and nothing on the path resolved, so the lexical
      // form is the right answer — and the only one available.
      if (parent === candidate) return absolutePath;

      missingRemainder.unshift(path.basename(candidate));
      candidate = parent;
    }
  }
}

/**
 * Check if a file path is within a project directory — **the fill-pass form: it
 * costs two `fs.realpathSync`, one of them on the run-constant project root.**
 *
 * Canonicalizes both sides symmetrically before comparing. Asymmetric handling
 * (realpath one side, resolve the other) false-flags legitimate matches when
 * `projectRoot` traverses a symlink — e.g. macOS /tmp → /private/tmp, bind
 * mounts.
 *
 * ⚠️ **Judgement-time callers must use {@link isWithinProjectFrom} instead.**
 * This form is for the fill pass, where I/O is legal — today that means
 * {@link resolveLocalHref}'s absolute-path branch, which cannot be made
 * table-driven: the candidate path it asks about is derived by the resolution
 * itself, so no fill can know it in advance. Calling this from the judge is the
 * per-link syscall the realpath column exists to remove.
 *
 * ⚠️ **It canonicalizes the run-constant project root once per call, and no
 * caller hoists it.** Measured on the crucible adopter (`vat audit .` over a
 * ~1,500-document corpus): 1,231 `realpathSync` calls on the project
 * root string, **one** distinct value, 100% of them attributed to
 * `canonicalizeSync ← isWithinProject ← resolveLocalHref` — 834 under
 * `ResourceRegistry.resolveRelativeLinkPath`, 397 under `walk-link-graph`'s
 * `resolveHrefToPath`. So 1,230 of the 1,231 are redundant: ≈17 ms of a ≈13 s
 * run at ≈14 µs/call, and ≈0.1 ms on VAT's own corpus (8 calls).
 *
 * **The hoist does not belong in this file.** Both hot callers loop over links
 * holding one fixed root, so the fix is to canonicalize once per loop and pass
 * the canonical root down — a signature change to `resolveLocalHref` across two
 * packages. Two shortcuts that would have stayed inside this file were measured
 * and rejected: a module-level memo of the root (process-lifetime hidden state
 * in the one function obliged to answer byte for byte what
 * `FsLookupCache.realpath` answers), and skipping the root's realpath whenever
 * the canonical file already sits lexically under the RAW root (sound only while
 * `realpathSync` SUCCEEDS on the file, so it flips the missing-file row below,
 * and it rests on a prefix-of-a-realpath-is-its-own-realpath theorem that holds
 * on macOS but cannot be pinned on Windows from here). A hoist reuses the very
 * same canonical root, so it preserves every row; either shortcut does not.
 *
 * ⚠️ **A path that does not exist is canonicalized from its deepest existing
 * ancestor, not lexically** — see {@link canonicalizeSync}. Reaching the root
 * through a symlink used to flip this answer: an EXISTING file under a
 * `link → real` root was `true`, the same file MISSING was `false`, and missing
 * under the real root was `true`, so `resolveLocalHref('/docs/gone.md', …)`
 * reported `absolute_escapes_root` for a merely-broken link. The ancestor walk
 * puts both sides in one namespace and the middle row is now `true` like the
 * other two. Containment is not widened by it: a missing file behind a directory
 * symlink that leaves the root is still outside, because the ancestor the walk
 * lands on IS that escaping link.
 *
 * @param filePath - Absolute path to check
 * @param projectRoot - Absolute path to project root
 * @returns True if filePath is under projectRoot (after symlink resolution)
 *
 * @example
 * ```typescript
 * isWithinProject('/project/docs/guide.md', '/project')  // true
 * isWithinProject('/external/data.md', '/project')       // false
 * isWithinProject('/project/link', '/project')           // depends on symlink target
 * ```
 */
export function isWithinProject(filePath: string, projectRoot: string): boolean {
  let canonical: string;
  try {
    canonical = canonicalizeSync(filePath, projectRoot);
  } catch (error) {
    // A chain VAT will not hand the kernel is never inside, whatever its spelling says.
    if (isLinkChainRefusedError(error)) return false;
    throw error;
  }
  return isPathUnderRoot(canonical, canonicalizeSync(projectRoot, projectRoot));
}

/**
 * The same containment question, answered out of an already-filled realpath
 * column. **Pure: no filesystem, no cache** — both canonical paths are read from
 * the table with `realpathRowFrom`.
 *
 * The judgement-time form. `projectRoot` is looked up like any other row, which
 * is the point: canonicalizing the run-constant root once per run instead of
 * once per link is half the syscalls this column removes.
 *
 * Exactly equivalent to {@link isWithinProject} — same comparison
 * ({@link isPathUnderRoot}), same canonicalization contract (see
 * {@link canonicalizeSync}).
 *
 * @param table - Table filled by `fillRealpaths`, covering BOTH paths
 * @param filePath - Absolute path to check
 * @param projectRoot - Absolute path to project root
 * @returns True if filePath is under projectRoot (after symlink resolution)
 * @throws If the table holds no row for either path — see `realpathRowFrom`
 */
export function isWithinProjectFrom(
  table: RealpathTable,
  filePath: string,
  projectRoot: string,
): boolean {
  const row = realpathRowFrom(table, filePath);
  // As in `isWithinProject`: a refused chain is never inside, whatever ancestor answered for its spelling.
  if (row.fault?.errno === LINK_CHAIN_REFUSED_CODE) return false;
  return isPathUnderRoot(row.path, realpathRowFrom(table, projectRoot).path);
}

/**
 * Escape a property name as a JSON Pointer segment per RFC 6901:
 * `~` -> `~0`, `/` -> `~1`. Order matters (escape `~` first).
 */
export function encodeJsonPointerSegment(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

/**
 * Reverse RFC 6901 escapes: `~1` -> `/`, `~0` -> `~`. Order matters
 * (unescape `~1` first).
 */
export function decodeJsonPointerSegment(segment: string): string {
  return segment.replaceAll('~1', '/').replaceAll('~0', '~');
}

/**
 * Format a JSON Pointer (RFC 6901) as developer-friendly dotted notation.
 *
 * Numeric segments become bracketed array indices (`0` → `[0]`); non-numeric
 * segments are dot-joined. Reverses RFC 6901 escapes inside segments.
 *
 * @example
 *   formatJsonPointerAsDotted('/adr-citations/0/adr')  // 'adr-citations[0].adr'
 *   formatJsonPointerAsDotted('')                       // ''
 */
export function formatJsonPointerAsDotted(pointer: string): string {
  if (pointer === '') return '';
  // eslint-disable-next-line local/no-hardcoded-path-split -- JSON Pointer RFC 6901 delimiter, not a file path
  const segments = pointer.slice(1).split('/').map(decodeJsonPointerSegment);

  let out = '';
  for (const seg of segments) {
    if (isCanonicalArrayIndex(seg)) {
      out += `[${seg}]`;
    } else {
      out += out === '' ? seg : `.${seg}`;
    }
  }
  return out;
}

export function isCanonicalArrayIndex(s: string): boolean {
  // Canonical integer per RFC 6901 §4 + JSON canonical form: no leading zeros
  // except for "0" itself.
  if (s === '') return false;
  if (s === '0') return true;
  if (s.startsWith('0')) return false;
  for (const ch of s) {
    if (ch < '0' || ch > '9') return false;
  }
  return true;
}

/**
 * The fault context of resolving the project (corpus) root — ONE answer for every lane that
 * resolves it (the link validator's `refuseUnresolvedRoot`, the projection extent's `realRootOf`),
 * so one refused root draws one cause sentence whichever lane met it first. The root is the run's
 * own subject — named on the command line, or the directory the run was started in — so its origin
 * is `argument`, never `content` ("found inside another input"), which the root never is.
 *
 * @param projectRoot - The root being resolved
 * @returns The context to classify its resolution fault with
 */
export function projectRootResolution(projectRoot: string): FsFaultContext {
  return { side: 'source', origin: 'argument', action: 'resolve the project root', path: projectRoot };
}
