/**
 * Cross-link resolution inside a bundle (§6.1).
 *
 * ## Why the leading slash is the whole story
 *
 * OKF's recommended link form is `/tables/customers.md`, and the `/` means the
 * **bundle root**, not the filesystem root. That is exactly the contract
 * `resolveLocalHref` already implements for VAT's project root, so this module
 * calls it with the bundle root in that slot rather than growing a second path
 * resolver. Fragment stripping, percent-decoding and the escapes-the-root
 * verdict all come with it — three behaviours a parallel implementation would
 * have had to re-derive, and would have derived slightly differently.
 *
 * ## Why an escape is its own finding
 *
 * A bundle is the unit of distribution (§2). A link resolving above the root
 * may well point at a real file on the author's disk, and will still be broken
 * for everyone who receives the tarball — so reporting it as "target missing"
 * would send the author looking for a file that is right there.
 *
 * ## ⛔ Why existence is NOT `stat()`
 *
 * `stat()` answers on the machine VAT is running on. The publisher's machine is
 * routinely a Mac, where the filesystem reconciles both letter case and Unicode
 * normalization form; the machine the tarball is unpacked onto routinely is not.
 * A bare `stat()` therefore certifies a bundle whose links 404 for every
 * consumer — and it is the *worst* place in VAT for that gap, because §2 makes
 * the bundle the unit of distribution: "it resolves on the author's laptop" is
 * not merely a weak oracle here, it is the wrong question.
 *
 * ## ⛔ Why EVERY path component is judged, not just the basename
 *
 * 🪤 The first version of that answer classified `basename(resolvedPath)`
 * against a listing of `dirname(resolvedPath)` — which handed every DIRECTORY
 * component straight back to the host filesystem's folding, the exact oracle
 * the paragraph above rejects. `readdir('<root>/Docs')` succeeds on macOS when
 * the directory is really `docs`, the basename then matched byte for byte, and
 * VAT reported nothing; the same bundle on a case-sensitive volume produced the
 * finding. Measured on one fixture: 4 findings against 5. The Unicode half was
 * silent the same way, and that one 404s on Linux.
 *
 * Worse than incomplete, the *remedy* was wrong: with two components misspelled
 * the message said `Spell the link "guide.md"`, and a publisher who wrote that
 * down still had a link that 404s. So {@link BundleDirectoryIndex.judge} walks
 * the path from the bundle root down, judges each component against the
 * directory that actually holds it, and reports the whole corrected path.
 *
 * ## ⛔ Why the listing is INDEXED rather than scanned
 *
 * The judge this replaced ran up to three linear `find()` scans over the parent
 * listing **per link**, folding each entry to NFC and lower-case on the way — so
 * the cost was O(links × entries-in-that-directory), and it was measured. 8,000
 * documents holding 80,000 broken links, end to end:
 *
 * | layout | before | after |
 * |---|---|---|
 * | one directory of 8,000 | 32.1 s | 14.9 s |
 * | eight directories of 1,000 | 20.1 s | 14.9 s |
 *
 * The width term is gone: the two layouts now cost the same, and what remains is
 * parsing 8,000 documents, which both arms pay. Verdicts are identical (80,000
 * findings in every cell).
 *
 * `DirectorySpellingIndex` lists each directory once and indexes it once, under
 * all three spellings the judge can ask for, so a lookup is a `Map.get`. Judging
 * every component (above) multiplies the number of lookups by the path depth,
 * which is exactly why it had to stop being a scan first.
 *
 * ⚠️ **Both of those defects were live in `vat resources validate` too**, which
 * is a shipped command rather than this unreleased one, so the machinery moved
 * to `@vibe-agent-toolkit/utils` and both lanes now share one implementation.
 * What is left here is the bundle-specific policy: which root, and which finding
 * code each verdict earns.
 *
 * ## ⛔ Why there is no is-it-a-directory check
 *
 * There was one, costing an `fs.stat` per resolved target, and nothing read the
 * answer except a `local_directory` link pointing at a regular file. VAT's own
 * `validateResolvedFile` dropped the equivalent check for exactly that reason.
 * Keeping a second, differently-behaved oracle in this lane would mean a link
 * VAT calls broken in one command and fine in the other.
 */

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { type PathSpelling, type VerifiedPrefix, type AbsenceCause, DirectorySpellingIndex, transientRefusalClause, type FsLookupCache } from '@vibe-agent-toolkit/utils/io';

import type { ResourceLink } from '../types.js';
import { isWithinProject, resolveLocalHref, splitHrefAnchor } from '../utils.js';

import type { OkfFindingDraft } from './findings.js';

/**
 * Every directory inside one bundle root, listed once and indexed once.
 *
 * A {@link DirectorySpellingIndex} bound to one root: the machinery — the
 * three-way listing index, the component-by-component walk, and the refusal to
 * look above the root — lives in `@vibe-agent-toolkit/utils`, shared with
 * `vat resources validate`, which had both of the same defects. All this adds is
 * the bundle root, so no caller in this lane has to carry it to every call.
 *
 * ⛔ **The root is the BUNDLE root, and that is a correctness claim.** A bundle
 * is the unit of distribution (§2), so a verdict that depends on a directory
 * above the root is a verdict that changes when the tarball is unpacked
 * somewhere else. {@link DirectorySpellingIndex.judgePath} refuses to walk from
 * anywhere but here.
 */
export class BundleDirectoryIndex extends DirectorySpellingIndex {
  readonly #root: string;

  constructor(root: string, fsCache: FsLookupCache) {
    super(fsCache);
    this.#root = root;
  }

  /** The bundle root every lookup is confined to. */
  get root(): string {
    return this.#root;
  }

  /**
   * Judge one resolved path against this bundle.
   *
   * @param resolvedPath - Absolute path at or under the bundle root
   * @returns The worst spelling defect on the path, plus both spellings of it
   */
  async judge(resolvedPath: string): Promise<PathSpelling> {
    return await this.judgePath(this.#root, resolvedPath);
  }
}

/** The refusal detail an `absent` verdict carries when a listing was refused. */
type UnreadableDirectory = Extract<AbsenceCause, { kind: 'directory_unreadable' }>;

/** Link types with a local target worth resolving. */
function hasLocalTarget(link: ResourceLink): boolean {
  return link.type === 'local_file' || link.type === 'local_directory';
}

/**
 * Render a name so two spellings that differ only in invisible bytes read as
 * different text.
 *
 * Mandatory for the normalization finding rather than decoration: the whole
 * report is that two strings rendering as the *same glyphs* are different bytes.
 * Quoting both verbatim shows a reader two identical-looking names and asserts
 * they differ, which reads as a VAT bug rather than as a finding.
 *
 * @param name - A path, in whatever form it was asked for or found
 * @returns The same text with every non-printable-ASCII code point escaped
 */
function showBytes(name: string): string {
  return name.replaceAll(/[^ -~]/gu, (char) =>
    String.raw`\u{` + `${(char.codePointAt(0) ?? 0).toString(16).toUpperCase()}}`,
  );
}

/**
 * Whether an href anchors at the bundle root, judged on the DECODED path.
 *
 * Decoding first is what catches `%2F…`, which `resolveLocalHref` resolves as
 * root-anchored but which does not start with a `/` as written. Judging the raw
 * href would give that link the wrong remedy while resolving it by the right
 * rule — the two halves disagreeing about the same string.
 *
 * @param href - The href exactly as the document wrote it
 * @returns True when the path component decodes to a `/`-anchored reference
 */
function isRootAnchored(href: string): boolean {
  const [fileHref] = splitHrefAnchor(href);
  try {
    return decodeURIComponent(fileHref).startsWith('/');
  } catch (error) {
    // Malformed percent-encoding (`URIError`). `resolveLocalHref` falls back to
    // the raw href in the same case, so this has to as well or the two disagree.
    if (!(error instanceof URIError)) throw error;
    return fileHref.startsWith('/');
  }
}

/** Copy the locating fields every draft carries, so no rule restates them. */
function anchorOf(document: string, link: ResourceLink): Omit<OkfFindingDraft, 'code' | 'message'> {
  return {
    document,
    link: link.href,
    ...(link.line !== undefined && { line: link.line }),
  };
}

/** The finding a link that leaves the bundle earns. */
function escapeDraft(document: string, link: ResourceLink): OkfFindingDraft {
  return {
    ...anchorOf(document, link),
    code: 'OKF_LINK_ESCAPES_BUNDLE',
    message: `Link resolves outside the bundle root, so it does not travel with the bundle (OKF §2 makes the bundle the unit of distribution). Move the target inside the root, or link it as an absolute URL.`,
  };
}

/** The finding a link with no target earns, by which mistake it most likely is. */
function missingDraft(document: string, link: ResourceLink): OkfFindingDraft {
  if (isRootAnchored(link.href)) {
    return {
      ...anchorOf(document, link),
      code: 'OKF_ROOT_RELATIVE_LINK_UNRESOLVED',
      message: 'Root-anchored cross-link does not resolve. In OKF a leading "/" means the BUNDLE root, not the repository root (§6.1) — so a link written for the repository points at nothing once the bundle is unpacked. Re-anchor it relative to this document, or move the target inside the bundle root.',
    };
  }

  return {
    ...anchorOf(document, link),
    code: 'OKF_BROKEN_CROSS_LINK',
    message: 'Cross-link target does not exist in the bundle. OKF §6.1 lets a CONSUMER tolerate this as not-yet-written knowledge; a publisher is the one party who can fix it, so VAT reports it.',
  };
}

/**
 * The finding a link VAT was REFUSED the chance to judge earns.
 *
 * 🪤 **This used to be {@link missingDraft}, and both halves of that were
 * wrong.** {@link BundleDirectoryIndex.judge} answers `absent` for two entirely
 * different facts, which is exactly why `PathSpelling` makes it carry a
 * `because`: the directory was listed and holds nothing matching
 * (`no_such_entry`), or the OS refused to list it at all
 * (`directory_unreadable`). Only the first is evidence. A POSIX `--x` directory
 * is *traversable* — every file below it opens exactly as written — while
 * `readdir` returns `EACCES`, so the link this reported as broken was a link
 * that works, and the remedy it printed asked the author to write a document
 * that is already there. `EMFILE`/`ENFILE` (descriptor exhaustion under
 * concurrency) reach the same verdict without any permission being unusual at
 * all. A directory that loops (`ELOOP`) does not: a cycle resolves to nothing,
 * so the index answers `no_such_entry` and the link is `OKF_BROKEN_CROSS_LINK`,
 * the answer every other lane gives a link to nothing.
 *
 * 🔑 **The code is `OKF_SUBDIRECTORY_UNREADABLE`, deliberately reused rather
 * than split.** It is the same condition discovery reports when it meets the
 * same refusal from the other direction — "a directory inside the bundle root
 * could not be listed, so something under it was not checked" — and the remedy
 * is identical. Splitting would give one fact two codes and let a dashboard
 * show a bundle two problems where it has one. Like discovery's, it says
 * conformance was NOT ASSESSED rather than that anything is non-conformant,
 * which is what puts it out of the per-bundle severity dial's reach (see
 * `ValidateOkfBundleOptions.severity`).
 *
 * 🔑 **It names the directory and the errno rather than "a directory on that
 * path".** The earlier wording could not do better, because the verdict carried
 * neither — and it therefore had to offer BOTH remedies to everyone, telling a
 * publisher with a mode-bit problem to try re-running and a publisher who hit
 * descriptor exhaustion to go fix permissions that are fine. `AbsenceCause` now
 * carries which directory refused and whether re-asking could help, so each
 * reader gets the one remedy that applies to them.
 *
 * 🔒 The directory is re-expressed **relative to the bundle root** before it
 * reaches the message. `AbsenceCause.directory` is absolute — it has to be, the
 * two lanes that read it anchor against different roots — and an absolute path
 * in a finding is the publisher's `$HOME` in every CI log.
 *
 * @param askedPath - Bundle-relative path the link resolves to, as written
 * @param refusal - Which directory refused, with what errno
 * @param root - Absolute bundle root, to re-express that directory against
 */
function unlistableDraft(
  document: string,
  link: ResourceLink,
  askedPath: string,
  refusal: UnreadableDirectory,
  verified: VerifiedPrefix,
  root: string,
): OkfFindingDraft {
  const relative = toForwardSlash(safePath.relative(root, refusal.directory));
  // The empty relative path is the bundle root itself, which reads as nothing
  // at all inside quotes — and it is a genuinely different thing to report.
  const where = relative === '' ? 'the bundle root itself' : `the directory "${relative}"`;
  // The transient clause is `fs-utils`'s, beside the errno list it describes —
  // a lane that words it for itself is a second copy of that list, in prose.
  const remedy = refusal.transient
    ? `${transientRefusalClause(refusal.code)} — nothing in the bundle is wrong, so re-run before investigating anything.`
    : `Fix the permissions on that directory inside the bundle root, then validate again.`;
  // What the walk learned ABOVE the refusal is reported, not discarded: a case
  // mismatch there is a defect whatever the mode bit below says. The judge
  // walks from the bundle root, so the prefix is already bundle-relative.
  const unchecked = verified.match === 'exact'
    ? `Until then this link's spelling, existence and anchor are all unchecked.`
    : `Until then this link's existence and anchor are unchecked — but its spelling above that directory was judged and is wrong: "${verified.askedPath}" is spelled "${verified.actualPath}" on disk, which breaks the link on a byte-exact filesystem whatever lies beneath.`;

  return {
    ...anchorOf(document, link),
    code: 'OKF_SUBDIRECTORY_UNREADABLE',
    message: `Cross-link to "${askedPath}" was NOT judged: listing ${where} was refused (${refusal.code}). This is not a report that the link is broken — a directory can be traversable while refusing a listing (POSIX \`--x\`), in which case the target opens exactly as written and VAT simply never got to look. ${remedy} ${unchecked}`,
  };
}

/**
 * The finding a link that differs from disk only in letter case earns.
 *
 * 🔑 Its own code rather than {@link missingDraft}'s. The argument that split
 * `OKF_ROOT_RELATIVE_LINK_UNRESOLVED` out was that the remedies differ in KIND,
 * and *write the missing document* differs from *fix the spelling* exactly that
 * way — a dashboard grouping by code cannot separate them under one.
 *
 * @param askedPath - Bundle-relative path the link resolves to, as written
 * @param actualPath - Bundle-relative path the bundle actually holds
 */
function caseDraft(
  document: string,
  link: ResourceLink,
  askedPath: string,
  actualPath: string,
): OkfFindingDraft {
  return {
    ...anchorOf(document, link),
    code: 'OKF_LINK_CASE_MISMATCH',
    message: `Cross-link target is in the bundle under a different case: the link resolves to "${askedPath}" and the bundle holds "${actualPath}" (both relative to the bundle root). This opens on the publisher's machine and 404s on every case-sensitive filesystem the bundle is unpacked onto. Re-spell the link so it resolves to "${actualPath}", or rename what is on disk. Every component is checked, so the path quoted here is the whole correction.`,
  };
}

/** The finding a link that resolves only after Unicode folding earns. */
function normalizationDraft(
  document: string,
  link: ResourceLink,
  askedPath: string,
  actualPath: string,
): OkfFindingDraft {
  return {
    ...anchorOf(document, link),
    code: 'OKF_LINK_NORMALIZATION_MISMATCH',
    message: `Cross-link resolves only after Unicode normalization: the link resolves to "${showBytes(askedPath)}" and the bundle holds "${showBytes(actualPath)}" (both relative to the bundle root). Same visible name, different bytes — it opens on macOS and Windows and 404s on a byte-exact filesystem (Linux), which is where most consumers unpack the bundle. Normalize both to NFC.`,
  };
}

/**
 * Whether the target is written ABOVE the bundle root — judged lexically, on
 * the spelling, with no filesystem in it.
 *
 * 🪤 **This is the second half of a containment question that used to be asked
 * with only its first half, and the two halves disagreed.** {@link resolveOne}
 * admitted a target on {@link isWithinProject}, which is REALPATH containment;
 * {@link DirectorySpellingIndex.judgePath} then computed
 * `safePath.relative(root, target)` and **threw** when the first segment was
 * `..`. A `mirror -> a` symlink beside the bundle root satisfies the first and
 * fails the second — `a/doc.md` linking `../mirror/nope.md` canonicalizes to
 * `<root>/nope.md`, so gate one let it through and gate two detonated on it.
 * Nothing caught the throw (`inspectDocument`'s only `try` wraps the parse), so
 * an ordinary broken link exited `vat okf validate` at 2, discarded every other
 * bundle's findings, and printed the absolute root into the CI log.
 *
 * 🔑 **The repair is to make gate one at least as strict as gate two, not to
 * catch what gate two throws.** That throw is a genuine programming-error
 * signal — a caller walking from a root it did not enumerate — and it shares a
 * `catch` with the fill/judge-divergence throws beside it. Muffling it would
 * trade one silent class for another.
 *
 * ⛔ And the lexical answer is the CORRECT one for this lane, not merely the
 * conservative one. §2 makes the bundle the unit of distribution: `tar` of the
 * root contains no `../mirror`, so a link written above the root is broken for
 * every consumer no matter what the author's disk makes of it. That is
 * {@link escapeDraft}'s case exactly — "may well point at a real file on the
 * author's disk, and will still be broken for everyone who receives the
 * tarball" — and it is decided BEFORE existence, so the verdict does not depend
 * on whether the target happens to be there today.
 *
 * @param resolvedPath - Absolute path the href resolved to
 * @param root - Absolute bundle root
 * @returns True when the target is above the root as written
 */
function leavesRootAsWritten(resolvedPath: string, root: string): boolean {
  // Tested as a whole SEGMENT rather than as a prefix, for the reason
  // `judgePath` states: `startsWith('..')` would refuse a directory named
  // `..cache`. `safePath.relative` already answers in forward slashes, and
  // saying so out loud is what makes the split safe on Windows — the same
  // belt-and-braces the judge's own line carries, and the point here is to
  // compute exactly what it computes.
  const [first] = toForwardSlash(safePath.relative(root, resolvedPath)).split('/');
  return first === '..';
}

/** A link that got past resolution, waiting on the listing pass to be judged. */
interface ResolvedTarget {
  link: ResourceLink;
  resolvedPath: string;
}

/**
 * Resolve one link, either producing a draft immediately or a target to judge.
 *
 * @param document - Bundle-relative path of the document holding the link
 * @param absolutePath - That document's absolute path, for relative resolution
 * @param link - The link to resolve
 * @param root - Absolute bundle root
 * @returns A finding, a target for the listing pass, or null for anchor-only
 */
function resolveOne(
  document: string,
  absolutePath: string,
  link: ResourceLink,
  root: string,
): { draft: OkfFindingDraft } | { target: ResolvedTarget } | null {
  const resolution = resolveLocalHref(link.href, absolutePath, root);
  if (resolution.kind === 'anchor_only') return null;

  if (resolution.kind !== 'resolved') {
    // `absolute_no_root` is unreachable — a root is always supplied — so any
    // non-resolved kind left here is an escape.
    return { draft: escapeDraft(document, link) };
  }

  // A relative href gets no containment check from `resolveLocalHref`, which
  // only guards the `/`-absolute form. `../elsewhere.md` leaves the bundle
  // just as completely.
  //
  // ⛔ BOTH predicates, and the cheap one first. A target must be inside the
  // root as WRITTEN (or it does not travel in the tarball — see
  // {@link leavesRootAsWritten}, which is also the exact question the judge
  // refuses to be asked) *and* inside it once symlinks are resolved (or it is a
  // link out of the bundle). Failing either is one verdict: an escape.
  if (
    leavesRootAsWritten(resolution.resolvedPath, root) ||
    !isWithinProject(resolution.resolvedPath, root)
  ) {
    return { draft: escapeDraft(document, link) };
  }

  return { target: { link, resolvedPath: resolution.resolvedPath } };
}

/** Turn one resolved target into a finding, or nothing when it is clean. */
async function judgeTarget(
  document: string,
  target: ResolvedTarget,
  index: BundleDirectoryIndex,
): Promise<OkfFindingDraft | null> {
  const verdict = await index.judge(target.resolvedPath);

  switch (verdict.match) {
    case 'exact': {
      return null;
    }
    case 'normalized': {
      return normalizationDraft(document, target.link, verdict.askedPath, verdict.actualPath);
    }
    case 'case_mismatch': {
      return caseDraft(document, target.link, verdict.askedPath, verdict.actualPath);
    }
    case 'absent': {
      // ⛔ `because` is read, never dropped. `absent` is two facts wearing one
      // word, and only `no_such_entry` is evidence that anything is missing —
      // see {@link unlistableDraft}. The whole cause travels into the draft, not
      // just its kind: the errno and the refusing directory are what let the
      // message say something a publisher can act on.
      return verdict.because.kind === 'directory_unreadable'
        ? unlistableDraft(document, target.link, verdict.askedPath, verdict.because, verdict.verified, index.root)
        : missingDraft(document, target.link);
    }
  }
}

/**
 * Resolve every cross-link in one document and report the ones that fail.
 *
 * Two passes: every target is resolved first (pure path work), then the
 * spellings are judged against the bundle's directory index, which does the
 * listings once each and shares them across every document in the bundle.
 *
 * @param document - Bundle-relative path of the document holding the links
 * @param absolutePath - That document's absolute path, for relative resolution
 * @param links - Links the parser found
 * @param root - Absolute bundle root; `/`-prefixed hrefs resolve against it
 * @param index - The bundle's directory index, shared across its documents so a
 *   directory holding N link targets is listed once, not N times
 */
export async function linkFindings(
  document: string,
  absolutePath: string,
  links: readonly ResourceLink[],
  root: string,
  index: BundleDirectoryIndex,
): Promise<OkfFindingDraft[]> {
  const drafts: OkfFindingDraft[] = [];
  const targets: ResolvedTarget[] = [];

  for (const link of links) {
    if (!hasLocalTarget(link)) continue;

    const outcome = resolveOne(document, absolutePath, link, root);
    if (outcome === null) continue;
    if ('draft' in outcome) {
      drafts.push(outcome.draft);
    } else {
      targets.push(outcome.target);
    }
  }

  const judged = await Promise.all(
    targets.map(async (target) => await judgeTarget(document, target, index)),
  );
  for (const draft of judged) {
    if (draft !== null) drafts.push(draft);
  }

  return drafts;
}
