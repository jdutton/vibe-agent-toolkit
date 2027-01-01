/**
 * Link validation for markdown resources.
 *
 * Validates different types of links:
 * - local_file: Checks if file exists, validates anchors if present, checks git-ignore safety
 * - anchor: Validates heading exists in current or target file
 * - external: Returns info (not validated)
 * - email: Returns null (valid by default)
 * - unknown: Returns warning
 *
 * Git-ignore safety (Phase 3):
 * - Non-ignored files cannot link to ignored files (error: link_to_gitignored)
 * - Ignored files CAN link to ignored files (no error)
 * - Ignored files CAN link to non-ignored files (no error)
 * - External resources (outside project) skip git-ignore checks
 *
 * **Two passes, not one.**
 *
 * The fill pass ({@link fillLinkFacts}) resolves every link once
 * ({@link resolveLinkEntries}), names the local targets
 * ({@link linkTargets}), and materialises two columns over them concurrently:
 * how every component of each resolved path is spelled on disk
 * (`fillPathSpellings`) and their canonical paths (`fillRealpaths`, together
 * with the project root). A third follows from those: why each may not ship, git
 * asked about all of them together ({@link shippingOf}). The judge pass ({@link judgeLink}) is synchronous and
 * does **no directory listing, no href resolution and no realpath** — every one
 * of those facts travels to it, the columns in {@link LinkFactTables} and
 * the resolution on the entry.
 *
 * ⚠️ **The judge is still not I/O-free, and no comment in this file may claim it
 * is.** {@link gitIgnoreSafetyIssue} asks at judgement time whether git ignores a
 * FOLDER, or a target the system would not show: a lookup where there is a
 * `GitTracker`, for most paths, and a git command where there is none.
 *
 * {@link validateLink} is the one-shot composition for a caller with a single
 * link.
 */

import { createRegistryIssue, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { classifyFsFault, issueLocation, linkResolutionFault, safePath, toForwardSlash, toNfc } from '@vibe-agent-toolkit/utils';
import { type GitTracker, isGitIgnored, type ShippingRefusal, shippingRefusalWords, whetherEachShips } from '@vibe-agent-toolkit/utils/git';
import { type RealpathTable, fillRealpaths, type PathSpellingRequest, realpathRowFrom, type VerifiedPrefix, type AbsenceCause, type RealpathFault, fillPathSpellings, spellingWalkRoot, pathSpellingFrom, type PathSpellingTable, transientRefusalClause, type FilenameMatch, FsLookupCache, followedKindSync } from '@vibe-agent-toolkit/utils/io';

import type { DeferredArtifacts } from './deferred-artifacts.js';
import type { NotAdmittedLog } from './not-admitted.js';
import type { ResourceLink } from './types.js';
import {
  isWithinProjectFrom,
  locationRoot,
  projectRootResolution,
  resolveLocalHref,
  type ResolveLocalHrefResult,
} from './utils.js';

type LinkIssueExtras = Partial<Pick<ValidationIssue, 'location' | 'line' | 'link' | 'suggestion'>>;

/**
 * Build the common `createRegistryIssue` extras for a link issue: relative
 * location, the problematic href, the line (only when defined — required for
 * exactOptionalPropertyTypes), and an optional suggestion.
 *
 * 🪤 Pass no `suggestion` rather than `''`: the spread puts whatever is given
 * onto the issue, and an empty string is a field that says nothing — present
 * on every issue that had no remedy to offer, copied from one builder to the
 * next. A caller with nothing to suggest omits the argument.
 *
 * 🔑 Every PATH a message prints goes through {@link messagePath}, the same root
 * `location` is expressed against. One issue, one root.
 */
function linkExtras(
  link: JudgedLink,
  sourceFilePath: string,
  projectRoot: string | undefined,
  suggestion?: string,
): LinkIssueExtras {
  return {
    location: issueLocation(sourceFilePath, locationRoot(projectRoot)),
    link: link.href,
    ...(link.line !== undefined && { line: link.line }),
    ...(suggestion !== undefined && { suggestion }),
  };
}

/**
 * How a message spells an absolute path: against the root `location` uses.
 *
 * 🚨 Four builders used to do `projectRoot ? issueLocation(p, projectRoot) : p`
 * — relative when a root was known and ABSOLUTE otherwise — while `linkExtras`
 * relativised the same issue's `location` to `process.cwd()` in that case
 * ({@link locationRoot}: `location` is contractually relative, so "no root" is
 * not an option). One issue carried two roots, and the absolute one is the
 * developer's home directory in every CI log. A fifth builder printed the
 * absolute path unconditionally. One rule now, five sites.
 */
function messagePath(absolutePath: string, projectRoot: string | undefined): string {
  return issueLocation(absolutePath, locationRoot(projectRoot));
}

/**
 * The link fields judging reads: every `ResourceLink` field but `nodeType`.
 * Judging never reads the node type, and a link a frontmatter field declares
 * came from no AST node, so it has none to state.
 */
export type JudgedLink = Omit<ResourceLink, 'nodeType'>;

/**
 * One link paired with the file it was found in — the unit the fill pass takes.
 */
export interface LinkEntry {
  link: JudgedLink;
  sourceFilePath: string;
}

/**
 * A link entry paired with its ONE resolution — computed in the fill pass by
 * {@link resolveLinkEntry}, and never recomputed.
 *
 * `resolution` is absent exactly for the link types with no local target
 * (`anchor`, `external`, `email`, `embedded`, `unknown`), and present for every
 * `local_file` / `local_directory` — which is why {@link judgeLink} throws
 * rather than resolving one itself when it finds the field missing.
 */
export interface ResolvedLinkEntry extends LinkEntry {
  resolution?: ResolveLocalHrefResult;
}

/**
 * Pass 1′, step 1: resolve one entry, once.
 *
 * ⚠️ **`resolveLocalHref` is not pure, which is the whole reason this step
 * exists as its own pass.** Its absolute-path branch calls `isWithinProject`,
 * which is two `fs.realpathSync` — so "just resolve again where you need it" is
 * two extra syscalls per root-absolute link, not free string work. Resolve here;
 * carry the result.
 *
 * @param entry - A link and the file it was found in
 * @param projectRoot - Project root for absolute-path references
 */
export function resolveLinkEntry(entry: LinkEntry, projectRoot?: string): ResolvedLinkEntry {
  if (entry.link.type !== 'local_file' && entry.link.type !== 'local_directory') {
    return entry;
  }

  return {
    ...entry,
    resolution: resolveLocalHref(entry.link.href, entry.sourceFilePath, projectRoot),
  };
}

/**
 * Pass 1′, step 1 over a whole corpus: resolve every entry exactly once.
 *
 * @param entries - Links paired with their source files
 * @param projectRoot - Project root for absolute-path references
 * @returns The same entries, in the same order, each carrying its resolution
 */
export function resolveLinkEntries(
  entries: Iterable<LinkEntry>,
  projectRoot?: string,
): ResolvedLinkEntry[] {
  const resolved: ResolvedLinkEntry[] = [];
  for (const entry of entries) {
    resolved.push(resolveLinkEntry(entry, projectRoot));
  }
  return resolved;
}

/**
 * Pass 1′, step 2: the local targets the fill must judge, each paired with the
 * file that referenced it — the exact input for `fillPathSpellings`.
 *
 * ⚠️ **The referrer is not decoration.** It is what tells the fill where to
 * start judging: everything the two paths share was enumerated off disk, and
 * everything below that is what the link TEXT contributed. See
 * `spellingWalkRoot`. A fill handed only the target path can judge nothing but
 * the basename — which is the defect this pass exists to close.
 *
 * **Pure.** It reads the resolutions {@link resolveLinkEntries} already
 * computed; it resolves nothing and touches no filesystem.
 *
 * ⚠️ **Invariant: the fill set and the judged set are the SAME OBJECTS, not two
 * computations kept in step.** This function and {@link validateLocalFileLink}
 * both read `entry.resolution` — there is no second `resolveLocalHref` call
 * anywhere for them to disagree with.
 *
 * **Why that is worth insisting on:** the table lookup THROWS on a missing row,
 * so any divergence is a crash in a shipped command rather than a wrong answer
 * — loudly in two of the three lanes, and mislabelled as a schema error in the
 * third (see {@link LinkFactTables}). The previous shape resolved twice, once
 * either side of the fill's `await`, and
 * `resolveLocalHref`'s absolute branch is filesystem-dependent (`isWithinProject`
 * realpaths both sides) — so a symlink changing inside that window could flip a
 * link from `absolute_escapes_root` to `resolved`, and the judge would ask about
 * a path the fill never listed. Identity closes that TOCTOU window outright.
 *
 * @param resolved - Entries already carrying their resolutions
 * @returns Referrer/target pairs, in entry order; duplicates are left in (the fill de-dupes)
 */
export function linkTargets(resolved: Iterable<ResolvedLinkEntry>): PathSpellingRequest[] {
  const targets: PathSpellingRequest[] = [];

  for (const { resolution, sourceFilePath } of resolved) {
    if (resolution?.kind === 'resolved') {
      targets.push({ referrer: sourceFilePath, target: resolution.resolvedPath });
    }
  }

  return targets;
}

/**
 * The pass-1′ columns the judge reads. Fill them with {@link fillLinkFacts}.
 *
 * ⚠️ **A missing row in any table THROWS**, by design (`pathSpellingFrom`,
 * `realpathRowFrom`): a divergence between the filled set and the judged set is a
 * programming error, and a crash names it — where a silent recompute would only
 * make the run slower and a `null` degradation would answer wrongly. The
 * corollary is that the fill and the judge must also agree on *whether a column
 * is populated at all*, which is what {@link needsRealpathColumn} is for.
 *
 * ⚠️ **"The crash names itself" now holds in all three judging lanes — keep it
 * that way.** In the registry's own link pass (`ResourceRegistry.validate`), in
 * {@link validateLink}, and in the **frontmatter** lane, the throw propagates
 * and its message (`No canonical path for "…". Fill it with fillRealpaths()
 * before judging.`) reaches the operator intact. The frontmatter lane was the
 * exception until the collection-schema `try` in `resource-registry.ts` was
 * narrowed to the schema load/compile alone: `validateFrontmatterLinks` used to
 * sit inside it, so a fill/judge divergence surfaced as `Failed to load or parse
 * frontmatter schema '<schema>'` against a file whose schema was perfectly fine,
 * once per resource in the collection. Do not widen that `try` back over link
 * validation, and do not add a `catch` around these calls anywhere — turning the
 * crash into a finding is exactly what this design refuses.
 */
export interface LinkFactTables {
  /**
   * The spelling column: how faithfully each judged link's WHOLE resolved path
   * is spelled, every component of it. Keyed by the (referrer, target) pair —
   * `fillPathSpellings` derives that key itself, so pass it the pairs
   * {@link linkTargets} produced.
   */
  spellings: PathSpellingTable;
  /**
   * The realpath column: every local target **plus the project root**, keyed by
   * the path string exactly as the fill was handed it.
   *
   * **Empty whenever {@link needsRealpathColumn} is false** — judgement cannot
   * reach it then, so filling it would be pure added syscalls on the common
   * path.
   */
  realpaths: RealpathTable;
  /**
   * The shipping column: what each target in the project is ({@link Shipping}), and each file that links to one something
   * is to be said of. Empty whenever {@link needsRealpathColumn} is false.
   */
  shipping: ReadonlyMap<string, Shipping>;
}

/** A folder, a file that may ship, or why a file may not. */
export type Shipping = 'folder' | 'ships' | ShippingRefusal;

/**
 * What the judge reads: the filled columns, plus the policy.
 *
 * **This bag deliberately carries no filesystem handle** — no `FsLookupCache`,
 * no lister — so nothing the judge is *handed* can list a directory or
 * canonicalize a path; both facts arrive already materialised in
 * {@link LinkFactTables}.
 *
 * ⚠️ **Withholding the handle does not make the judge I/O-free, and this type
 * must not be read as claiming it does.** The judge's own module imports
 * `isGitIgnored` directly, so {@link gitIgnoreSafetyIssue} can still run git
 * without asking this bag for anything. See the module docblock.
 */
export interface JudgeLinkOptions extends LinkFactTables {
  /** Project root directory (for git-ignore checking) */
  projectRoot?: string;
  /** Skip git-ignore checks (optimization when checkGitIgnored is false) */
  skipGitIgnoreCheck?: boolean;
  /** Git tracker for efficient git-ignore checking (optional, improves performance) */
  gitTracker?: GitTracker;
  /** Strictly resolve HTML fragment anchors against element ids/names (default: false). HTML fragments are often runtime-defined by JS, so a static miss is not proof of breakage. */
  checkHtmlAnchors?: boolean;
  /**
   * Deferred build-artifact model (a skill's `files:` config). A `local_file`
   * target covered by this model's `covers()` is reported as an info-severity
   * `LINK_DEFERRED_ARTIFACT` instead of an error, in two cases:
   *
   * - The target does not exist on disk yet — instead of `LINK_BROKEN_FILE`
   *   (see {@link deferredArtifactIssue}).
   * - The target exists but is gitignored — instead of `LINK_TO_GITIGNORED`
   *   (see {@link gitIgnoreSafetyIssue}); the expected state of a build
   *   artifact once a build has run, not a leak.
   *
   * Both mirror the same downgrade `vat skills validate` already performs for
   * the same declared artifact via the agent-skills walker.
   */
  deferredArtifacts?: DeferredArtifacts;
  /**
   * Files the population enumerated and did not admit — could not READ
   * (`RESOURCE_UNREADABLE`) or whose parse was refused
   * (`RESOURCE_PARSE_LIMIT_EXCEEDED` / `RESOURCE_PARSE_WORKER_DIED`) — as
   * {@link unreadableTargetsFrom} shapes the registry's two logs.
   *
   * 🪤 **Without it, a link INTO such a file reads as clean.** The file is on
   * disk and its parent lists it, so existence passes; but it never entered the
   * fragment index, so `checkAnchor` answers `'skip'` for its anchor exactly
   * as it would for a non-markdown target, and `skip` is judged as nothing to
   * report. The link row said nothing and `linksChecked` counted it — the
   * refused-DIRECTORY lane's "existence and anchor are unverified" finding,
   * one notch down and silent. With this set the judge can tell "not indexed
   * because VAT was never asked to read it" from "not indexed because VAT was
   * refused", and reports the second as `LINK_TARGET_UNREADABLE`.
   *
   * A refused parse is the same gap: the file never entered the fragment index
   * either, so its anchors are unverified too.
   *
   * Not a second ledger: it is a lookup VIEW over the logs the registry
   * already keeps (`getNotAdmitted()`), built once per run.
   */
  unreadableTargets?: UnreadableTargets;
}

/**
 * The files a run enumerated and did not admit, keyed for the judge:
 * NFC-normalised absolute path → why its anchors cannot be looked up, and what
 * clears that.
 *
 * Keyed the way {@link fragmentIndex} keys — NFC, see that function — because
 * it is queried with the same derived-from-link-text path `checkAnchor` is, and
 * for the same reason: on macOS the enumerated spelling and the link's spelling
 * of one file routinely differ in normalization form.
 */
export type UnreadableTargets = ReadonlyMap<string, { readonly why: string; readonly remedy: string }>;

/**
 * Shape the registry's two not-admitted logs into the judge's lookup.
 *
 * @param log - Files enumerated and not read (each with the errno the platform
 *   reported, when it reported one), and files whose parse was refused
 * @returns The lookup {@link JudgeLinkOptions.unreadableTargets} takes
 */
export function unreadableTargetsFrom(log: NotAdmittedLog): UnreadableTargets {
  const targets = new Map<string, { why: string; remedy: string }>();
  for (const { filePath, code } of log.unreadable) {
    const errno = code === undefined ? '' : ` (${code})`;
    targets.set(toNfc(filePath), {
      why: `it could not be read${errno}, so it holds no headings this run could look the anchor up in (it is the file reported as RESOURCE_UNREADABLE)`,
      remedy: 'Fix the permissions on that file, then validate again.',
    });
  }
  for (const { filePath, code, reason } of log.parseRefused) {
    targets.set(toNfc(filePath), {
      why: `${reason}, so its anchors are unverified (it is the file reported as ${code})`,
      remedy: 'Simplify or exclude that file, then validate again.',
    });
  }
  return targets;
}

/**
 * The judge's options minus the filled columns: the policy inputs alone.
 *
 * ⚠️ **This is not "the inputs of the checks that need no filesystem fact" — no
 * such check exists.** {@link gitIgnoreSafetyIssue} needs the canonical path of
 * its target and of the project root, and reads both out of
 * {@link LinkFactTables.realpaths}; it takes {@link GitIgnoreCheckOptions}, not
 * this type. `LinkPolicyOptions` is only the *carrier* shape — what
 * {@link ValidateLinkOptions} extends, and what {@link needsRealpathColumn}
 * inspects — never a complete input to judging.
 */
export type LinkPolicyOptions = Omit<JudgeLinkOptions, keyof LinkFactTables>;

/**
 * What {@link gitIgnoreSafetyIssue} reads: the policy plus the filled columns
 * it consumes. Spelled as its own type so the check's dependency on a *filled
 * table* is visible in its signature rather than buried in its body.
 */
export type GitIgnoreCheckOptions = LinkPolicyOptions & Pick<LinkFactTables, 'realpaths' | 'shipping'>;

/**
 * What the one-shot composition reads: the judge's options, minus the table it
 * fills itself, plus the cache it fills with.
 */
export interface ValidateLinkOptions extends LinkPolicyOptions {
  /**
   * Per-run filesystem lookup memo, shared by every link in the run.
   *
   * Required rather than optional on purpose: resolving a link needs a listing of
   * the target's parent directory, and a corpus resolves thousands of links into a
   * few hundred directories. An optional cache is one an options literal quietly
   * omits, and the omission is invisible — the answers stay correct and the
   * syscalls come back.
   */
  fsCache: FsLookupCache;
}

/**
 * Whether judgement can reach the realpath column — **the one gate the fill and
 * the judge MUST agree on.**
 *
 * {@link gitIgnoreSafetyIssue} short-circuits before it ever asks about a
 * canonical path when git-ignore checking is off or there is no project root; in
 * that configuration a realpath fill would be pure added syscalls, which is the
 * exact regression the realpath column exists to remove. So the fill asks this
 * predicate too, and fills an EMPTY table when it is false.
 *
 * ⚠️ **Never inline this condition on either side.** `realpathRowFrom` throws on a
 * missing row, so a fill that skips the column while the judge still reads it is
 * not a slow path — it is a crash in a shipped command, and in the frontmatter
 * lane not even a legible one (see {@link LinkFactTables}).
 *
 * Returns a type predicate so both call sites get `projectRoot: string` narrowed
 * out of it, rather than re-testing it and drifting.
 *
 * @param policy - Any options bag carrying the two policy fields
 */
export function needsRealpathColumn<
  T extends { projectRoot?: string | undefined; skipGitIgnoreCheck?: boolean | undefined },
>(policy: T): policy is T & { projectRoot: string } {
  return policy.skipGitIgnoreCheck !== true && policy.projectRoot !== undefined;
}

/**
 * Pass 1′: materialise every column the judge will read, over exactly the
 * entries about to be judged.
 *
 * The two fills run **concurrently** — they are independent syscall sets, and
 * sequencing them would serialise every `realpath` behind the last `readdir`.
 *
 * ⚠️ **"Concurrently" here is a change in KIND, not just an ordering.** The two
 * waves now overlap, and they are bounded by different things:
 * `fillPathSpellings` by distinct *directories* on the walked paths (hundreds on
 * a large corpus),
 * `fillRealpaths` by distinct *files* — ~770 on VAT itself and several thousand
 * on the 1,484-document adopter. Both are issued as a single `Promise.all` each,
 * so the peak in-flight request count is the sum, landing on libuv's 4-thread
 * pool. The pool queues the excess rather than spawning for it, so this is a
 * queue-depth change and not an unbounded fan-out — but it is a real one, and
 * anything added to this function should be weighed against it rather than
 * assumed free.
 *
 * ⚠️ **TOCTOU: canonicalization moved EARLIER, and that widens one window.** At
 * HEAD the `realpath` ran strictly *after* the existence verdict, at judgement
 * time. It now runs here, concurrent with the very `readdir` that produces that
 * verdict, so a target created or deleted inside the window is judged from two
 * facts taken at slightly different instants. Both directions are reachable: a
 * target can be listed-as-present but realpath'd-as-absent, in which case its row
 * falls back to `safePath.resolve` and — under a project root reached through a
 * symlink — containment reads false, the check returns early, and the git-ignore
 * check is silently skipped; or listed-as-absent but realpath'd-as-present, in
 * which case the existence check returns first and the row is simply never read.
 * This is **accepted, not closed**: closing it needs a filesystem snapshot that
 * does not exist. It differs from the resolution TOCTOU argued on
 * {@link linkTargets}, which *is* closed outright, by identity — that one
 * could be, this one cannot.
 *
 * ⚠️ **With the gate open, this always costs at least one syscall — even with
 * zero local targets** — because `policy.projectRoot` is appended
 * unconditionally. `fillRealpaths` documents that empty input yields an empty
 * table with no syscalls; that is a property of *that* function and does not
 * carry across to this one. The no-syscall case here is the gate being CLOSED
 * ({@link needsRealpathColumn} false), never an empty target list.
 *
 * ⚠️ **The realpath fill is a deliberate SUPERSET of what the judge asks
 * about.** The judge only reaches {@link gitIgnoreSafetyIssue} for targets that
 * *exist* — the deferred-artifact and existence checks return first — whereas
 * this canonicalizes every resolved target. Narrowing it to "targets that exist"
 * would mean recomputing the existence verdict here, i.e. two computations kept
 * in step: precisely the drift hazard {@link linkTargets} exists to close. A
 * superset is always safe (`realpathRowFrom` throws only on a *missing* row, and
 * a target the OS declined to resolve is a row carrying its fault, never a
 * rejection), and it costs one failed `realpath` per broken link — which a green
 * corpus does not pay at all. Do not "optimize" this into a bug.
 *
 * The project root is the one row whose fault stops the run: it is not a link
 * target but the namespace every target is compared in, and a containment answer
 * against a root the OS would not resolve is no answer.
 *
 * @throws FsFaultError (source) when the OS declines or fails to resolve the project root
 *
 * The project root is a row of its own, and that is where half the measured
 * syscalls went: canonicalizing a run-constant root once per *link* was the
 * defect (ledger D8), not the realpath itself.
 *
 * @param resolved - Entries already carrying their resolutions
 * @param fsCache - Per-run lookup cache (one instance per validation run)
 * @param policy - The judge's policy
 * @returns The columns, filled over the same target set
 */
export async function fillLinkFacts(
  resolved: readonly ResolvedLinkEntry[],
  fsCache: FsLookupCache,
  policy: { projectRoot?: string | undefined; skipGitIgnoreCheck?: boolean | undefined; gitTracker?: GitTracker | undefined },
): Promise<LinkFactTables> {
  const targets = linkTargets(resolved);

  const [spellings, realpaths] = await Promise.all([
    fillPathSpellings(targets, fsCache),
    needsRealpathColumn(policy)
      ? fillRealpaths([...targets.map(({ target }) => target), policy.projectRoot], fsCache)
      : Promise.resolve<RealpathTable>(new Map()),
  ]);
  if (policy.projectRoot !== undefined) refuseUnresolvedRoot(realpaths, policy.projectRoot);

  return { spellings, realpaths, shipping: needsRealpathColumn(policy) ? shippingOf(resolved, realpaths, policy) : new Map() };
}

/**
 * What each target in the project is, and each file that links to one something is to be said of: git is asked about all the
 * targets together, then about those files.
 */
function shippingOf(
  resolved: readonly ResolvedLinkEntry[],
  realpaths: RealpathTable,
  { projectRoot, gitTracker }: { projectRoot: string; gitTracker?: GitTracker | undefined },
): Map<string, Shipping> {
  const rows = new Map<string, Shipping>();
  const ask = (paths: Iterable<string>): void => {
    const files = [...new Set(paths)].filter((path) => !rows.has(path));
    for (const [at, answer] of whetherEachShips(files, { projectRoot, namedBy: 'document', gitTracker }).entries()) {
      rows.set(files[at] ?? '', 'why' in answer ? answer : 'ships');
    }
  };
  const isFaulted = (target: string): boolean => realpathRowFrom(realpaths, target).fault !== null;
  const inProject = linkTargets(resolved).filter(({ target }) => isWithinProjectFrom(realpaths, target, projectRoot));
  const targets = new Set(inProject.map(({ target }) => target));
  // Nothing ships from here, so a folder is asked about by the path as written alone.
  for (const target of targets) if (!isFaulted(target) && isFolder(target, projectRoot)) rows.set(target, 'folder');
  ask(targets);
  ask(inProject.filter(({ target }) => rows.get(target) !== 'ships' || isFaulted(target)).map(({ referrer }) => referrer));
  return rows;
}

/** A row of the shipping column. One that is missing was never filled, which is a defect. */
function shippingRowFrom(shipping: LinkFactTables['shipping'], path: string): Shipping {
  const row = shipping.get(path);
  if (row === undefined) throw new Error(`No shipping row for "${path}". Fill it with fillLinkFacts() before judging.`);
  return row;
}

/**
 * Throw the project root's resolution fault, if its row carries one.
 *
 * @param realpaths - The filled column (empty when the gate is closed)
 * @param projectRoot - The project root, a row of that column when it is filled
 */
function refuseUnresolvedRoot(realpaths: RealpathTable, projectRoot: string): void {
  const fault = realpaths.get(projectRoot)?.fault;
  if (fault === undefined || fault === null) return;
  throw classifyFsFault(fault.error, projectRootResolution(projectRoot));
}

/**
 * Carry a one-shot caller's options across to the judge, swapping the cache it
 * filled with for the columns it filled.
 *
 * **Copied field by field rather than spread, so `fsCache` cannot travel.** A
 * `{ ...options, spellings }` would hand the judge the very filesystem handle
 * {@link JudgeLinkOptions} exists to withhold — the property would survive in the
 * object even though the type never mentions it. The per-field
 * `...(x !== undefined && { x })` idiom is what `exactOptionalPropertyTypes`
 * requires for optional fields.
 *
 * @param options - The one-shot caller's options (may be absent entirely)
 * @param tables - Columns just filled by {@link fillLinkFacts} for exactly the
 *   links about to be judged
 */
export function judgeOptionsFrom(
  options: ValidateLinkOptions | undefined,
  tables: LinkFactTables,
): JudgeLinkOptions {
  return {
    spellings: tables.spellings,
    realpaths: tables.realpaths,
    shipping: tables.shipping,
    ...(options?.projectRoot !== undefined && { projectRoot: options.projectRoot }),
    ...(options?.skipGitIgnoreCheck !== undefined && {
      skipGitIgnoreCheck: options.skipGitIgnoreCheck,
    }),
    ...(options?.gitTracker !== undefined && { gitTracker: options.gitTracker }),
    ...(options?.checkHtmlAnchors !== undefined && { checkHtmlAnchors: options.checkHtmlAnchors }),
    ...(options?.deferredArtifacts !== undefined && {
      deferredArtifacts: options.deferredArtifacts,
    }),
    ...(options?.unreadableTargets !== undefined && {
      unreadableTargets: options.unreadableTargets,
    }),
  };
}

/**
 * Decide a single already-resolved link against an already-filled sibling-name
 * table.
 *
 * **Synchronous, and it does no directory listing, no href resolution and no
 * realpath** — the listing and the canonical paths came from the fill's columns,
 * the resolution rides on `entry`. Callers that have already filled (the
 * registry, frontmatter validation) call this directly; {@link validateLink} is
 * the ad-hoc entry point that resolves and fills for one link first.
 *
 * ⚠️ **It is still not I/O-free**: {@link gitIgnoreSafetyIssue} can ask whether git
 * ignores a folder, or a target the system would not show.
 *
 * @param entry - The link, its source file, and its one resolution
 * @param fragmentsByFile - Fragment index: file path → set of valid fragments (markdown slugs + HTML id/name)
 * @param options - Judge options, carrying the filled table
 * @returns ValidationIssue if link is broken, null if valid
 * @throws If a local entry carries no resolution, or if the table has no row for
 *   a local target — see {@link linkTargets}
 */
export function judgeLink(
  entry: ResolvedLinkEntry,
  fragmentsByFile: FragmentIndex,
  options: JudgeLinkOptions,
): ValidationIssue | null {
  const { link, sourceFilePath } = entry;

  switch (link.type) {
    case 'local_file':
    case 'local_directory':
      return validateLocalFileLink(entry, fragmentsByFile, options);

    case 'anchor':
      return validateAnchorLink(link, sourceFilePath, fragmentsByFile, options);

    case 'external':
      // External URLs are not validated - don't report them
      return null;

    case 'email':
      // Email links are valid by default
      return null;

    case 'embedded':
      // Self-contained inline resources (data:/blob:) have no target to
      // validate — valid by default, don't report them.
      return null;

    case 'unknown':
      return createRegistryIssue(
        'LINK_UNKNOWN',
        'Unknown link type',
        linkExtras(link, sourceFilePath, options.projectRoot),
      );

    default: {
      // TypeScript exhaustiveness check
      const _exhaustive: never = link.type;
      return _exhaustive;
    }
  }
}

/**
 * Validate a single link in a markdown resource — the ad-hoc, one-shot entry
 * point: it fills a one-link sibling-name table and immediately judges it.
 *
 * A caller with many links should not loop over this; that reinstates one
 * directory listing and one project-root realpath per link, serialised behind
 * the previous link's `await`. Resolve once with {@link resolveLinkEntries},
 * fill once with {@link fillLinkFacts}, and call {@link judgeLink} per entry
 * instead.
 *
 * Its signature and its answers are unchanged by the fill/judge split, and are
 * pinned as such by the existing `validateLink` test corpus — several of whose
 * cases pass no `options` at all.
 *
 * @param link - The link to validate
 * @param sourceFilePath - Absolute path to the file containing the link
 * @param fragmentsByFile - Fragment index: file path → set of valid fragments (markdown slugs + HTML id/name)
 * @param options - Validation options (fsCache, projectRoot, skipGitIgnoreCheck)
 * @returns ValidationIssue if link is broken, null if valid
 *
 * @example
 * ```typescript
 * const issue = await validateLink(link, '/project/docs/guide.md', headingsMap, {
 *   fsCache,
 *   projectRoot: '/project',
 *   skipGitIgnoreCheck: false
 * });
 * if (issue) {
 *   console.log(`${issue.severity}: ${issue.message}`);
 * }
 * ```
 */
export async function validateLink(
  link: JudgedLink,
  sourceFilePath: string,
  fragmentsByFile: FragmentIndex,
  options?: ValidateLinkOptions
): Promise<ValidationIssue | null> {
  const entry = resolveLinkEntry({ link, sourceFilePath }, options?.projectRoot);

  // No options at all means no run to scope a cache to (single ad-hoc call);
  // a fresh instance is exactly the old, un-memoized behaviour.
  const tables = await fillLinkFacts(
    [entry],
    options?.fsCache ?? new FsLookupCache(locationRoot(options?.projectRoot)),
    options ?? {},
  );

  return judgeLink(entry, fragmentsByFile, judgeOptionsFrom(options, tables));
}

/**
 * Convert a resolution failure kind to a broken_file ValidationIssue. Returns
 * null for `resolved` (caller continues) and `anchor_only` (defensive no-op —
 * the parser classifies anchor-only hrefs as 'anchor', not 'local_file').
 */
export function resolutionFailureIssue(
  resolved: ReturnType<typeof resolveLocalHref>,
  link: JudgedLink,
  sourceFilePath: string,
  projectRoot?: string,
): ValidationIssue | null {
  if (resolved.kind === 'absolute_no_root') {
    return createRegistryIssue(
      'LINK_BROKEN_FILE',
      `Absolute-path link "${link.href}" requires a configured projectRoot; ` +
        `none was provided. Configure vibe-agent-toolkit.config.yaml or run ` +
        `from within a git repository.`,
      linkExtras(
        link,
        sourceFilePath,
        projectRoot,
        'Rewrite as a source-relative link, or run from a directory with a config or git ancestor.',
      ),
    );
  }

  if (resolved.kind === 'absolute_escapes_root') {
    return createRegistryIssue(
      'LINK_BROKEN_FILE',
      `Absolute-path link "${link.href}" escapes the project root via path traversal.`,
      linkExtras(link, sourceFilePath, projectRoot),
    );
  }

  return null;
}

/**
 * Convert a non-existent file result into a broken_file ValidationIssue.
 * Returns null when the file exists.
 */
export function fileExistenceIssue(
  fileResult: { exists: boolean; resolvedPath: string; correction?: PathCorrection },
  link: JudgedLink,
  sourceFilePath: string,
  projectRoot?: string,
): ValidationIssue | null {
  if (fileResult.exists) return null;

  if (fileResult.correction) {
    const { asked, actual } = fileResult.correction;
    return createRegistryIssue(
      'LINK_BROKEN_FILE',
      `File found but case mismatch: expected "${asked}" but found "${actual}". This will fail on case-sensitive filesystems (Linux). Update the link to match what is on disk. Every path component is checked, so the spelling quoted here is the whole correction.`,
      linkExtras(link, sourceFilePath, projectRoot, `Use "${actual}" instead of "${asked}"`),
    );
  }

  // Spell the missing file the same way the sibling `location` does — see
  // `messagePath`. An absolute path here leaks the developer's home directory
  // into every CI log, the same reason `location` is required to be relative.
  return createRegistryIssue(
    'LINK_BROKEN_FILE',
    `File not found: ${messagePath(fileResult.resolvedPath, projectRoot)}`,
    linkExtras(link, sourceFilePath, projectRoot),
  );
}

/** The refusal detail an `absent` spelling carries when a listing was refused. */
type UnreadableDirectory = Extract<AbsenceCause, { kind: 'directory_unreadable' }>;

/**
 * A refused listing together with what the walk established ABOVE it — the
 * verdict on the components it did get to judge, which a report must not
 * discard (see {@link VerifiedPrefix}).
 */
export interface UnreadableTarget {
  readonly refusal: UnreadableDirectory;
  readonly verified: VerifiedPrefix;
}

/**
 * What {@link validateResolvedFile} learned about one link target, read by every
 * downstream issue builder. The helpers below each take the narrowest slice of
 * it they actually use, so a unit test hands only the fields under test.
 */
export interface FileVerification {
  /** Does the target resolve at all — on the machine running validation. */
  exists: boolean;
  /**
   * Non-null when NO verdict could be reached: a directory on the path is
   * traversable but could not be LISTED, so the target may well open. It holds
   * *which* directory refused and with what errno.
   *
   * ⚠️ **Read it before reading anything else on this object.** With it set,
   * `exists` is `false` only because nothing could be confirmed — not because
   * anything was found missing — and every issue derived from that `false`
   * (a broken file, a not-yet-materialized artifact) would be fabricated.
   * {@link validateLocalFileLink} returns before any of them, by way of
   * {@link unreadableTargetIssue}.
   *
   * ⛔ **Returning *nothing* is equally wrong, and that was the second defect
   * here.** The five checks this field suppresses are suppressed silently
   * unless something says so, and a report that cannot distinguish "checked,
   * clean" from "never checked" is the green-without-running shape. So it earns
   * an issue of its own — never `LINK_BROKEN_FILE`, and never silence.
   *
   * 🔑 **A cause rather than a boolean, and that is the third fix.** A flag
   * could say only "a directory on that path refused", which on a five-segment
   * path names three candidates and no errno — a remedy a reader cannot aim.
   *
   * 🪤 **And the verdict on the components above the refusal, which is the
   * fourth.** Those WERE listed and judged; a case mismatch found there is a
   * finding on its own, and the message must not call it unverified.
   */
  unreadable: UnreadableTarget | null;
  /** Absolute filesystem path the link resolved to. */
  resolvedPath: string;
  /** How the asked-for path matched disk, at its WORST-spelled component. */
  match: FilenameMatch;
  /**
   * The smallest correction that makes the whole path open, or absent when
   * nothing needs correcting (`exact`) or nothing matched at all (`absent`).
   *
   * ⚠️ **A path, not a name — and that is the fix, not a flourish.** When only
   * the basename is misspelled this holds exactly the two basenames, and every
   * message reads as it always did. When a DIRECTORY component is misspelled
   * too, a basename-only correction is one a reader can follow verbatim and
   * still land on a 404. See {@link pathCorrection}.
   */
  correction?: PathCorrection;
}

/** Two spellings of the same path suffix: what was asked for, and what disk holds. */
export interface PathCorrection {
  /** The suffix as the link spelled it, from the first wrong component down. */
  asked: string;
  /** The same suffix as disk spells it. */
  actual: string;
}

/**
 * The smallest suffix of a path that differs between the two spellings.
 *
 * Leading components that match byte for byte are trimmed, so a message quotes
 * every component the author has to change and no component they do not. When
 * only the last component differs, that is one basename against another — which
 * is why this reports identically to the basename-only judge it replaced in the
 * case that judge got right.
 *
 * @param asked - The path as the link spelled it, relative to the walk root
 * @param actual - The same path as disk spells it, component for component
 * @returns The differing suffix in both spellings, or undefined when identical
 */
export function pathCorrection(asked: string, actual: string): PathCorrection | undefined {
  // Both arrive from `safePath.relative`, i.e. already forward-slashed; saying
  // so out loud is what makes the split safe on Windows.
  const askedParts = toForwardSlash(asked).split('/');
  const actualParts = toForwardSlash(actual).split('/');

  let differs = 0;
  while (
    differs < askedParts.length &&
    differs < actualParts.length &&
    askedParts[differs] === actualParts[differs]
  ) {
    differs += 1;
  }

  if (differs >= askedParts.length || differs >= actualParts.length) return undefined;
  return {
    asked: askedParts.slice(differs).join('/'),
    actual: actualParts.slice(differs).join('/'),
  };
}

/**
 * Render a filename with every non-ASCII code point escaped (`caf\u{E9}.txt`).
 *
 * ⚠️ **Mandatory for {@link normalizationMismatchIssue}, not decoration.** The
 * whole finding is that two strings which render as the *same glyphs* are
 * different bytes. A message quoting both verbatim shows the reader two
 * identical-looking names and asserts they differ — which reads as a VAT bug,
 * not as a finding. Escaping is what makes the difference legible in a terminal
 * or a CI log.
 *
 * @param name - A filename
 * @returns The same text with non-ASCII code points as `\u{...}` escapes
 */
export function escapeNonAscii(name: string): string {
  return [...name]
    .map((char) => {
      const codePoint = char.codePointAt(0) ?? 0;
      return codePoint < 0x80 ? char : String.raw`\u{` + `${codePoint.toString(16).toUpperCase()}}`;
    })
    .join('');
}

/**
 * Convert a **fold-only** match into a `LINK_NORMALIZATION_MISMATCH` warning:
 * the target is on disk, but the link's spelling and the filename's spelling are
 * the same visible characters in different Unicode normalization forms.
 *
 * Returns null for every other {@link FilenameMatch} — `'exact'` is the healthy
 * case, and `'case_mismatch'`/`'absent'` are already reported (as errors) by
 * {@link fileExistenceIssue}, which runs first.
 *
 * ⚠️ **Why this is a warning and not `LINK_BROKEN_FILE`.** The file genuinely
 * exists and the link genuinely opens where it was written: macOS/APFS and
 * Windows reconcile NFC against NFD at the syscall level. Reporting it as broken
 * would reinstate the exact false positive that folding fixed (the enumerated-vs-derived
 * path class, collected in docs/architecture/resource-scanning-and-caching.md §3.6 —
 * an accented file that plainly exists reported as missing). What folding *also*
 * did was hide the converse: on Linux/ext4 the two forms are simply different
 * filenames, so the link 404s on CI and on most deploy targets while the author's
 * machine says everything is fine. Warning is the honest severity for a finding
 * whose verdict depends on which machine asks.
 *
 * ⚠️ **The remedy names NFC on both sides, deliberately — do not "simplify" it
 * to *use the name on disk*.** Rewriting the link to match an NFD filename does
 * produce a byte-identical pair, but editors, browsers and git checkouts
 * routinely re-normalize typed text to NFC, so that spelling is liable to be
 * silently rewritten and break again. Normalizing the file's own name is the
 * stable end of the pair.
 */
export function normalizationMismatchIssue(
  fileResult: Pick<FileVerification, 'match' | 'resolvedPath' | 'correction'>,
  link: JudgedLink,
  sourceFilePath: string,
  projectRoot?: string,
): ValidationIssue | null {
  if (fileResult.match !== 'normalized' || fileResult.correction === undefined) return null;

  const { asked, actual } = fileResult.correction;
  const nfcPath = toNfc(actual);

  return createRegistryIssue(
    'LINK_NORMALIZATION_MISMATCH',
    `Link resolves only after Unicode normalization: the link spells it ` +
      `"${escapeNonAscii(asked)}" but what is on disk is named ` +
      `"${escapeNonAscii(actual)}". Same visible name, different bytes — ` +
      `this resolves on macOS and Windows and fails on a byte-exact filesystem (Linux).`,
    linkExtras(
      link,
      sourceFilePath,
      projectRoot,
      `Normalize both to NFC: name it "${escapeNonAscii(nfcPath)}" on disk and ` +
        `write the link with that same spelling.`,
    ),
  );
}

/**
 * Convert a missing-file result into a `LINK_DEFERRED_ARTIFACT` info issue when
 * the target is a declared-but-not-yet-materialized `files:` build artifact.
 *
 * Returns null (defer to the normal `fileExistenceIssue` / existing-file path)
 * when:
 * - the file actually exists (`fileResult.exists`) — the existence gate: an
 *   existing covered target must keep its normal anchor/gitignore treatment,
 *   never a deferred downgrade purely from `covers()`;
 * - the file exists under a different case (`fileResult.correction` set) — a
 *   real, if mis-spelled, materialized file, not a not-yet-built one;
 * - no `deferredArtifacts` model was supplied, or it doesn't cover this path.
 */
export function deferredArtifactIssue(
  fileResult: { exists: boolean; resolvedPath: string; correction?: PathCorrection },
  link: JudgedLink,
  sourceFilePath: string,
  deferredArtifacts: DeferredArtifacts | undefined,
  projectRoot?: string,
): ValidationIssue | null {
  if (fileResult.exists || fileResult.correction || !deferredArtifacts?.covers(fileResult.resolvedPath)) {
    return null;
  }

  return createRegistryIssue(
    'LINK_DEFERRED_ARTIFACT',
    `Link targets a build artifact declared in the skill files: config, not yet materialized: ${messagePath(fileResult.resolvedPath, projectRoot)}`,
    linkExtras(link, sourceFilePath, projectRoot),
  );
}

/**
 * Check git-ignore safety: a non-ignored source file must not link to a
 * gitignored target. Returns a ValidationIssue when this rule is violated,
 * null otherwise (including when checks are disabled or out of scope).
 *
 * **The containment test and the shipping answer are table reads** — hence
 * {@link GitIgnoreCheckOptions} rather than {@link LinkPolicyOptions}. The gate
 * it opens on is {@link needsRealpathColumn}, the same predicate
 * {@link fillLinkFacts} uses to decide whether to populate those columns: when it
 * is false this returns before touching either, and the tables it would have
 * read are legitimately empty.
 *
 * ⚠️ **It can still spawn**, for a folder or a target the system would not show.
 */
export function gitIgnoreSafetyIssue(
  link: JudgedLink,
  sourceFilePath: string,
  resolvedTarget: string,
  options: GitIgnoreCheckOptions | undefined,
): ValidationIssue | null {
  // Same predicate the fill asked, so the two can never disagree about whether
  // the tables hold the rows the next lines read.
  if (options === undefined || !needsRealpathColumn(options)) {
    return null;
  }

  if (!isWithinProjectFrom(options.realpaths, resolvedTarget, options.projectRoot)) {
    return null;
  }

  const { fault } = realpathRowFrom(options.realpaths, resolvedTarget);
  // An ignored source can leak nothing, whatever its target is.
  const isSourceIgnored = (): boolean => {
    const source = shippingRowFrom(options.shipping, sourceFilePath);
    return typeof source === 'object' && isIgnored(source);
  };

  const row = shippingRowFrom(options.shipping, resolvedTarget);
  if (row === 'folder') {
    return isIgnoredFolder(resolvedTarget, options) && !isSourceIgnored() ? leakIssue(undefined, link, sourceFilePath, resolvedTarget, options) : null;
  }

  const refusal = row === 'ships' ? undefined : row;
  if ((refusal === undefined && fault === null) || isSourceIgnored()) return null;

  // FAIL-CLOSED: a target git ignores is the leak itself (`LINK_TO_GITIGNORED`), whatever the OS says of where it leads,
  // so an adopter who downgrades `LINK_TARGET_UNREADABLE` silences only a target nobody can answer for.
  // Reported against this one link — never a reason to stop the run.
  const isLeak = (refusal !== undefined && isIgnored(refusal)) || (refusal?.why === 'unreadable' && isGitIgnored(resolvedTarget, options.projectRoot));
  return isLeak
    ? leakIssue(refusal, link, sourceFilePath, resolvedTarget, options)
    : uncheckedTargetIssue(fault, refusal, link, sourceFilePath, resolvedTarget, options.projectRoot);
}

/** Whether a link leads to a folder. One the system will not show is no folder here: `whetherEachShips` says what it is. */
function isFolder(path: string, projectRoot: string): boolean {
  try {
    return followedKindSync(path, projectRoot) === 'directory';
  } catch (error) {
    linkResolutionFault(error);
    return false;
  }
}

/** Whether git ignores a folder, by the path as written. */
function isIgnoredFolder(path: string, { gitTracker, projectRoot }: GitIgnoreCheckOptions & { projectRoot: string }): boolean {
  return gitTracker === undefined ? isGitIgnored(path, projectRoot) : gitTracker.isIgnoredByActiveSet(path);
}

/** Whether git ignores the file, or a link on the way that nobody else then has. */
function isIgnored({ why }: ShippingRefusal): boolean {
  return why === 'ignored' || why === 'ignored-link';
}

/** The issue for a link to what git ignores: a leak, or the expected output of a declared build. */
function leakIssue(
  refusal: ShippingRefusal | undefined,
  link: JudgedLink,
  sourceFilePath: string,
  resolvedTarget: string,
  options: LinkPolicyOptions & { projectRoot: string },
): ValidationIssue {

  // A files:-declared DEST that already exists on disk and is gitignored is
  // the expected post-build state of a materialized build artifact (gitignored
  // dist/ output), not a leak. This check is deliberately unconditional on
  // existence — the target reaching this point already implies it exists (the
  // caller only invokes gitIgnoreSafetyIssue after fileExistenceIssue passes).
  // Downgrade to the same info-severity code deferredArtifactIssue emits for
  // the not-yet-materialized half of the same lifecycle, rather than
  // escalating to LINK_TO_GITIGNORED. An uncovered target still reports the
  // leak below.
  //
  // DEST-ONLY (coversDest, not covers): a files: SOURCE is a real file the
  // author pointed at, not a build output — if it's gitignored, linking to it
  // is exactly the leak this rule exists to catch, so source coverage must
  // NOT exempt it here.
  if (options.deferredArtifacts?.coversDest(resolvedTarget)) {
    return createRegistryIssue(
      'LINK_DEFERRED_ARTIFACT',
      `Link targets a build artifact declared in the skill files: config, materialized and (as expected) gitignored: ${resolvedTarget}`,
      linkExtras(link, sourceFilePath, options.projectRoot),
    );
  }

  const reached = refusal?.link === undefined ? '' : `, which is ${shippingRefusalWords(refusal, options.projectRoot).is}`;
  return createRegistryIssue(
    'LINK_TO_GITIGNORED',
    `Non-ignored file links to gitignored file: ${resolvedTarget}${reached}. Gitignored files are local-only and will not exist in the repository. Remove this link, or link a file git tracks.`,
    linkExtras(link, sourceFilePath, options.projectRoot),
  );
}

/**
 * Validate a local file link (with optional anchor).
 *
 * Synchronous, and it resolves nothing, lists nothing and realpaths nothing: the
 * resolution comes off the entry (the identity {@link linkTargets} depends
 * on), the existence/spelling fact out of `options.spellings`, and the
 * containment fact out of `options.realpaths`.
 *
 * It can still run git, through {@link gitIgnoreSafetyIssue}, for a folder.
 */
function validateLocalFileLink(
  entry: ResolvedLinkEntry,
  fragmentsByFile: FragmentIndex,
  options: JudgeLinkOptions,
): ValidationIssue | null {
  const { link, sourceFilePath, resolution: resolved } = entry;

  if (resolved === undefined) {
    // Resolving here would reinstate exactly the double-resolution (and the
    // TOCTOU window) that carrying the resolution exists to remove.
    throw new Error(
      `Local link "${link.href}" in ${sourceFilePath} was judged without a ` +
        `resolution. Build entries with resolveLinkEntries()/resolveLinkEntry() ` +
        `— the judge must not resolve, because resolving is filesystem work.`,
    );
  }

  if (resolved.kind !== 'resolved') {
    // anchor_only → null no-op; absolute_no_root / absolute_escapes_root → broken_file.
    return resolutionFailureIssue(resolved, link, sourceFilePath, options.projectRoot);
  }

  const fileResult = validateResolvedFile(sourceFilePath, resolved.resolvedPath, options.spellings);

  // 🪤 Judging EVERY component means every ancestor below the walk root must be
  // LISTABLE, where the basename-only judge this replaced only ever listed
  // `dirname(target)`. A `--x` directory is traversable, so a link through one
  // opens exactly as written while `readdir` is refused — and that refusal
  // arrived here as absence, reported as `LINK_BROKEN_FILE: File not found`.
  // Both halves were wrong: the verdict, and the diagnosis.
  //
  // Placed FIRST because every builder below would otherwise speak about a file
  // this run never got to look at: `fileExistenceIssue` would call it missing,
  // `deferredArtifactIssue` would call it an unbuilt artifact, and the anchor
  // check would judge fragments it never read. A gate below any of them is a
  // gate that fires second.
  return unreadableTargetIssue(fileResult, link, sourceFilePath, options.projectRoot)
    ?? judgeVerifiedTarget(entry, resolved, fileResult, fragmentsByFile, options);
}

/**
 * The issue a link VAT was REFUSED the chance to check earns.
 *
 * 🪤 **This used to be a bare `return null`, and the silence was argued for at
 * length in a comment.** The argument got the first half right — a spelling
 * that could not be verified is not a spelling that is wrong, so no broken-file
 * issue may be fabricated — and then drew the wrong conclusion from it. Five
 * checks are skipped for this link (deferred artifact, existence, the gitignore
 * leak, the anchor, and the normalization mismatch — everything
 * {@link judgeVerifiedTarget} runs), and nothing said so: no issue, no counter, nothing a
 * reader of the report could see. "VAT looked and found nothing wrong" and "VAT
 * never got to look" came out of the command as the same output.
 *
 * That is the green-without-running shape, and it used to compound: every one
 * of `EACCES`, `EMFILE`, `ENFILE` and `ELOOP` arrived as the same bare
 * `directory_unreadable`, and `FsLookupCache.readdir` memoized the FAILED
 * promise — so one transient descriptor exhaustion silently unvalidated every
 * link under that directory for the rest of the run, at exit 0. Both halves are
 * closed: the cache drops a *transient* refusal once it has settled (see
 * `isTransientListingCode`), and the cause now carries the errno and the
 * directory, so the message below can say which one and why.
 *
 * 🔑 `LINK_TARGET_UNREADABLE` rather than a new code: it is the registry's
 * existing word for "the walk could not read this target, so it was not
 * checked", and its remedy — fix the permissions, or investigate what changed
 * mid-walk, then re-run — is exactly this one's. What is NOT reused is
 * `LINK_BROKEN_FILE`, which asserts something this run has not learned.
 *
 * 🔑 **The message names the directory and the errno**, which the first version
 * could not: the verdict carried neither, so the only honest thing it could say
 * was "a directory on its path", and on a five-segment path that is three
 * candidates and no remedy. The transient errnos get a different remedy from
 * the stable ones for the same reason — telling someone whose `readdir` hit
 * `EMFILE` to go fix permissions sends them after a fault that is not there.
 *
 * @returns The issue, or null when the target WAS looked at and
 *   {@link judgeVerifiedTarget} should run instead
 */
function unreadableTargetIssue(
  fileResult: Pick<FileVerification, 'unreadable' | 'resolvedPath'>,
  link: JudgedLink,
  sourceFilePath: string,
  projectRoot?: string,
): ValidationIssue | null {
  if (fileResult.unreadable === null) return null;
  const { refusal, verified } = fileResult.unreadable;

  // Both paths are spelled against the root `location` uses, for the same
  // reason `fileExistenceIssue`'s is: an absolute path here is the developer's
  // home directory in every CI log. `AbsenceCause.directory` arrives absolute
  // because the two lanes that read it anchor against different roots —
  // sanitizing it is this lane's job.
  const target = messagePath(fileResult.resolvedPath, projectRoot);
  const directory = messagePath(refusal.directory, projectRoot);
  // The transient clause is `fs-utils`'s, beside the errno list it describes —
  // a lane that words it for itself is a second copy of that list, in prose.
  const remedy = refusal.transient
    ? `${transientRefusalClause(refusal.code)}, so nothing is wrong with the tree — re-run before investigating anything.`
    : `Fix the permissions on that directory, or find out what changed mid-walk, then validate again.`;
  // What the walk learned above the refusal is reported, not discarded — the
  // spelling clause depends on it. The judged prefix is relative to the walk
  // root `fillPathSpellings` chose for this pair, so it is re-anchored from
  // the same root before it is spelled against the project.
  const walkRoot = spellingWalkRoot(sourceFilePath, fileResult.resolvedPath);
  const unverified = verified.match === 'exact'
    ? 'Its existence, spelling and anchor are all unverified'
    : `Its existence and anchor are unverified — but its spelling above that directory was judged and is wrong: "${messagePath(safePath.join(walkRoot, verified.askedPath), projectRoot)}" is spelled "${messagePath(safePath.join(walkRoot, verified.actualPath), projectRoot)}" on disk (${describeSpellingDefect(verified.match)}), which breaks the link on a byte-exact filesystem whatever lies beneath`;

  return createRegistryIssue(
    'LINK_TARGET_UNREADABLE',
    `Link target ${target} was NOT checked: listing the directory "${directory}" was refused (${refusal.code}). This is not a report that the link is broken — a directory can be traversable while refusing a listing (POSIX \`--x\`), in which case the target opens exactly as written. ${unverified}, so treat this as a gap in the run rather than as a clean result. ${remedy}`,
    linkExtras(link, sourceFilePath, projectRoot),
  );
}

/**
 * The issue for a link target the walk found and that nobody can answer for: the OS would not
 * RESOLVE it (`EACCES`/`EPERM` on a hop of a link chain, a device fault), its errno and class named so
 * the remedy can be aimed, or git gave no answer about it. None for one that may not ship for another
 * reason: this check is of ignored files, and packaging says the rest.
 *
 * 🔑 `LINK_TARGET_UNREADABLE`, the registry's word for "this target was not
 * checked", for the same reason {@link unreadableTargetIssue} uses it — the
 * realpath column's refusal is that same fact reached through a different
 * syscall, and a second code would be a second vocabulary for it.
 */
function uncheckedTargetIssue(
  fault: RealpathFault | null,
  refusal: ShippingRefusal | undefined,
  link: JudgedLink,
  sourceFilePath: string,
  resolvedTarget: string,
  projectRoot: string,
): ValidationIssue | null {
  if (fault === null) {
    // Nothing is shipped here: git's silence matters only for what a link leads to in the project.
    const isUnanswered = refusal?.why === 'no-answer' || refusal?.why === 'submodule';
    if (refusal === undefined || !(refusal.why === 'unreadable' || (isUnanswered && refusal.link !== undefined && refusal.askGitIn !== undefined))) return null;
    const { is, remedy } = shippingRefusalWords(refusal, projectRoot);
    return createRegistryIssue(
      'LINK_TARGET_UNREADABLE',
      `Link target ${messagePath(resolvedTarget, projectRoot)} is ${is}. ${remedy}`,
      linkExtras(link, sourceFilePath, projectRoot),
    );
  }
  return createRegistryIssue(
    'LINK_TARGET_UNREADABLE',
    `Link target ${messagePath(resolvedTarget, projectRoot)} was NOT checked for a gitignore leak: resolving where it really leads failed (${fault.errno}, ${fault.faultClass}). The file is there; where a link on its path points is unknown, so treat this as a gap in the run rather than as a clean result. Fix the permission or the device on that path, then validate again.`,
    linkExtras(link, sourceFilePath, projectRoot),
  );
}

/** The one-phrase name of a non-exact spelling verdict, for a message. */
function describeSpellingDefect(match: Exclude<FilenameMatch, 'absent' | 'exact'>): string {
  return match === 'case_mismatch' ? 'a case mismatch' : 'a Unicode normalization mismatch';
}

/**
 * Everything `validateLocalFileLink` judges once the target is known to have
 * been LOOKED at — split out so the refusal gate above reads as one line.
 *
 * At most one issue, by design: see the ordering note at the end.
 */
function judgeVerifiedTarget(
  entry: ResolvedLinkEntry,
  resolved: Extract<ResolveLocalHrefResult, { kind: 'resolved' }>,
  fileResult: FileVerification,
  fragmentsByFile: FragmentIndex,
  options: JudgeLinkOptions,
): ValidationIssue | null {
  const { link, sourceFilePath } = entry;

  const deferred = deferredArtifactIssue(
    fileResult,
    link,
    sourceFilePath,
    options.deferredArtifacts,
    options.projectRoot,
  );
  if (deferred) return deferred;

  const notFound = fileExistenceIssue(fileResult, link, sourceFilePath, options.projectRoot);
  if (notFound) return notFound;

  const gitIgnoreIssue = gitIgnoreSafetyIssue(link, sourceFilePath, fileResult.resolvedPath, options);
  if (gitIgnoreIssue) return gitIgnoreIssue;

  if (resolved.anchor) {
    // Before the anchor is looked up, not after: a refused file is not in the
    // index, so the lookup would answer `'skip'` and the refusal would read as
    // "nothing to check". Existence and spelling WERE verified for this link
    // (the listing holds the name); the anchor is the claim left open.
    const refused = unreadableFileAnchorIssue(resolved.anchor, fileResult.resolvedPath, link, sourceFilePath, options);
    if (refused) return refused;

    const check = checkAnchor(
      resolved.anchor,
      fileResult.resolvedPath,
      fragmentsByFile,
      options.checkHtmlAnchors ?? false,
    );
    if (check === 'broken') {
      return createRegistryIssue(
        'LINK_BROKEN_ANCHOR',
        `Anchor not found: #${resolved.anchor} in ${messagePath(fileResult.resolvedPath, options.projectRoot)}`,
        linkExtras(link, sourceFilePath, options.projectRoot),
      );
    }
  }

  // LAST, and that position is load-bearing: this function returns at most one
  // issue, so anything placed above an error would mask it. Every link that
  // produced an issue before still produces the same one; only links that
  // previously produced `null` can reach this line. The change is additive to
  // the gate, never a weakening of it.
  return normalizationMismatchIssue(fileResult, link, sourceFilePath, options.projectRoot);
}

/**
 * The issue an anchor into a file the population could not READ, or whose parse
 * it refused, earns.
 *
 * The file-level counterpart of {@link unreadableTargetIssue}, and the same
 * code for the same reason: `LINK_TARGET_UNREADABLE` is the registry's word
 * for "the run could not read this target, so it was not checked", and the
 * remedy — fix the permissions, then re-run — is this one's. What differs is
 * how much WAS verified: a refused directory leaves existence open too, a
 * refused file leaves only its content, so only the anchor is called
 * unverified here.
 *
 * Only reached for a link WITH an anchor. A bare link to a refused file has
 * every one of its own claims verified — the name is in the listing, and the
 * spelling and gitignore checks ran above — and the file's own refusal is
 * already `RESOURCE_UNREADABLE`, reported once against the file rather than
 * once per link into it.
 *
 * @returns The issue, or null when the target is not in the refused set
 */
function unreadableFileAnchorIssue(
  anchor: string,
  resolvedPath: string,
  link: JudgedLink,
  sourceFilePath: string,
  options: Pick<JudgeLinkOptions, 'unreadableTargets' | 'projectRoot'>,
): ValidationIssue | null {
  // NFC on both sides — the same key rule as `fragmentIndex`/`checkAnchor`.
  const gap = options.unreadableTargets?.get(toNfc(resolvedPath));
  if (gap === undefined) return null;
  const target = messagePath(resolvedPath, options.projectRoot);

  return createRegistryIssue(
    'LINK_TARGET_UNREADABLE',
    `Link anchor #${anchor} in ${target} was NOT checked: the file exists and is spelled as written, but ${gap.why}. Its anchor is unverified, so treat this as a gap in the run rather than as a clean result. ${gap.remedy}`,
    linkExtras(link, sourceFilePath, options.projectRoot),
  );
}

/**
 * Exhaustiveness guard for the {@link AnchorCheck} union: a compile error at the
 * call site means a new variant was added without being handled here.
 */
function assertNever(value: never): never {
  throw new Error(`Unhandled AnchorCheck variant: ${String(value)}`);
}

/**
 * Validate an anchor link (within current file).
 */
function validateAnchorLink(
  link: JudgedLink,
  sourceFilePath: string,
  fragmentsByFile: FragmentIndex,
  options: JudgeLinkOptions,
): ValidationIssue | null {
  // Extract anchor (strip leading #)
  const anchor = link.href.startsWith('#') ? link.href.slice(1) : link.href;

  // Validate anchor exists in current file
  const check = checkAnchor(anchor, sourceFilePath, fragmentsByFile, options.checkHtmlAnchors ?? false);

  switch (check) {
    case 'skip':
    case 'valid':
      return null;
    case 'broken':
      return createRegistryIssue(
        'LINK_BROKEN_ANCHOR',
        `Anchor not found: ${link.href}`,
        linkExtras(link, sourceFilePath, options.projectRoot),
      );
    default:
      return assertNever(check);
  }
}


/**
 * Verify that the resolved filesystem path exists, spelled the way disk spells
 * it, by reading the pass-1′ spelling column rather than touching the
 * filesystem.
 *
 * ⛔ **EVERY component of the path is judged, not just the basename — and that
 * is a correctness rule, not thoroughness.** This used to classify
 * `basename(resolvedPath)` against a listing of `dirname(resolvedPath)`, which
 * handed every DIRECTORY component straight back to the host filesystem's own
 * folding: `readdir('<root>/Docs')` succeeds on macOS when the directory is
 * really `docs`, the basename then matched byte for byte, and VAT reported
 * nothing — for a link that 404s on every case-sensitive filesystem the
 * repository is cloned onto. The Unicode half was silent the same way, and that
 * one 404s on Linux. The walk lives in `DirectorySpellingIndex.judgePath`; what
 * arrives here is its verdict.
 *
 * @see pathCorrection for why the remedy is a path rather than a name.
 *
 * **Deliberately does not report whether the target is a directory.** It used
 * to, at the cost of an `fs.stat` for every link target that exists — and no
 * caller ever read the answer. {@link validateLocalFileLink} reads this result
 * at five sites ({@link deferredArtifactIssue}, {@link fileExistenceIssue},
 * {@link gitIgnoreSafetyIssue}, the anchor check and
 * {@link normalizationMismatchIssue}), and every one of them takes only
 * `exists`, `resolvedPath`, `correction` or `match`. A future
 * link-points-at-a-directory check belongs in the same pass-1′ table this now
 * reads — widen the table with a directory-kind column filled over the paths it
 * needs, never re-stat one target at judgement time.
 *
 * ⚠️ **`match` is not redundant with `exists`**, even though `exists` is
 * derivable from it. Two of the four kinds are "the file resolves"
 * (`'exact'` and `'normalized'`), and only the first of those resolves on a
 * byte-exact filesystem — see {@link normalizationMismatchIssue}. Dropping the
 * field is how the Linux-only breakage became invisible in the first place.
 *
 * @param sourceFilePath - The file holding the link, which is what says how much
 *   of the resolved path came out of the link TEXT and is therefore judged.
 * @param resolvedPath - Absolute filesystem path produced by {@link resolveLocalHref}.
 * ⚠️ **`exists: false` is not the same claim as "the file is missing".** An
 * ancestor directory that is traversable but unlistable produces `absent` with
 * nothing learned about the target, which this reports as
 * {@link FileVerification.unreadable} — read that field before treating a
 * `false` here as a finding.
 *
 * @param spellings - Pass-1′ table, filled over exactly these referrer/target pairs.
 * @returns Object with the exists flag and the refusal cause, the path, the match kind, and the correction when one is needed.
 */
function validateResolvedFile(
  sourceFilePath: string,
  resolvedPath: string,
  spellings: PathSpellingTable,
): FileVerification {
  const spelling = pathSpellingFrom(spellings, sourceFilePath, resolvedPath);

  const result: FileVerification = {
    // `exact` and `normalized` are the two verdicts under which the author's
    // own machine opens the file; `case_mismatch` and `absent` are not.
    exists: spelling.match === 'exact' || spelling.match === 'normalized',
    // Absence has two causes and only one of them is evidence: `no_such_entry`
    // is a directory that was listed and does not hold the name, while
    // `directory_unreadable` is a listing the OS refused. See `AbsenceCause`.
    // The whole cause is carried, not just the fact of it — the message that
    // reports this has to name the directory and the errno.
    unreadable:
      spelling.match === 'absent' && spelling.because.kind === 'directory_unreadable'
        ? { refusal: spelling.because, verified: spelling.verified }
        : null,
    resolvedPath,
    match: spelling.match,
  };

  // 🪤 Guarded on `absent`, not merely on emptiness. A path nothing matched
  // carries an EMPTY `actualPath`, and a correction derived from that quotes a
  // file with no name — which turns every genuinely missing target into a
  // case-mismatch report, and makes `deferredArtifactIssue` read a
  // not-yet-built artifact as an already-materialized mis-spelled one.
  const correction =
    spelling.match === 'absent'
      ? undefined
      : pathCorrection(spelling.askedPath, spelling.actualPath);
  if (correction) {
    result.correction = correction;
  }

  return result;
}

/** Result of checking an anchor against the fragment index. */
export type AnchorCheck = 'skip' | 'valid' | 'broken';

/**
 * A file's fragment targets plus how to match against them. HTML `id`/`name`
 * anchors are matched case-sensitively; markdown heading slugs are case-folded.
 * The policy lives on the entry rather than being re-derived from the file
 * extension at match time, so a new resource format only has to set this flag.
 */
export interface FragmentIndexEntry {
  /** `true` for case-sensitive matching (HTML ids), `false` for case-folded (markdown slugs). */
  caseSensitive: boolean;
  fragments: Set<string>;
}

/** File path → its fragment targets and matching policy. */
export type FragmentIndex = Map<string, FragmentIndexEntry>;

/**
 * Whether a path is an HTML resource (`.html`/`.htm`). The single place the
 * extension drives format-specific behavior: case-sensitive ids (via
 * {@link fragmentIndexEntry}) and the HTML top-fragment navigation rule.
 */
export function isHtmlPath(filePath: string): boolean {
  return /\.html?$/i.test(filePath);
}

/** Build one index entry, choosing the case-folding policy from the file type. */
export function fragmentIndexEntry(filePath: string, fragments: Set<string> = new Set()): FragmentIndexEntry {
  return { caseSensitive: isHtmlPath(filePath), fragments };
}

/**
 * Build a {@link FragmentIndex} from `[path, fragments]` pairs, deriving each
 * entry's matching policy from its path. Single construction path shared by the
 * registry and tests — which is what lets the key normalization below live in
 * exactly one place.
 *
 * **Keys are Unicode NFC (`toNfc`), not the raw path.** The index is built from
 * *enumerated* paths and queried by {@link checkAnchor} with a path *derived
 * from markdown link text*; on macOS those routinely differ in normalization
 * form for the same file, and an exact-string miss here is silent — a miss
 * answers `'skip'`, so the anchor is simply never checked. One of the three sites of the
 * enumerated-vs-derived path class, collected in docs/architecture/resource-scanning-and-caching.md §3.6.
 * Only the key is normalized: the entry's matching policy still derives from the
 * raw path, and `isHtmlPath` is extension-based and normalization-agnostic.
 */
export function fragmentIndex(entries: Iterable<readonly [string, Set<string>]> = []): FragmentIndex {
  const map: FragmentIndex = new Map();
  for (const [filePath, fragments] of entries) {
    map.set(toNfc(filePath), fragmentIndexEntry(filePath, fragments));
  }
  return map;
}

/**
 * Whether an HTML fragment is a structural, non-anchor hash: an SPA route
 * (`#/route`) or a hash-encoded param string (`#id=1&mode=x`). Neither is
 * ever a literal element id, regardless of `checkHtmlAnchors`.
 */
function isStructuralHtmlFragment(anchor: string): boolean {
  return anchor.startsWith('/') || anchor.includes('=') || anchor.includes('&');
}

/**
 * Resolve an HTML-target anchor. Isolated from {@link checkAnchor} to keep
 * cognitive complexity down.
 *
 * - Empty fragment / `top` (case-insensitive) — always `'valid'` (HTML
 *   top-navigation rule).
 * - Structural non-anchor (`#/route`, `#k=v`, `#k=v&j=w`) — always `'skip'`;
 *   these are never element ids, so there is nothing to resolve.
 * - `checkHtmlAnchors === false` (default) — `'skip'`: HTML fragments are
 *   frequently defined at runtime by JS (hash routers, hash query-params),
 *   so the static id/name set in the source HTML is not authoritative.
 * - `checkHtmlAnchors === true` — resolve against the indexed ids/names
 *   (case-sensitive).
 */
function checkHtmlAnchor(
  anchor: string,
  entry: FragmentIndexEntry,
  checkHtmlAnchors: boolean,
): AnchorCheck {
  if (anchor === '' || anchor.toLowerCase() === 'top') {
    return 'valid';
  }
  if (isStructuralHtmlFragment(anchor)) {
    return 'skip';
  }
  if (!checkHtmlAnchors) {
    return 'skip';
  }
  return entry.fragments.has(anchor) ? 'valid' : 'broken';
}

/**
 * Check whether a fragment exists in the target file's anchor set.
 *
 * - `'skip'`  — target file is not indexed; we cannot prove the anchor is
 *   broken, so callers must not emit an issue.
 * - HTML targets are delegated to {@link checkHtmlAnchor} (top-navigation
 *   rule, structural non-anchors, and the `checkHtmlAnchors` opt-in gate).
 * - Markdown targets resolve against the indexed heading slugs, case-folded.
 *
 * @param anchor - Fragment without the leading `#`.
 * @param targetFilePath - Absolute path of the file the fragment lives in.
 * @param fragmentsByFile - Fragment index carrying each file's matching policy.
 * @param checkHtmlAnchors - Strictly resolve HTML fragments against indexed
 *   element ids/names (default: false — see {@link checkHtmlAnchor}).
 */
export function checkAnchor(
  anchor: string,
  targetFilePath: string,
  fragmentsByFile: FragmentIndex,
  checkHtmlAnchors = false,
): AnchorCheck {
  // NFC on both sides — see {@link fragmentIndex} for why the key is normalized.
  const entry = fragmentsByFile.get(toNfc(targetFilePath));
  if (!entry) {
    return 'skip';
  }
  if (isHtmlPath(targetFilePath)) {
    return checkHtmlAnchor(anchor, entry, checkHtmlAnchors);
  }
  const found = entry.caseSensitive
    ? entry.fragments.has(anchor)
    : entry.fragments.has(anchor.toLowerCase());
  return found ? 'valid' : 'broken';
}
