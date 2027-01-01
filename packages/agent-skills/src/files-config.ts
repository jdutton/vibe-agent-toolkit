/**
 * Files config merge logic, link matching, and deferred path computation.
 *
 * Handles the `files` key in skill packaging config:
 * - Merging defaults + per-skill entries (additive, per-skill wins on dest collision)
 * - Matching auto-discovered links to files entries
 * - Computing deferred paths for validation
 * - Copying declared build artifacts into a skill output dir (every build path)
 */

import type { SkillFileEntry } from '@vibe-agent-toolkit/resources';
import { projectLocationOf, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { classifyFsFault, type FsFaultError, isFsFaultError, isUnresolvableLinkError, globMagicRemainder, hasParentTraversalSegment, isGlob, forEachInOrder, issueLocation, mapWithConcurrency, relativeEscapesRoot, safePath, staticGlobBase, toForwardSlash, toForwardSlashAnyPlatform, withFsFault, withFsFaultSync, appendAll } from '@vibe-agent-toolkit/utils';
import { expandFilePattern } from '@vibe-agent-toolkit/utils/expand';
import type { ShippingQuestion } from '@vibe-agent-toolkit/utils/git';
import { followedStatSync, followedKind, fileContentHash, lstat } from '@vibe-agent-toolkit/utils/io';
import picomatch from 'picomatch';

import { copyIntoBundle } from './bundle-copy.js';
import { isMachineFault, packagingInputError } from './packaging-errors.js';
import { filesRefused, type RefusedFile, refusedFilesToIssues } from './refused-files.js';
import { materializeIssue } from './validators/rule-engine/index.js';
import { isNeverPackagedBasename } from './validators/validation-rules.js';

export type { SkillFileEntry } from '@vibe-agent-toolkit/resources';

/**
 * Partition a glob's matches into the files that may be packaged and the
 * never-packaged ones it happened to catch.
 *
 * Only globs come through here. Naming `source: extras/README.md` explicitly is an
 * unambiguous instruction to ship that file, and it is honored; a glob is a net,
 * not a declaration, so it does not get to launder the exemption that an explicit
 * declaration earns. Without this split, link-following (which already refuses
 * these files) and `files:` expansion disagree about what belongs in a bundle —
 * and the glob's copy wins silently.
 */
function partitionNeverPackaged(matches: readonly string[]): { kept: string[]; dropped: string[] } {
  const kept: string[] = [];
  const dropped: string[] = [];
  for (const rel of matches) {
    const basename = rel.slice(rel.lastIndexOf('/') + 1);
    // THE shared matcher, not a local `Set.has` — a raw set is case-sensitive, and
    // `Claude.md` satisfies Claude Code's project-local lookup exactly as
    // `CLAUDE.md` does on APFS/NTFS, so a case-sensitive check leaves the harm
    // reachable by renaming one letter.
    (isNeverPackagedBasename(basename) ? dropped : kept).push(rel);
  }
  return { kept, dropped };
}

/**
 * Partition a glob's matches into the ones the OS can copy and the ones it cannot.
 *
 * `expandFilePattern` leaving directories out is NOT this check: it answers a link as
 * itself, never as what it leads to — so a symlink pointing at a DIRECTORY arrives here
 * as an ordinary match. `copyFile` on that link then throws a raw `ENOTSUP` which, on
 * macOS, renders as "operation not supported on socket" and misdescribes the
 * object outright.
 *
 * Two simpler predicates were rejected:
 *
 * - Refusing on `isSymbolicLink()` alone would drop the legitimate
 *   symlink-to-FILE case — copying a symlinked file by content is reasonable and
 *   widely relied on — and would still let FIFOs, sockets and device nodes through
 *   to the same raw errno.
 * - Testing only `stat().isFile()` would follow the link and answer correctly, but
 *   throws on a DANGLING link, putting the same unattributed errno back on the
 *   build's critical path.
 *
 * So the predicate is "does this resolve to a regular file, without throwing" —
 * see {@link isCopyableFile}, which is the one place following a link is correct,
 * because the target's bytes are what `copyFile` would move. A match the system will not
 * show, or a link it may not follow, is in neither list: `onUnreadable` is told, in match order.
 */
async function partitionRegularFiles(
  matches: readonly string[],
  absoluteBase: string,
  onUnreadable: (error: unknown) => void,
): Promise<{ regular: string[]; nonRegular: string[] }> {
  // Bounded concurrency, not a serial loop and not an unbounded `Promise.all`.
  // This adds one or two stats per match, on a build's critical path — serially that
  // is a latency floor proportional to the match count, and a monorepo glob can match
  // thousands. Unbounded would trade it for EMFILE.
  //
  // Results are written BY INDEX rather than pushed, so the partition stays in the
  // caller's sorted order regardless of completion order — `droppedRel` and
  // `nonRegularRel` are rendered into error messages an adopter reads, and a set
  // that reshuffles between runs is a diff for no reason.
  const looks = await mapWithConcurrency(matches, async (rel): Promise<{ isCopyable: boolean } | { error: unknown }> => {
    try {
      // joinUnderRoot asserts the match stays under absoluteBase, the same guard the
      // copy loop applies before reading it.
      return { isCopyable: await isCopyableFile(safePath.joinUnderRoot(absoluteBase, rel), absoluteBase) };
    } catch (error: unknown) {
      return { error };
    }
  });

  const regular: string[] = [];
  const nonRegular: string[] = [];
  for (const [i, rel] of matches.entries()) {
    const look = looks[i];
    if (look === undefined) continue;
    if ('error' in look) onUnreadable(look.error);
    else (look.isCopyable ? regular : nonRegular).push(rel);
  }
  return { regular, nonRegular };
}

/**
 * Whether `copyFile` can read this path as a stream of bytes.
 *
 * A regular file is copyable directly. A SYMLINK is copyable exactly when its
 * target resolves to a regular file — that is the `stat` call, and it is the one
 * place following the link is correct, because it is the target's bytes `copyFile`
 * would move. A dangling link, or one resolving to a directory, is not copyable.
 *
 * The link is followed only once its chain is read beneath `within` (the glob's
 * base, in the operator's project).
 *
 * @throws What any other look failed with: a directory that lists its names and lets none be looked
 *   at, a chain VAT will not hand the kernel (a link to a network or device path), a machine that ran
 *   out. None of them says what the match is, so none may pass for "not a file".
 */
async function isCopyableFile(absPath: string, within: string): Promise<boolean> {
  try {
    const linkStat = await lstat(absPath);
    if (linkStat.isFile()) return true;
    if (!linkStat.isSymbolicLink()) return false;
    return (await followedKind(absPath, within)) === 'file';
  } catch (error: unknown) {
    if (isUnresolvableLinkError(error)) return false;
    throw error;
  }
}

/**
 * Run the filesystem work for ONE `files:` entry, and make any failure name the
 * entry that caused it.
 *
 * THE attribution point for the whole module, used by the glob and non-glob copy
 * paths alike. It exists because the same defect was fixed three times in a row,
 * one call site at a time: a raw errno from `copyFile` on a glob match, then the
 * `mkdir` a line above it, then the identical pair on the explicit-entry path.
 * Each fix was correct and none of them was the class. Routing every per-entry
 * filesystem call through here is.
 *
 * The message is deliberately about the ENTRY, not the syscall: an author reading
 * a build failure needs to know which line of their config produced it, which
 * path it resolved to, and what to do — none of which an errno carries. The OS
 * text is kept verbatim inside it, because it is what distinguishes a permission
 * problem from a full disk from a vanished mount.
 */
function attributed<T>(
  entry: SkillFileEntry,
  absPath: string,
  projectRoot: string,
  work: () => T | Promise<T>,
): Promise<T> {
  return withFsFault({ side: 'source', origin: 'content', action: `read ${entrySubject(entry, absPath, projectRoot)}` }, () => Promise.resolve(work()));
}

/** How a failure names a `files:` entry: the `source:` the author wrote, and where it resolved. */
function entrySubject(entry: SkillFileEntry, absPath: string, projectRoot: string): string {
  return `files: source '${entry.source}' resolved to ${anchoredPath(absPath, projectRoot)}`;
}

/** How a file the entry names is judged. */
function namedIn(entry: SkillFileEntry, projectRoot: string): ShippingQuestion {
  return { projectRoot, namedBy: isGlob(entry.source) ? 'pattern' : 'config' };
}

/** Copy one file a `files:` entry names into the bundle, each side's refusal coded as that side's. */
function copyEntryFile(entry: SkillFileEntry, absSource: string, bundle: { root: string; dest: string }, projectRoot: string): Promise<void> {
  return copyIntoBundle(entrySubject(entry, absSource, projectRoot), { path: absSource, ...namedIn(entry, projectRoot) }, bundle.root, bundle.dest);
}

/** One file a GLOB `files:` entry matched and the never-package list refused. */
export interface DroppedGlobMatch {
  /** The glob `source:` whose net caught it. */
  source: string;
  /**
   * ABSOLUTE path of the refused file, forward-slashed.
   *
   * The reported subject: this is the one path in this record a reader can
   * actually open. `dest` names a path that, by definition, does NOT exist —
   * nothing was written there — so a finding anchored at the dest cannot be
   * traced back to anything. Kept absolute rather than pre-relativized because
   * the run's anchor is the caller's to choose (`locationRoot` may not be the
   * project root when one run spans several projects); every emitter passes it
   * through {@link issueLocation} at emit time.
   */
  absFile: string;
  /**
   * Skill-output-relative dest the file WOULD have had, spelled exactly as a
   * COPIED dest is (see {@link normalizeRelPath}) so consumers can compare the
   * two populations without re-deriving either. `checkBrokenPackagedLinks` keys
   * its never-package remediation on this exact set: a link is "broken because
   * VAT refused to package it" only when its target is one of THESE paths.
   *
   * A SET KEY, not a location: it is the coordinate system the packaged link
   * graph is expressed in, and mixing it into an issue's `location` — which is
   * always a source path to open — is what made one issue list speak two
   * coordinate systems at once.
   */
  dest: string;
}

/** What {@link applyFilesConfig} accounted for, and what it deliberately did not. */
export interface AppliedFilesConfig {
  /**
   * Every skill-output-relative dest this config accounts for, one per FILE
   * (glob entries expanded). See {@link applyFilesConfig} for why the orphan
   * check must be told this list.
   */
  dests: string[];
  /**
   * Files a GLOB matched that the never-package list dropped.
   *
   * Returned rather than written to a `warn` sink because a file vanishing from
   * a bundle is a build FINDING, not a log line: it has to reach the structured
   * report's counts (`summary`), or a CI consumer reads `warnings: 0` for a build
   * that silently shipped less than the config asked for.
   */
  dropped: DroppedGlobMatch[];
  /**
   * Matches a GLOB caught that are not copyable files, and so were skipped.
   *
   * Reported for the same reason as `dropped` — the bundle holds less than the
   * config asked for and a CI consumer must be able to see it — but kept as its
   * own population because the cause and the remedy differ (see
   * {@link GlobExpansion.nonRegular}). Without it, the copy dies on a raw
   * `ENOTSUP` naming neither the entry nor the path.
   */
  skipped: DroppedGlobMatch[];
  /** Each file copied, with the one it is a copy of: what says whether a packaged file is one VAT withholds. */
  copies: { absSource: string; absDest: string }[];
  /** Files that may not ship, and were not copied. */
  refused: RefusedFile[];
}

/**
 * Turn never-package drops into reportable findings.
 *
 * Lives here rather than in the packager because this module owns the concept:
 * the drop and the issue describing it must not be able to disagree.
 *
 * Anchored at the SOURCE file, in ONE coordinate system for both the location
 * and the message, like every other pre-build code. The glob pattern stays in
 * the message because it answers "which entry caught this?", but it is not the
 * only identifiable thing in the finding.
 *
 * @param locationRoot The ONE base this run anchors locations at. Required, not
 *   defaulted to the project root: a defaulted anchor is how a multi-project run
 *   silently emits paths relative to the wrong tree.
 */
export function droppedGlobMatchesToIssues(
  dropped: readonly DroppedGlobMatch[],
  locationRoot: string,
): ValidationIssue[] {
  return globMatchesToIssues(dropped, locationRoot, 'FILES_GLOB_DROPPED_NEVER_PACKAGED');
}

/**
 * Turn non-copyable matches into reportable findings.
 *
 * Same anchoring contract as {@link droppedGlobMatchesToIssues} — and it shares
 * that function's body rather than restating it, so the two populations cannot
 * drift into describing themselves in different coordinate systems.
 *
 * @param locationRoot The ONE base this run anchors locations at (see
 *   {@link droppedGlobMatchesToIssues}).
 */
export function skippedGlobMatchesToIssues(
  skipped: readonly DroppedGlobMatch[],
  locationRoot: string,
): ValidationIssue[] {
  return globMatchesToIssues(skipped, locationRoot, 'FILES_GLOB_SKIPPED_NON_REGULAR_FILE');
}

/**
 * The one emitter behind both per-file glob findings: anchored at the SOURCE file,
 * naming the entry whose net caught it. Parameterized by code rather than copied
 * per population — the anchoring rule above is the part that must never diverge.
 */
function globMatchesToIssues(
  matches: readonly DroppedGlobMatch[],
  locationRoot: string,
  code: 'FILES_GLOB_DROPPED_NEVER_PACKAGED' | 'FILES_GLOB_SKIPPED_NON_REGULAR_FILE',
): ValidationIssue[] {
  return matches.map((match) => {
    const file = issueLocation(match.absFile, locationRoot);
    return materializeIssue(code, {
      location: file,
      detail: `${file} matched by files: source '${match.source}'`,
    });
  });
}

/**
 * An absolute path spelled relative to the run's anchor, for a message or a
 * location a consumer reads.
 *
 * `issueLocation` returns `''` when the path IS the anchor root (a
 * project-root-wide glob such as `**\/*`); `.` is that same directory spelled
 * as a path a reader can act on.
 *
 * Load-bearing for the messages this module writes, not only for issue
 * locations: `applyFilesConfig`'s throws reach `vat skills build`'s stdout
 * verbatim as a `SKILL_PACKAGING_FAILED` finding's `message`, so an absolute path there publishes the
 * developer's home directory into whatever issue or CI log the report is pasted
 * into. The one that stays absolute is the path a refused read ends its message with: every
 * filesystem fault names what the OS refused that way, so it can be opened from any directory.
 */
function anchoredPath(absolute: string, root: string): string {
  return issueLocation(absolute, root) || '.';
}

/**
 * Returns a hint clause (with a leading space) when `source` looks like a build
 * artifact that hasn't been produced yet, otherwise returns `''`.
 *
 * Heuristic (conservative):
 * - The source path contains a `dist/`, `build/`, or `out/` path *segment* (exact
 *   segment equality, so `redistribute/data.json` does NOT match), OR
 * - The source ends in a bundle-ish extension: `.mjs`, `.cjs`, `.js`, `.bundle.*`
 */
const BUILD_SEGMENTS = new Set(['dist', 'build', 'out']);

export function buildArtifactHint(source: string): string {
  const normalized = toForwardSlashAnyPlatform(source);
  const segments = normalized.split('/');
  const hasArtifactSegment = segments.some((seg) => BUILD_SEGMENTS.has(seg));
  const hasArtifactExtension =
    /\.(mjs|cjs|js)$/.test(normalized) || /\.bundle\.[^./]+$/.test(normalized);
  if (hasArtifactSegment || hasArtifactExtension) {
    return ' This looks like a build artifact — run your project\'s build to produce it before testing.';
  }
  return '';
}

/**
 * Normalize a relative path for comparison: forward slashes, no leading `./`.
 * The path's ROOT is the caller's business; this only fixes the spelling.
 *
 * Exported because it is the spelling every `files:` dest returned by
 * {@link applyFilesConfig} is normalized to, and that spelling must equal the one
 * `checkUnreferencedFiles` computes for a packaged file
 * (`toForwardSlash(safePath.relative(outputDir, file))`) — both are
 * skill-output-relative. A silent mismatch there reads as "not declared in
 * `files:` config" about a copy VAT performed itself.
 */
export function normalizeRelPath(p: string): string {
  let normalized = toForwardSlashAnyPlatform(p);
  if (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  return normalized;
}

/**
 * The skill-output-relative dest a GLOB `files:` entry gives one absolute source
 * path, or `undefined` when the entry's expansion would not include it.
 *
 * Answers, without running the glob, the question the packager must settle BEFORE
 * anything is copied: "does the config already declare where this file goes?" A
 * glob's expansion is late-bound to copy time ({@link copyGlobEntry}), so the path
 * map used to have no entry for its matches — and a match that link traversal ALSO
 * found was therefore dropped at its type-derived location while the glob copied
 * it to the declared dest. Identical bytes shipped twice, the rewritten link
 * pointed at traversal's copy, and the declared `dest:` was dead. One file, one
 * dest: the declaration wins, and this is how the path map learns it.
 *
 * The three gates below are exactly {@link copyGlobEntry}'s own, restated as a
 * predicate so the dest computed here is the dest the copy actually writes:
 * under the static base, matching the magic remainder (`dot: true`, as the copy
 * expands), and not refused by {@link partitionNeverPackaged}. A never-packaged
 * match has NO dest — re-pointing the path map at one would rewrite a link to a
 * file that never arrives.
 */
export function globEntryDest(
  entry: SkillFileEntry,
  projectRoot: string,
  absSource: string,
): string | undefined {
  if (!isGlob(entry.source)) return undefined;

  const absoluteBase = toForwardSlash(
    safePath.resolve(safePath.join(projectRoot, staticGlobBase(entry.source))),
  );
  const abs = toForwardSlash(safePath.resolve(absSource));
  const rel = safePath.relative(absoluteBase, abs);
  if (rel === '' || relativeEscapesRoot(rel)) return undefined;
  if (!picomatch.isMatch(rel, globMagicRemainder(entry.source), { dot: true })) return undefined;
  if (isNeverPackagedBasename(rel.slice(rel.lastIndexOf('/') + 1))) return undefined;

  return normalizeRelPath(safePath.join(entry.dest, rel));
}

/**
 * Merge defaults and per-skill files entries.
 *
 * Per-skill entries are additive to defaults. When a per-skill entry has the
 * same dest as a default, the per-skill entry wins (override by dest).
 *
 * @throws Error if duplicate dest values exist within the same level (defaults or per-skill)
 */
export function mergeFilesConfig(
  defaults: SkillFileEntry[] | undefined,
  perSkill: SkillFileEntry[] | undefined,
): SkillFileEntry[] {
  // Check for duplicates within per-skill
  if (perSkill) {
    const destSet = new Set<string>();
    for (const entry of perSkill) {
      const normalized = normalizeRelPath(entry.dest);
      if (destSet.has(normalized)) {
        throw packagingInputError(
          `Duplicate dest in per-skill files config: '${entry.dest}'. ` +
          `Each dest must be unique within a skill's files configuration.`
        );
      }
      destSet.add(normalized);
    }
  }

  if (!defaults?.length && !perSkill?.length) {
    return [];
  }
  if (!defaults?.length) {
    return perSkill ?? [];
  }
  if (!perSkill?.length) {
    return [...defaults];
  }

  // Build a map of dest → entry from per-skill (these win)
  const perSkillByDest = new Map<string, SkillFileEntry>();
  for (const entry of perSkill) {
    perSkillByDest.set(normalizeRelPath(entry.dest), entry);
  }

  // Start with defaults that aren't overridden
  const merged: SkillFileEntry[] = [];
  for (const defaultEntry of defaults) {
    const normalizedDest = normalizeRelPath(defaultEntry.dest);
    if (!perSkillByDest.has(normalizedDest)) {
      merged.push(defaultEntry);
    }
  }

  // Add all per-skill entries
  appendAll(merged, perSkill);

  return merged;
}

/**
 * The skill-output-relative dests named by EXPLICIT (non-glob) `files:` entries.
 *
 * THE definition of "the config declared this output path", shared by every lane
 * that has to decide whether a file in a bundle is there on purpose. Naming a
 * `source`/`dest` pair is an unambiguous instruction to ship that file; a GLOB
 * never named the file it caught, so its expansion is deliberately absent from
 * this list — a net is not a declaration. (`walk-link-graph.ts`'s
 * `refusesAgentInstructionFile` draws the same line on the link side, and
 * {@link partitionNeverPackaged} on the copy side; all three must agree or the
 * mechanisms disagree about one bundle.)
 *
 * Spelled via {@link normalizeRelPath}, which is the spelling a packaged file's
 * output-relative path is computed with — so membership can be tested by exact
 * equality, never by a prefix test.
 */
export function explicitFilesConfigDests(files: readonly SkillFileEntry[]): string[] {
  return files.filter((entry) => !isGlob(entry.source)).map((entry) => normalizeRelPath(entry.dest));
}

/** Options for {@link applyFilesConfig}. */
export interface ApplyFilesConfigOptions {
  /** Merged `files:` entries to copy. */
  filesConfig: SkillFileEntry[];
  /** Absolute project root; each `source` resolves relative to it. */
  projectRoot: string;
  /** Absolute skill output dir; each `dest` resolves relative to it. */
  skillOutputDir: string;
  /**
   * Absolute source paths already materialized by link traversal.
   *
   * Used only by NON-GLOB entries, where the packager's path map guarantees the
   * bundled copy already sits at `entry.dest`, so re-copying is pure duplication.
   * Glob entries carry no such guarantee and copy unconditionally — see
   * {@link copyGlobEntry}. Defaults to none (copy all).
   */
  bundledFiles?: string[];
}

/**
 * Verify that each (absSource, absDest) pair has byte-identical content.
 *
 * Throws with a message naming the offending dest path on any mismatch or
 * missing dest. Intended to be called after a copy operation to assert the
 * copy was faithful. Exported so it can be tested directly without running a
 * full applyFilesConfig round-trip.
 *
 * The check reads BOTH trees, so each read is guarded as the side it touches: a
 * source the OS will not read is the skill's refusal, a dest it will not stat or
 * read is the output's. One guard over the whole pair coded a dest-side errno as
 * the skill's, with a remedy pointing at the source.
 *
 * @param subject - The `files:` entry, phrased for the refusal's message
 */
export function verifyFilesIntegrity(
  subject: string,
  pairs: { absSource: string; absDest: string }[],
): void {
  for (const { absSource, absDest } of pairs) {
    const srcHash = withFsFaultSync({ side: 'source', origin: 'content', action: `read ${subject} for verification` }, () => fileContentHash(absSource));
    const dstHash = withFsFaultSync({ side: 'destination', shapeFromSource: true, action: `verify ${subject} in the bundle` }, () => destContentHash(absDest));
    if (srcHash !== dstHash) {
      throw new Error(
        `files: integrity check failed — content mismatch at dest: ${toForwardSlash(absDest)}`,
      );
    }
  }
}

/**
 * The dest's content hash. A followed `stat` in a guard rather than `existsSync`,
 * because `existsSync` answers FALSE for a file that is present but unreadable —
 * so a permissions problem on the dest was reported as "dest file missing",
 * sending the author to look for a file that is sitting right there. Only
 * resolving to nothing is missing; anything else is the filesystem refusing the
 * path, and is rethrown for the caller's guard to code.
 */
function destContentHash(absDest: string): string {
  // The dest is the file this build just wrote — VAT's own path, so it is its own tree.
  if (followedStatSync(absDest, absDest) === undefined) {
    throw new Error(
      `files: integrity check failed — dest file missing: ${toForwardSlash(absDest)}`,
    );
  }
  return fileContentHash(absDest);
}

/**
 * Verify that the on-disk contents of a glob entry's dest subtree EXACTLY match
 * the set of rel paths the copy step intended to write — no missing, no extra.
 *
 * Why a SET comparison and not just `verifyFilesIntegrity`'s byte check:
 * `verifyFilesIntegrity` hashes the (absSource, absDest) pairs that the SAME copy
 * code computed. If the rebase/glob-mapping logic maps a match to the WRONG dest,
 * that wrong dest rides along in the pair, so `hash(absSource) === hash(absDest)`
 * still passes and the bug slips through. Enumerating the dest subtree and
 * diffing against the expected rel set is what catches a misrouted rebase, a
 * stale leftover, or a dropped file.
 *
 * SAFETY ASSUMPTION (why this can't false-positive): a glob entry does NOT own
 * its dest directory outright — another `files:` entry may legitimately declare a
 * dest inside the same subtree, and that is exactly how the documented escape
 * hatch works (an explicit `source: extras/README.md` re-ships a file the glob
 * refused). So `expectedRel` is the union of what THIS entry copied and every
 * other entry's declared dest under the same subtree, and the caller runs this
 * only after ALL entries have copied — see {@link applyFilesConfig}. What is left
 * over is a file no entry accounts for: a genuine bug, not a co-tenant. (The build
 * wipes the skill output dir before copying — skill-packager.ts removes
 * `resolvedOutput` recursively — so there are no stale files either.)
 *
 * @param destDir      Absolute path to the glob entry's dest subtree.
 * @param expectedRel  Forward-slash rel paths (relative to `destDir`) that the
 *                     whole `files:` config accounts for inside this subtree.
 * @param source       The entry's `source` (for error messages only).
 * @throws if the actual subtree omits an expected file or contains an extra one.
 */
export async function verifyDestSet(
  destDir: string,
  expectedRel: string[],
  source: string,
): Promise<void> {
  // Dot files too, as the copy's own expansion has them: otherwise a dropped dot file
  // is invisible to integrity.
  const actual = (await expandFilePattern('**/*', { directory: destDir, dotFiles: true, throughLink: false, unreadable: 'refuse' })).sort((a, b) => a.localeCompare(b));
  const expected = [...expectedRel].sort((a, b) => a.localeCompare(b));

  const expectedSet = new Set(expected);
  const actualSet = new Set(actual);

  for (const rel of actual) {
    if (!expectedSet.has(rel)) {
      throw new Error(
        `files: integrity check for '${source}' found unexpected file '${rel}' under dest '${toForwardSlash(destDir)}'`,
      );
    }
  }
  for (const rel of expected) {
    if (!actualSet.has(rel)) {
      throw new Error(
        `files: integrity check for '${source}' missing expected file '${rel}' under dest '${toForwardSlash(destDir)}'`,
      );
    }
  }
}

/**
 * Copy a single (non-glob) files entry into the skill output dir.
 *
 * Returns `[destPath]` (the single entry.dest string) on success.
 * Throws on missing source or if source is a directory.
 */
async function copyNonGlobEntry(
  entry: SkillFileEntry,
  absoluteSource: string,
  projectRoot: string,
  skillOutputDir: string,
): Promise<{ relDest: string; absSource: string; absDest: string } | RefusedFile> {
  // A followed `stat` in a guard, not `existsSync`: `existsSync` swallows EACCES and
  // answers FALSE, so a source the process merely cannot REACH — one under a
  // directory it lacks permission to traverse — was reported as "does not exist".
  // For a `dist/` source that also appended `buildArtifactHint`, telling the
  // author to run a build that would not have helped: a confidently wrong
  // diagnosis plus a confidently wrong remedy. Only resolving to nothing is absence; anything
  // else is the filesystem refusing the path, and `attributed` names the entry.
  //
  // The source's `stat` is guarded as well as its copy. Guarding the copy alone
  // left a source under a directory the process cannot traverse escaping as a bare
  // errno — and an EXPLICIT entry is the spelling that unambiguously says "ship
  // this file", so the build owes its author an error that names it back. (The two
  // deliberate errors below carry no errno, so `attributed` passes them through.)
  //
  // The source is crawled beneath the project root: its link chain is read by its
  // text before the kernel follows it, and a chain VAT will not hand the kernel is
  // a refusal `attributed` names, never "does not exist".
  await attributed(entry, absoluteSource, projectRoot, () => {
    const sourceStat = followedStatSync(absoluteSource, projectRoot);
    if (sourceStat === undefined) {
      throw packagingInputError(
        `files: source '${entry.source}' does not exist (resolved to ${anchoredPath(absoluteSource, projectRoot)}).${buildArtifactHint(entry.source)}`,
      );
    }
    if (sourceStat.isDirectory()) {
      throw packagingInputError(
        `files: source '${entry.source}' is a directory; use a glob like '${entry.source}/**/*' to copy its contents.`,
      );
    }
  });
  const [refused] = filesRefused(entry.source, [absoluteSource], namedIn(entry, projectRoot));
  if (refused !== undefined) return refused;
  // joinUnderRoot rejects a dest that escapes the skill output dir (absolute /
  // drive-letter / '..'), defense-in-depth beyond the schema refine.
  const absoluteDest = safePath.joinUnderRoot(skillOutputDir, entry.dest);
  await copyEntryFile(entry, absoluteSource, { root: skillOutputDir, dest: absoluteDest }, projectRoot);
  return { relDest: normalizeRelPath(entry.dest), absSource: absoluteSource, absDest: absoluteDest };
}

/** What expanding one GLOB `files:` entry against the project tree yielded. */
interface GlobExpansion {
  /** Absolute path of the glob's static base (used in the copy's error messages). */
  absoluteBase: string;
  /** Every match, base-relative, BEFORE the never-package filter. */
  allMatches: string[];
  /** Matches that may be packaged, base-relative (the copy's work list). */
  kept: string[];
  /**
   * Matches the never-package list refused, BASE-relative — the coordinate the
   * author wrote the glob in. Used only by the copy's error message, which is
   * about the pattern, not about an output that was never written.
   */
  droppedRel: string[];
  /**
   * The same refusals spelled as their would-be DESTS. Every reporting consumer
   * wants this one: they ask "is the file this link points AT one VAT refused to
   * package?", and that is only answerable in output-relative coordinates.
   */
  dropped: DroppedGlobMatch[];
  /**
   * Matches that are not copyable files, BASE-relative — the coordinate the author
   * wrote the glob in. Used only by the copy's error message, mirroring
   * {@link GlobExpansion.droppedRel}.
   */
  nonRegularRel: string[];
  /**
   * The same non-files as reportable records. Distinct from `dropped` because the
   * causes are distinct and so are the remedies: a drop is POLICY refusing a file
   * that could have shipped ("name it explicitly if you meant it"), while this is
   * an object that cannot be packaged at all ("point the glob at files, or resolve
   * the link yourself"). Collapsing them into one bucket would hand an author the
   * wrong instruction half the time.
   */
  nonRegular: DroppedGlobMatch[];
  /** Matches that are links to a file that may not ship; in no other list. */
  refused: RefusedFile[];
}

/**
 * THE expansion of one GLOB `files:` entry — the single answer to "which files does
 * this pattern name, and which of them never ship?".
 *
 * Extracted so the copy ({@link copyGlobEntry}) and the pre-build gates
 * ({@link collectDroppedGlobMatches}) cannot expand the same glob two ways. A
 * second expansion that disagrees with the copy's is exactly how a lane comes to
 * report a bundle that was never produced.
 *
 * Deliberately reports NO verdict: zero matches is a fact here, and only the caller
 * knows whether it is a failure (the copy, after a build) or the expected state (a
 * validate run before one).
 *
 * @throws if the glob's magic remainder contains a `..` segment — the expansion honors it
 *   and climbs above `absoluteBase`, so the pattern cannot be expanded safely at
 *   any phase. (The static base may legitimately contain a leading `..`: that is
 *   the deliberate sibling-base monorepo feature.)
 * @param onRefused - Told of each path the pattern needs that is there and cannot be read, as a fault
 *   on the source's side: the files behind it are in no list of the answer, so a build throws it and
 *   a report files it
 * @throws FsFaultError when the machine ran out, whatever `onRefused` does
 */
async function expandGlobEntry(
  entry: SkillFileEntry,
  projectRoot: string,
  onRefused: (fault: FsFaultError) => void,
): Promise<GlobExpansion> {
  const remainder = globMagicRemainder(entry.source);
  if (hasParentTraversalSegment(remainder)) {
    throw packagingInputError(
      `files: source '${entry.source}' (glob) has a '..' segment in its glob portion ('${remainder}'); ` +
      `parent-directory traversal is not allowed after the static base.`,
    );
  }
  const absoluteBase = safePath.resolve(safePath.join(projectRoot, staticGlobBase(entry.source)));

  // Dot files too: a pattern that named one must ship it, and verifyDestSet looks for it.
  const unreadable = (error: unknown): void => {
    const fault = classifyFsFault(error, {
      side: 'source',
      origin: 'content',
      action: `find every file that files: source '${entry.source}' names under ${anchoredPath(absoluteBase, projectRoot)}, so the skill would ship without some of them`,
      path: absoluteBase,
    });
    if (!isFsFaultError(fault) || isMachineFault(fault)) throw fault;
    onRefused(fault);
  };
  const allMatches = (await expandFilePattern(remainder, { directory: absoluteBase, dotFiles: true, throughLink: false, unreadable: { degrade: unreadable } }))
    .sort((a, b) => a.localeCompare(b));

  // BEFORE the never-package split, because the two ask different questions and
  // only one of them can be answered about a non-file: `partitionNeverPackaged`
  // decides what POLICY refuses to ship, this decides what the OS can copy at all.
  const { regular, nonRegular } = await partitionRegularFiles(allMatches, absoluteBase, unreadable);
  const { kept: packageable, dropped } = partitionNeverPackaged(regular);
  const absFileOf = (rel: string): string => toForwardSlash(safePath.joinUnderRoot(absoluteBase, rel));
  const refused = filesRefused(entry.source, packageable.map(absFileOf), namedIn(entry, projectRoot));
  const refusedFiles = new Set(refused.map(({ absFile }) => absFile));
  const kept = packageable.filter((rel) => !refusedFiles.has(absFileOf(rel)));

  const asMatchRecord = (rel: string): DroppedGlobMatch => ({
    source: entry.source,
    // The refused file itself. Computed HERE, where the base a match is
    // relative to is known for certain, rather than re-derived by each
    // consumer from `dest` — a dest cannot be inverted back to a source once
    // the entry has rebased it.
    absFile: absFileOf(rel),
    dest: normalizeRelPath(safePath.join(entry.dest, rel)),
  });

  return {
    absoluteBase,
    allMatches,
    kept,
    droppedRel: dropped,
    dropped: dropped.map(asMatchRecord),
    nonRegularRel: nonRegular,
    nonRegular: nonRegular.map(asMatchRecord),
    refused,
  };
}

/**
 * Expand a glob entry, copy all matched files, and return copied rel-dest paths
 * plus source/dest pairs for optional integrity verification.
 *
 * There is deliberately NO bundled-file skip here, unlike {@link applyNonGlobFileEntry}.
 * Both spellings obey one invariant — *after this function runs, every file the
 * entry matches exists at its declared dest and is reported* — but only the
 * non-glob path can satisfy it by skipping: `applyNonGlobEntriesToPathMap`
 * (skill-packager.ts) re-points the path map so link traversal's copy lands AT
 * `entry.dest`, making the skip a pure de-duplication. Glob entries are
 * deliberately absent from that path map (late binding owns their expansion), so
 * traversal drops a link-bundled match at its own resource-named location instead.
 * Skipping the copy here would leave the declared dest subtree short a declared
 * file — silently, and with `integrity: true` silently defeated too, because the
 * skipped file lands in neither `rels` nor the on-disk subtree `verifyDestSet`
 * diffs against. Copying it unconditionally keeps `copied`, `pairs`, and `rels`
 * complete and makes integrity mean what it says.
 */
async function copyGlobEntry(
  entry: SkillFileEntry,
  projectRoot: string,
  skillOutputDir: string,
): Promise<{
  copied: string[];
  pairs: { absSource: string; absDest: string }[];
  rels: string[];
  dropped: DroppedGlobMatch[];
  skipped: DroppedGlobMatch[];
  refused: RefusedFile[];
}> {
  const {
    absoluteBase, allMatches, kept: matches, droppedRel, dropped, nonRegularRel, nonRegular, refused,
  } = await expandGlobEntry(entry, projectRoot, (fault) => {
    throw fault;
  });

  // Project-relative in both throws below: these messages are published verbatim
  // as a `SKILL_PACKAGING_FAILED` finding's `message` (see {@link anchoredPath}).
  const reportedBase = anchoredPath(absoluteBase, projectRoot);

  if (allMatches.length === 0) {
    throw packagingInputError(
      `files: source '${entry.source}' (glob) matched no files under ${reportedBase} — has your build run?`,
    );
  }

  // Its finding says what is wrong with the entry, so neither throw below does.
  if (matches.length === 0 && refused.length > 0) return { copied: [], pairs: [], rels: [], dropped, skipped: nonRegular, refused };

  // Ordered BEFORE the never-package throw because it is the more specific
  // diagnosis: if the entry nets nothing shippable and nothing it netted was even
  // a file, "all of them are never packaged" names the wrong cause and its
  // remediation ("declare an explicit source: entry") would not work if followed.
  if (matches.length === 0 && droppedRel.length === 0) {
    throw packagingInputError(
      `files: source '${entry.source}' (glob) matched ${allMatches.length} path(s) under ${reportedBase}, ` +
      `but none of them is a regular file (a symlink to a directory, a FIFO, a socket or a device node ` +
      `cannot be packaged): ${nonRegularRel.join(', ')}. ` +
      `Point the glob at files, or replace the link with the directory it targets.`,
    );
  }

  // Distinct from the zero-match case above: the build DID run and the glob DID
  // match — every match is simply a file that never ships. Saying "has your build
  // run?" here would send the author hunting a build failure that isn't there.
  if (matches.length === 0) {
    // The MIXED case reaches here — some matches refused by policy, some not files
    // at all — so the non-regular ones are named too. Listing only `droppedRel`
    // would say "all of them are never packaged" while silently omitting paths that
    // failed for an entirely different reason, and this throw is the last word on
    // the entry: it aborts the build, so the `skipped` findings never get emitted.
    const alsoNonRegular = nonRegularRel.length === 0
      ? ''
      : ` A further ${nonRegularRel.length.toString()} match(es) are not regular files and could not ` +
        `be packaged either: ${nonRegularRel.join(', ')}.`;
    throw packagingInputError(
      `files: source '${entry.source}' (glob) matched ${allMatches.length} file(s) under ${reportedBase}, ` +
      `but all of them are never packaged into a skill bundle: ${droppedRel.join(', ')}. ` +
      // NOT "widen the glob": the filter is on basename and applies at any width, so a
      // wider glob clears this error while still shipping none of these files — advice
      // that looks like it worked and silently does not.
      `Declare an explicit source: entry for a file you intend to ship, ` +
      `or point the glob at a directory that holds files which can be packaged.` +
      alsoNonRegular,
    );
  }

  const copied: string[] = [];
  const pairs: { absSource: string; absDest: string }[] = [];
  // rels are dest-subtree-relative (relative to skillOutputDir/<entry.dest>),
  // which equals the matched `rel` for files actually copied — the expected set
  // verifyDestSet diffs the on-disk subtree against.
  const rels: string[] = [];

  // In order: bundle writes, where the first failure names the first match.
  await forEachInOrder(matches, async (rel) => {
    // joinUnderRoot asserts each matched file stays under absoluteBase (read) and
    // that the rebased dest stays under the skill output dir (write) — H1/H2
    // defense-in-depth against a traversal that slipped past earlier guards.
    const absSource = safePath.joinUnderRoot(absoluteBase, rel);
    const relDest = normalizeRelPath(safePath.join(entry.dest, rel));
    const absDest = safePath.joinUnderRoot(skillOutputDir, entry.dest, rel);

    // `isCopyableFile` classified the TYPE of this match; it deliberately did not
    // assert readability, because a permission can change between the check and
    // the copy and a guard that pretended otherwise would just move the race. So
    // the work itself is where an IO failure is caught — BOTH calls, since the
    // `mkdir` fails on an unwritable output dir, a full disk, or a dest whose
    // parent is an existing file.
    //
    // Still a hard failure, unlike a non-regular match: an unreadable file is one
    // the author DECLARED and expects in the bundle, so shipping silently without
    // it would change the artifact behind their back. A non-regular match can
    // never be packaged at all, which is why that one degrades instead.
    await copyEntryFile(entry, absSource, { root: skillOutputDir, dest: absDest }, projectRoot);

    copied.push(relDest);
    pairs.push({ absSource, absDest });
    rels.push(toForwardSlash(rel));
  });

  return { copied, pairs, rels, dropped, skipped: nonRegular, refused };
}

/** One GLOB `files:` entry that currently expands to nothing at all. */
export interface UnmatchedGlobEntry {
  /** The glob `source:` that matched no files. */
  source: string;
  /**
   * ABSOLUTE path of the directory it expanded under (the glob's static base),
   * forward-slashed. Absolute for the same reason as
   * {@link DroppedGlobMatch.absFile}: the run's anchor is the emitter's choice.
   * The directory need not exist — "it isn't there yet" is the common case.
   */
  absBase: string;
}

/** One GLOB `files:` entry whose every match the never-package list refused. */
export interface AllRefusedGlobEntry {
  /** The glob `source:` that netted only never-packaged files. */
  source: string;
  /** ABSOLUTE path of the directory it expanded under, forward-slashed. */
  absBase: string;
  /**
   * ABSOLUTE paths of every match, all of them refused. Carried in full because
   * this finding SUPERSEDES the per-file drops for its entry (see
   * {@link collectPreBuildGlobFindings}), so it is the only place those file
   * names are still reported.
   */
  absRefused: string[];
}

/** A path a GLOB `files:` entry had to read and was refused: a directory to search, or a link to follow. */
export interface UnreadableGlobPath {
  /** The glob `source:` that needed it; the first one, when several do. */
  source: string;
  /** ABSOLUTE, forward-slashed. */
  absPath: string;
  /** What the OS answered. */
  errno: string;
}

/**
 * What the project's GLOB `files:` entries look like BEFORE anything is built.
 *
 * The three buckets are MUTUALLY EXCLUSIVE per entry, and they are three of the
 * FOUR verdicts `copyGlobEntry` reaches at copy time — one entry cannot be both
 * "matched nothing" and "matched only refused files", and an entry counted in
 * `allRefused` contributes no `dropped` rows. Overlapping buckets would let one
 * config produce two findings naming two different causes.
 *
 * The fourth verdict has NO bucket: a `..` segment in the glob's magic remainder
 * makes the pattern unexpandable, `expandGlobEntry` throws, and
 * {@link collectPreBuildGlobFindings} skips the entry rather than mislabelling it.
 * So a config certain to fail the build produces no pre-build finding at all —
 * see the skip in that function for why nothing here can honestly carry it.
 */
export interface PreBuildGlobFindings {
  /**
   * Never-packaged files a glob would catch while still shipping something else.
   * See {@link DroppedGlobMatch}.
   */
  dropped: DroppedGlobMatch[];
  /** Globs that matched, but whose every match was refused — they ship nothing. */
  allRefused: AllRefusedGlobEntry[];
  /** Globs that currently match nothing — the other input the build dies on. */
  unmatched: UnmatchedGlobEntry[];
  /**
   * Matches that are not copyable files (symlink-to-directory, FIFO, socket,
   * device node, dangling link) and so cannot be packaged at all.
   *
   * A FIFTH population, orthogonal to the other four: those partition an entry by
   * what the never-package POLICY decided about its matches, this one by what the
   * matched object physically IS. An entry can appear here AND ship normally, so
   * this is not a failure verdict — see {@link DroppedGlobMatch}, whose shape it
   * reuses because the reported facts (which entry, which file, which would-be
   * dest) are the same three.
   */
  skipped: DroppedGlobMatch[];
  /**
   * Paths an entry had to read and could not; always empty under `'refuse'`. What such an entry ships
   * is not known, so it is never in `allRefused` or `unmatched`; what it drops and skips among the
   * files that can be read is in `dropped` and `skipped`.
   */
  unreadable: UnreadableGlobPath[];
  /** Files that may not ship, an entry that names one file included. */
  refused: RefusedFile[];
}

/**
 * What the project's GLOB `files:` entries would do, without copying anything.
 *
 * The pre-build half of {@link applyFilesConfig}: `vat skills validate` and
 * `vat audit` can answer "what will this config fail to ship?" before a build
 * exists, and they answer it by running THE expansion the copy runs
 * ({@link expandGlobEntry}) — a second, independently written expansion would be
 * free to disagree with the copy about what ships, which is the whole defect class
 * this module exists to close.
 *
 * Zero matches never throw here, unlike in {@link copyGlobEntry}: a pre-build gate runs
 * before the artifact exists, so a glob over an unbuilt `dist/` matching nothing is
 * the expected state, not a failure. `copyGlobEntry` still raises there, where the
 * build HAS run and zero matches is real.
 *
 * That reasoning settles the SEVERITY of a failing expansion, not whether to
 * mention it — and this used to return only `dropped`, so the gate reported the
 * drop that is harmless by design (a glob is a net) and said nothing about either
 * expansion outcome that is certain to fail the very next command. `unmatched`
 * and `allRefused` end that silence, graded `info` and `warning` respectively (see
 * FILES_GLOB_MATCHED_NOTHING / FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED).
 *
 * The three buckets partition the entries as two of `copyGlobEntry`'s three throws
 * plus its success path do — same predicates, same order, one expansion. Its THIRD
 * throw (`expandGlobEntry` refusing a `..` segment in the magic remainder) has no
 * bucket, and the skip below explains why — but the consequence belongs here: this
 * function's answer to "what will this config fail to ship?" is silent for that one
 * malformed shape, which is the same class of silence `unmatched`/`allRefused` were
 * added to end. Closing it needs a code of its own (a wrong-shaped PATTERN, not an
 * unbuilt or unshippable artifact), or a `source` refine on `SkillFileEntrySchema`
 * that rejects the pattern at config load and makes the skip unreachable.
 *
 * Drops re-shipped by an explicit entry are filtered out for the same reason
 * {@link applyFilesConfig} filters them: reporting "it did not ship" about a file
 * the documented escape hatch puts in the bundle tells an author their remediation
 * failed when it worked. That filter is deliberately NOT applied to `allRefused`:
 * `copyGlobEntry` throws on an entry whose own kept-set is empty no matter what
 * any other entry ships, so filtering it would predict a green build that fails.
 *
 * @param unreadablePaths What a path an entry must read and cannot does: `'refuse'` throws, as the
 *   build does; `'report'` returns it, for a run over trees it does not own
 * @throws FsFaultError for such a path under `'refuse'`, and always when the machine ran out
 */
export async function collectPreBuildGlobFindings(
  filesConfig: readonly SkillFileEntry[],
  projectRoot: string,
  unreadablePaths: 'refuse' | 'report',
): Promise<PreBuildGlobFindings> {
  const shippedDests = new Set(explicitFilesConfigDests(filesConfig));
  const dropped: DroppedGlobMatch[] = [];
  const allRefused: AllRefusedGlobEntry[] = [];
  const unmatched: UnmatchedGlobEntry[] = [];
  const skipped: DroppedGlobMatch[] = [];
  const unreadable: UnreadableGlobPath[] = [];
  const refused: RefusedFile[] = [];
  // In order: `expandGlobEntry`'s throws must fire in `copyGlobEntry`'s order.
  await forEachInOrder(filesConfig, async (entry) => {
    if (!isGlob(entry.source)) {
      // A source that cannot be resolved is `validateFilesConfig`'s to report.
      const judged = filesRefused(entry.source, [safePath.resolve(safePath.join(projectRoot, entry.source))], namedIn(entry, projectRoot));
      appendAll(refused, judged.filter(({ refusal }) => refusal.why !== 'unreadable'));
      return;
    }
    // A '..' segment in the magic remainder is a malformed pattern that
    // `expandGlobEntry` refuses to expand. It is the BUILD's error to raise (and
    // `copyGlobEntry` does); a pre-build gate asking "what would this do?" must not
    // abort the whole run over it — and it must not put the entry in either failure
    // bucket, which would name a cause (an unbuilt or unshippable artifact) that is
    // not the one.
    //
    // KNOWN GAP, stated rather than implied by a `continue`: this skip is total, so
    // the entry produces NO finding in any pre-build lane and the author first hears
    // about it from a failed build. Not "misreported", but not reported either. The
    // honest fix is a distinct code for a wrong-shaped pattern, or rejecting the
    // pattern in `SkillFileEntrySchema.source` the way `dest` already is — at which
    // point this line becomes defense-in-depth against a config that cannot load.
    if (hasParentTraversalSegment(globMagicRemainder(entry.source))) return;
    let isWhole = true;
    const expansion = await expandGlobEntry(entry, projectRoot, (fault) => {
      const { path: absPath, errno } = fault;
      if (unreadablePaths === 'refuse' || absPath === undefined) throw fault;
      isWhole = false;
      // Two entries that need one path are one fact, with one remedy.
      if (!unreadable.some((known) => known.absPath === absPath)) unreadable.push({ source: entry.source, absPath, errno });
    });
    const absBase = toForwardSlash(expansion.absoluteBase);
    // The two predicates below are `copyGlobEntry`'s two throws, in its order and
    // keyed on its fields: zero total matches first, then zero SURVIVING matches.
    // Keeping them distinct is what stops a wholly-refused glob from being
    // reported as an unbuilt one — the build says "has your build run?" only in
    // the first case, and sending an author to re-run a build that already ran is
    // exactly the misdirection the second error was written to avoid.
    if (expansion.allMatches.length === 0) {
      if (isWhole) unmatched.push({ source: entry.source, absBase });
      return;
    }
    // Reported for EVERY entry that has them, including ones that go on to be
    // `allRefused` below — unlike the per-file drops, which that verdict
    // supersedes. A non-file is not the cause `allRefused` names, so its finding
    // is not a second granularity of the same defect; suppressing it here would
    // put the author back where the raw errno left them.
    appendAll(skipped, expansion.nonRegular);
    appendAll(refused, expansion.refused);
    if (expansion.kept.length === 0 && expansion.refused.length > 0) return;
    if (expansion.kept.length === 0 && expansion.dropped.length === 0) {
      // Matched only non-files. `allRefused` would name the never-package list as
      // the cause, which is not what happened, and its remediation would not work.
      // The `skipped` findings just pushed carry this entry on their own.
      return;
    }
    if (expansion.kept.length === 0 && isWhole) {
      // Supersedes this entry's per-file drops rather than adding to them: the
      // build raises ONE error listing every refused file, and reporting the same
      // cause again at file granularity would double-count a single defect. The
      // file names are preserved on `absRefused`.
      allRefused.push({
        source: entry.source,
        absBase,
        absRefused: expansion.dropped.map((d) => d.absFile),
      });
      return;
    }
    appendAll(dropped, expansion.dropped.filter((d) => !shippedDests.has(normalizeRelPath(d.dest))));
  });
  return { dropped, allRefused, unmatched, skipped, unreadable, refused };
}

/**
 * Turn {@link collectPreBuildGlobFindings} into reportable pre-build issues.
 *
 * THE emitter for the pre-build gates, so a lane cannot pick up one half of the
 * findings and quietly drop the other — which is how the zero-match went
 * unreported for as long as it did.
 *
 * @param locationRoot The ONE base this run anchors locations at (see
 *   {@link droppedGlobMatchesToIssues}).
 */
export function preBuildGlobFindingsToIssues(
  findings: PreBuildGlobFindings,
  locationRoot: string,
): ValidationIssue[] {
  // Both entry-level findings anchor at the glob's static base: they are about an
  // ENTRY, not a file, and the base is the only path they have.
  const anchorBase = (absBase: string): string => anchoredPath(absBase, locationRoot);
  return [
    ...droppedGlobMatchesToIssues(findings.dropped, locationRoot),
    ...skippedGlobMatchesToIssues(findings.skipped, locationRoot),
    ...findings.allRefused.map((entry) => {
      const base = anchorBase(entry.absBase);
      // Every refused file, in the SAME source coordinates the drop findings use —
      // this issue is the only surviving report of those names.
      const refused = entry.absRefused.map((f) => issueLocation(f, locationRoot)).join(', ');
      return materializeIssue('FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED', {
        location: base,
        detail:
          `files: source '${entry.source}' matched ${entry.absRefused.length} file(s) under ${base}, ` +
          `all never packaged: ${refused}`,
      });
    }),
    ...findings.unmatched.map((entry) => {
      const base = anchorBase(entry.absBase);
      return materializeIssue('FILES_GLOB_MATCHED_NOTHING', {
        location: base,
        detail: `files: source '${entry.source}' expands under ${base}`,
      });
    }),
    ...findings.unreadable.map((path) => unreadableSourceIssue(path, locationRoot)),
    ...refusedFilesToIssues(findings.refused, locationRoot),
  ];
}

/**
 * The way out of a path a `files:` pattern cannot read. Not the registry's: it offers a severity of
 * `ignore`, and a build stops on this path whatever its severity.
 */
const UNREADABLE_GLOB_PATH_FIX =
  'Make the path readable (check its permissions and ownership), or narrow the pattern so that it does not need the path. '
  + 'severity.SCAN_PATH_UNREADABLE: ignore hides this in `vat audit` only: every build of the skill still stops here.';

/** The finding for one path a `files:` source needs and the system will not show. */
export function unreadableSourceIssue({ source, absPath, errno }: UnreadableGlobPath, locationRoot: string): ValidationIssue {
  const location = anchoredPath(absPath, locationRoot);
  const detail = `${location}: read refused with ${errno}; files: source '${source}' needs it, so a build of this skill stops there`;
  // A path outside the root has no `location`: its `link` says which it is.
  const link = projectLocationOf(location) === undefined ? { link: location } : {};
  return { ...materializeIssue('SCAN_PATH_UNREADABLE', { location, detail, ...link }), fix: UNREADABLE_GLOB_PATH_FIX };
}

/**
 * Copy each `files:` entry's `source` → `dest` into the skill output directory.
 *
 * This is the single copy primitive shared by every build path so that
 * build-provided artifacts (a bundled engine, generated data, a catalog) are
 * VAT-managed end-to-end: the shared-pool `vat skills build` packager and the
 * Claude plugin marketplace build both call it, instead of the latter relying on
 * an external inject script VAT can't see. `source` is resolved the same way the
 * packager does (`resolve(join(projectRoot, source))`, so an absolute-looking
 * source roots UNDER the project).
 *
 * Returns an {@link AppliedFilesConfig}: `dests` is every skill-output-relative
 * dest path this config accounts for, one per FILE (glob entries expanded),
 * normalized via {@link normalizeRelPath} so each value compares equal to the path
 * `checkUnreferencedFiles` computes for the packaged file. Callers must pass it to
 * the post-build orphan check: a dest declared in `files:` is proof of intent, and
 * a lane that doesn't know the list flags VAT's own copies as files the author
 * forgot to document. `dropped` is the never-packaged files a glob matched and
 * this function refused — callers must report it (see
 * {@link droppedGlobMatchesToIssues}) and pass its dests to
 * `checkBrokenPackagedLinks`, which is the only lane that can tell a link broken
 * by policy from a link broken by a rewriter bug.
 *
 * ONE invariant, both spellings: when this returns, every file the config matched
 * exists at its declared dest and is reported. A source already materialized by
 * link traversal changes nothing about that answer — it is declared either way,
 * and whether traversal or this copy put the bytes there is an ordering accident.
 * Only the mechanism differs: a non-glob entry's bundled copy already sits AT
 * `entry.dest` (the packager re-points the path map for it), so its copy is
 * skipped as redundant; a glob entry's does not, so it is copied regardless — see
 * {@link copyGlobEntry}.
 *
 * Glob entries (`source` containing `*`, `?`, or `[`) expand late-bound at
 * copy time: all matched files are rebased under `dest` preserving their
 * path relative to the glob's static base. Zero matches → error.
 *
 * A glob's matches are filtered through {@link NEVER_PACKAGE_IN_SKILL_BUNDLE}
 * (agent-instruction files at any surface, navigation files in a skill bundle);
 * an explicit entry is not. See {@link partitionNeverPackaged}.
 *
 * When `integrity: true` is set on an entry, `verifyFilesIntegrity` is called to
 * assert byte-identical content. For GLOB entries it ALSO runs `verifyDestSet` to
 * assert the dest subtree contains exactly the files the config accounts for (no
 * missing, no extra) — catching a misrouted rebase the byte check misses.
 * Single-file entries get only the byte check (dest is a file, not a subtree).
 *
 * Every integrity check runs AFTER all entries have copied, never inline. Inline,
 * the verdict depended on the ORDER entries appear in: an explicit
 * `source: extras/README.md` (the documented escape hatch for a file the glob's
 * never-package filter drops) listed BEFORE the glob made the glob's set check
 * throw `unexpected file 'README.md'`, while the same two entries in the opposite
 * order passed — and in the passing order the check ran before the explicit entry
 * had written anything, so it was no longer a statement about the shipped bundle.
 *
 * @throws if a declared `source` does not exist — a declared build artifact must
 * be present at copy time (callers that defer existence validate it upstream).
 */

/**
 * Integrity work for one entry, deferred until every entry has copied.
 * `rels` is present only for GLOB entries (a single-file dest is not a subtree).
 */
interface PendingIntegrity {
  entry: SkillFileEntry;
  pairs: { absSource: string; absDest: string }[];
  rels: string[] | undefined;
}

/** What applying ONE `files:` entry produced. */
interface EntryOutcome {
  /** Skill-output-relative dests this entry accounts for. */
  dests: string[];
  dropped: DroppedGlobMatch[];
  /** Matches that are not copyable files. Always empty for a non-glob entry. */
  skipped: DroppedGlobMatch[];
  copies: { absSource: string; absDest: string }[];
  refused: RefusedFile[];
  /** Deferred integrity work, or `undefined` when the entry did not opt in. */
  pending: PendingIntegrity | undefined;
}

/** Copy one GLOB `files:` entry. */
async function applyGlobFileEntry(
  fileEntry: SkillFileEntry,
  opts: ApplyFilesConfigOptions,
): Promise<EntryOutcome> {
  const { copied, pairs, rels, dropped, skipped, refused } = await copyGlobEntry(
    fileEntry,
    opts.projectRoot,
    opts.skillOutputDir,
  );
  return {
    dests: copied,
    dropped,
    skipped,
    copies: pairs,
    refused,
    pending: fileEntry.integrity === true ? { entry: fileEntry, pairs, rels } : undefined,
  };
}

/**
 * Reject a NON-GLOB `dest` that names a directory rather than a file.
 *
 * A non-glob entry is a typed single-file slot: one source, one output path. A
 * `dest` ending in a separator (or spelling the dest root itself) names a
 * directory, and nothing downstream noticed — `copyFile` wrote the source's bytes
 * to a file NAMED `guides`, and the config then accounted for `guides/` while the
 * bundle held `guides`, so the two never compared equal.
 *
 * Worth its own error rather than a silent normalization because of WHAT can ride
 * in: an explicit entry is the one thing that sanctions shipping an
 * agent-instruction file, and at a directory-shaped dest that file arrives under a
 * basename no never-package rule and no presence detector recognizes. Renaming
 * `CLAUDE.md` to `guides` on the author's behalf is not a service.
 *
 * GLOB entries are deliberately exempt: their `dest` IS a subtree root, and every
 * match is joined onto it (`safePath.join('packs/', 'a/x.json')`), which drops the
 * trailing separator on its own.
 */
function assertFileShapedDest(entry: SkillFileEntry): void {
  const normalized = normalizeRelPath(entry.dest);
  if (normalized !== '' && normalized !== '.' && !normalized.endsWith('/')) return;
  let base = normalized;
  while (base.endsWith('/')) base = base.slice(0, -1);
  const suggested = `${base}/${entry.source.slice(entry.source.lastIndexOf('/') + 1)}`;
  throw packagingInputError(
    `files: dest '${entry.dest}' names a directory, but a non-glob entry copies ONE file to ONE path. ` +
    `Name the output file itself (e.g. dest: '${normalizeRelPath(suggested)}'), ` +
    `or use a glob source to copy a whole subtree.`,
  );
}

/** Copy one NON-GLOB `files:` entry. */
async function applyNonGlobFileEntry(
  fileEntry: SkillFileEntry,
  opts: ApplyFilesConfigOptions,
  bundledFileSet: Set<string>,
): Promise<EntryOutcome> {
  // Before the bundled-skip branch below, never inside it: which branch an entry
  // takes depends on whether link traversal happened to reach the source first,
  // and a malformed dest must not be validated by an ordering accident.
  assertFileShapedDest(fileEntry);
  const absoluteSource = safePath.resolve(safePath.join(opts.projectRoot, fileEntry.source));
  const optedIn = fileEntry.integrity === true;

  if (bundledFileSet.has(toForwardSlash(absoluteSource))) {
    // Already materialized by link traversal (copied to entry.dest via the path
    // map) — don't copy it a second time. But a requested `integrity` check must
    // NOT be silently skipped just because the copy was: verify the link-bundled
    // dest is byte-identical to the source, exactly as the copy path below would.
    // (The bundled copy lands at entry.dest — see applyNonGlobEntriesToPathMap in
    // skill-packager.ts.)
    const absDest = safePath.joinUnderRoot(opts.skillOutputDir, fileEntry.dest);
    // The dest is still reported: this function answers "which output paths does
    // `files:` account for," not "which bytes did I move." Whether link traversal
    // or this copy put the file there is an ordering accident, and callers that
    // ask "is this packaged file declared?" must not get a different answer for it.
    return {
      dests: [normalizeRelPath(fileEntry.dest)],
      dropped: [],
      skipped: [],
      copies: [{ absSource: absoluteSource, absDest }],
      refused: [],
      pending: optedIn
        ? { entry: fileEntry, pairs: [{ absSource: absoluteSource, absDest }], rels: undefined }
        : undefined,
    };
  }

  const copied = await copyNonGlobEntry(fileEntry, absoluteSource, opts.projectRoot, opts.skillOutputDir);
  if ('refusal' in copied) return { dests: [], dropped: [], skipped: [], copies: [], refused: [copied], pending: undefined };
  const { relDest, absSource, absDest } = copied;
  return {
    dests: [relDest],
    dropped: [],
    skipped: [],
    copies: [{ absSource, absDest }],
    refused: [],
    pending: optedIn ? { entry: fileEntry, pairs: [{ absSource, absDest }], rels: undefined } : undefined,
  };
}

/**
 * `dest` expressed relative to the `destRoot` subtree, or `null` when it does not
 * live inside it. Both arguments are skill-output-relative and normalized.
 *
 * Equality returns `null` on purpose: a dest EQUAL to the subtree root names the
 * directory itself, not a file inside it, so it contributes nothing to a file set.
 */
function relUnderDest(destRoot: string, dest: string): string | null {
  if (destRoot === '' || destRoot === '.') return dest;
  return dest.startsWith(destRoot + '/') ? dest.slice(destRoot.length + 1) : null;
}

/**
 * Run every opted-in integrity check once the whole config has copied.
 *
 * `allDests` is the config's complete accounting, which is what makes a glob's
 * dest-set check order-independent: a sibling entry's dest inside the same subtree
 * is EXPECTED (that is the escape hatch working), while a file no entry declares
 * is still unexpected — so this stays a real assertion about the shipped bundle
 * rather than being weakened into a permissive one.
 */
async function runDeferredIntegrity(
  pending: readonly PendingIntegrity[],
  allDests: readonly string[],
  skillOutputDir: string,
  projectRoot: string,
): Promise<void> {
  // In order: the first refusal is named in config order.
  await forEachInOrder(pending, async ({ entry, pairs, rels }) => {
    // Anchored at the ENTRY, not at `pairs[0]`: any of the entry's files can be
    // the one that failed, and naming the first while the errno names another is
    // worse than naming none. The errno itself carries the offending path, and
    // each read is coded by the tree it touched (see `verifyFilesIntegrity`).
    const subject = entrySubject(entry, safePath.resolve(safePath.join(projectRoot, entry.source)), projectRoot);
    verifyFilesIntegrity(subject, pairs);
    if (rels === undefined) return;

    const destRoot = normalizeRelPath(entry.dest);
    const expected = new Set(rels);
    for (const dest of allDests) {
      const rel = relUnderDest(destRoot, dest);
      if (rel !== null && rel !== '') expected.add(rel);
    }
    const destDir = safePath.joinUnderRoot(skillOutputDir, entry.dest);
    // Lists the bundle the build just wrote: a refusal is the output's.
    await withFsFault(
      { side: 'destination', shapeFromSource: true, action: `verify ${subject} in the bundle` },
      () => verifyDestSet(destDir, [...expected], entry.source),
    );
  });
}

export async function applyFilesConfig(opts: ApplyFilesConfigOptions): Promise<AppliedFilesConfig> {
  const bundledFileSet = new Set((opts.bundledFiles ?? []).map((f) => toForwardSlash(f)));
  const dests: string[] = [];
  const dropped: DroppedGlobMatch[] = [];
  const skipped: DroppedGlobMatch[] = [];
  const copies: AppliedFilesConfig['copies'] = [];
  const refused: RefusedFile[] = [];
  const pending: PendingIntegrity[] = [];

  // In order: ordered writes — a later entry may overwrite an earlier dest, and the last one wins.
  await forEachInOrder(opts.filesConfig, async (fileEntry) => {
    const outcome = isGlob(fileEntry.source)
      ? await applyGlobFileEntry(fileEntry, opts)
      : await applyNonGlobFileEntry(fileEntry, opts, bundledFileSet);
    appendAll(dests, outcome.dests);
    appendAll(dropped, outcome.dropped);
    appendAll(skipped, outcome.skipped);
    appendAll(copies, outcome.copies);
    appendAll(refused, outcome.refused);
    if (outcome.pending) pending.push(outcome.pending);
  });

  await runDeferredIntegrity(pending, dests, opts.skillOutputDir, opts.projectRoot);

  // A drop is only worth reporting if the file genuinely did not ship. In the
  // escape-hatch config the guide prescribes — a glob over a subtree plus an
  // explicit entry naming one never-packaged file inside it — the glob drops
  // that dest and the explicit entry writes it. Reporting the drop there would
  // assert "it did not ship" about a file sitting in the bundle, telling an
  // author their documented remediation had failed. Filtering on the FINAL dest
  // set (not on entry order) keeps the finding true whichever order they wrote.
  const shippedDests = new Set(dests.map((d) => normalizeRelPath(d)));
  const reportableDropped = dropped.filter((d) => !shippedDests.has(normalizeRelPath(d.dest)));
  // Same filter, same reason: an explicit entry naming the link's dest resolves it
  // deliberately, and reporting "it did not ship" about a path now in the bundle
  // would tell the author their remediation failed when it worked.
  const reportableSkipped = skipped.filter((s) => !shippedDests.has(normalizeRelPath(s.dest)));

  return { dests, dropped: reportableDropped, skipped: reportableSkipped, copies, refused };
}
