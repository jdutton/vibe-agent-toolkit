/**
 * Canonical code registry.
 *
 * Single source of truth for every registered code VAT emits, of two kinds:
 *
 * - **finding** — a statement about the thing examined. Overridable: a
 *   `validation.severity` key can move its severity and a `validation.allow`
 *   entry can waive it per path.
 * - **refusal** — a statement that the RUN could not do its job (a usage
 *   mistake, an unreadable input, an unavailable backend, a check that could
 *   not execute). It is the only code space a report's `error.code` may be
 *   drawn from, and it may also appear as an error-severity finding when the
 *   run completed but one declared unit of it could not run. Never a config
 *   key: a run that did not do its job has no legitimate `ignore`.
 *
 * Each entry describes its kind, default severity, human description, fix
 * hint, and a stable reference anchor into docs/validation-codes.md.
 *
 * Renderers (CLI help, skill docs, runtime output) all pull from this
 * registry — no duplication.
 */

import { z } from 'zod';

import { SEVERITIES } from './severity.js';

/**
 * A resolved issue's severity: the published vocabulary plus `ignore`, the
 * config-resolution state an adopter's `validation.allow` assigns. An `ignore`
 * issue is never published — see `toFindings` in `report.ts`. Also the value
 * space of a `validation.severity` override, which is why the config schema
 * reads it from here.
 */
export const IssueSeveritySchema = z.enum([...SEVERITIES, 'ignore']);

export type IssueSeverity = z.infer<typeof IssueSeveritySchema>;

/** `finding`: about the thing examined, overridable. `refusal`: the run could not do its job, never overridable. */
export type CodeKind = 'finding' | 'refusal';

export interface CodeRegistryEntry {
  kind: CodeKind;
  defaultSeverity: IssueSeverity;
  description: string;
  fix: string;
  /** Stable anchor into docs/validation-codes.md (e.g. '#link_outside_project'). */
  reference: string;
}

/**
 * One registry entry. Generic in `kind` so each entry keeps its LITERAL kind in
 * the registry's type — that is what lets {@link RefusalCode} and
 * {@link FindingCode} be derived from the registry rather than hand-listed.
 */
const entry = <K extends CodeKind>(
  kind: K,
  defaultSeverity: IssueSeverity,
  description: string,
  fix: string,
  anchor: string,
): CodeRegistryEntry & { kind: K } => ({ kind, defaultSeverity, description, fix, reference: `#${anchor}` });

/** When a reason applies, and what fixes it. */
interface UnvalidatedRemedy {
  readonly when: string;
  readonly fix: string;
}

/** The one fix for a claimed file that is never checked, whichever of its reasons applies. */
const NEVER_CHECKED = 'it is never checked, so leave it out of the collection with its include or exclude';

/**
 * Why a claimed data file is `DATA_SCHEMA_UNVALIDATED`, by the reason's kind, and what fixes each:
 * the one source of that code's fix line and of the reason kinds the resources package reports
 * (its reason union is held equal to these keys).
 */
const DATA_SCHEMA_UNVALIDATED_REMEDIES = {
  defective: { when: 'a defective file', fix: 'fix the file' },
  'duplicate-key': { when: 'a repeated YAML key', fix: 'remove the repeat' },
  'indistinct-keys': {
    when: 'two keys VAT cannot tell apart (keys YAML holds apart that share their text, such as "1" and 1)',
    fix: 'rename one of them',
  },
  refused: { when: 'a refused file', fix: 'by what its message names: after a time limit, a worker that died or a file that changed under the run, run again (one refused at the time limit on every run is too large or intricate to parse in time, so make it smaller or simpler); past a heap or stack cap, make the file smaller or simpler; past the bytes of rows a run with the projection store off may hold, run with the store on' },
  unreadable: { when: 'a file the run could not admit', fix: 'fix what its own finding names, then run again' },
  excluded: { when: 'a file resources.extractors.data.exclude routes away', fix: 'take it out of that list to have it checked' },
  symlink: { when: 'a symbolic link', fix: 'replace it with the file it points to' },
  credentials: { when: 'a credentials file', fix: NEVER_CHECKED },
  allowlist: { when: 'a key-allowlist file (.npmrc, .yarnrc.yml)', fix: NEVER_CHECKED },
} as const satisfies Readonly<Record<string, UnvalidatedRemedy>>;

/** A reason a claimed data file is `DATA_SCHEMA_UNVALIDATED`. */
export type DataSchemaUnvalidatedKind = keyof typeof DATA_SCHEMA_UNVALIDATED_REMEDIES;

/**
 * `DATA_SCHEMA_UNVALIDATED`'s fix line: each remedy once, after every reason it fixes, in table order.
 *
 * @returns The fix line
 */
function unvalidatedFix(): string {
  const whensByFix = new Map<string, string[]>();
  for (const { when, fix } of Object.values<UnvalidatedRemedy>(DATA_SCHEMA_UNVALIDATED_REMEDIES)) {
    const whens = whensByFix.get(fix) ?? [];
    whens.push(when);
    whensByFix.set(fix, whens);
  }
  const clauses = [...whensByFix].map(([fix, whens]) => `for ${listInWords(whens)}, ${fix}`);
  return `By the reason the message names: ${clauses.join('; ')}.`;
}

/** Items in words: `a`, `a or b`, `a, b or c`. */
function listInWords(items: readonly string[]): string {
  return items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} or ${items.at(-1) ?? ''}`;
}

export const CODE_REGISTRY = {
  LINK_OUTSIDE_PROJECT: entry(
    'finding',
    'error',
    'Markdown link leads outside the project root, or to a file the project does not hold: in `.git`, in another repository through a link, or not in git.',
    'Do what the message says, move the target inside the project, or remove the link. validation.allow silences the finding; the file still does not ship.',
    'link_outside_project',
  ),
  // The SKILL-DIRECTORY boundary, deliberately a separate key from the
  // PROJECT-ROOT escape above, so an adopter can raise one without moving the
  // other. `ignore`: the packager bundles the target and rewrites the link, so
  // only a skill that must be self-contained raises it.
  LINK_OUTSIDE_SKILL_DIR: entry(
    'finding',
    'ignore',
    "Markdown link resolves to a file outside the skill's directory (inside the project).",
    'Move the target into the skill directory to keep the skill self-contained. By default the target is bundled and the link rewritten silently; set validation.severity.LINK_OUTSIDE_SKILL_DIR to error (per skill under skills.config.<name>.validation, or tree-wide under skills.defaults.validation) to make validate and build fail instead of bundling, or to warning to bundle and report.',
    'link_outside_skill_dir',
  ),
  LINK_TARGETS_DIRECTORY: entry(
    'finding',
    'error',
    'A typed single-file reference (e.g. a packaging `files:` source entry) resolves to a directory instead of a file.',
    'Point the `files:` source (or other single-file reference) at a specific file, not a directory. Navigational prose links to a directory are valid and do not trigger this code.',
    'link_targets_directory',
  ),
  // The prose-link sibling of LINK_TARGETS_DIRECTORY, and deliberately NOT that
  // code: its own `fix` says in as many words that navigational prose links to a
  // directory do not trigger it, so emitting it here would hand a reader a
  // finding that denies its own applicability — and its `error` default would
  // fail exactly the builds the directory-link decision (a navigational
  // directory link is a valid target) allows. `warning`: the link resolves at
  // source; only the packaged copy points at nothing.
  LINK_TO_UNBUNDLED_DIRECTORY: entry(
    'finding',
    'warning',
    'Markdown link targets a directory; directories are never bundled, so the target did not ship and the packaged link points at nothing.',
    // Deliberately does NOT offer "point it at the directory's README.md": VAT
    // does not resolve a directory to an index file (decision record D7), so
    // advice phrased as if it did would describe a mechanism that is not there.
    'Link the specific file inside the directory that the prose means — a directory cannot be packaged, and VAT does not resolve one to an index file. Set severity.LINK_TO_UNBUNDLED_DIRECTORY to ignore if the link is meant for a reader browsing the repository rather than for the packaged bundle.',
    'link_to_unbundled_directory',
  ),
  LINK_TO_NAVIGATION_FILE: entry(
    'finding',
    'warning',
    'Markdown link targets a navigation file (README.md, index.md, etc.) which was excluded from the bundle.',
    'Link to the specific content instead of the navigation file, or set severity.LINK_TO_NAVIGATION_FILE to ignore if this is intentional.',
    'link_to_navigation_file',
  ),
  LINK_TO_AGENT_INSTRUCTION_FILE: entry(
    'finding',
    'error',
    'Markdown link targets a repo-internal agent-instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) that no explicit files: entry declares; it is not bundled and the link is stripped from the packaged content.',
    // The declaration route is EXPLICIT (non-glob) deliberately: a glob is a net,
    // not a declaration, and never packages one of these files.
    "Link the specific content the file describes; point the link at the file's canonical home as an absolute URL; or extract the shared part into a document intended for distribution. To ship the file deliberately, name it in an explicit (non-glob) skills.config.<name>.files entry — the file is then bundled and this link is rewritten to the declared dest.",
    'link_to_agent_instruction_file',
  ),
  LINK_TO_GITIGNORED_FILE: entry(
    'finding',
    'error',
    'Markdown link targets a gitignored file; risks leaking ignored data into the bundle.',
    'Link to a file git does not ignore, or remove the link. If the file is meant to ship, a build artifact say, name the file itself under skills.config.<name>.files. validation.allow silences the finding; the file still does not ship.',
    'link_to_gitignored_file',
  ),
  LINK_MISSING_TARGET: entry(
    'finding',
    'error',
    'Markdown link target does not exist on disk and is not a declared build artifact.',
    'Fix the link path, create the file, or declare it under skills.config.<name>.files as a build artifact.',
    'link_missing_target',
  ),
  LINK_TARGET_UNREADABLE: entry(
    'finding',
    'error',
    'Markdown link target could not be checked: a read failure along its path left its existence, spelling, and anchor all unverified, and — when packaging — the target was not bundled either. Usually permissions; sometimes a transient errno (EMFILE/ENFILE/EAGAIN/EBUSY/ETXTBSY — re-run before investigating), a change racing the walk, or a target that is not a regular file (a named pipe, socket or device), refused unread.',
    'Re-run first if the errno looks transient (EMFILE/ENFILE/EAGAIN/EBUSY/ETXTBSY) — the target may check out clean on a second pass. Otherwise fix the permissions on the path, link a regular file in place of a named pipe, socket or device, or investigate what changed mid-walk, then re-run. Set severity.LINK_TARGET_UNREADABLE to warning if a corpus is expected to contain entries the walk cannot read. What a downgrade costs: a target git ignores as written is still LINK_TO_GITIGNORED when its resolution fails (the leak check fails closed), but the gitignore check of a tracked path whose link hops the OS would not resolve is skipped with only this finding to show for it.',
    'link_target_unreadable',
  ),
  LINK_DEFERRED_ARTIFACT: entry(
    'finding',
    'info',
    'Link targets a deferred build artifact declared in the skill files: config; it will exist after the build materializes it.',
    'No action needed if the files: entry is correct. To silence, set validation.severity.LINK_DEFERRED_ARTIFACT: ignore.',
    'link_deferred_artifact',
  ),
  LINK_TO_SKILL_DEFINITION: entry(
    'finding',
    'error',
    "Markdown link targets another skill's SKILL.md; bundling it creates duplicate skill definitions.",
    'Link to a specific resource inside the other skill, or reference the other skill by name.',
    'link_to_skill_definition',
  ),
  LINK_FROM_NON_ROUTABLE_FILE: entry(
    'finding',
    'warning',
    // States the mechanism, because the author cannot infer it: the referring
    // file WAS bundled, which makes the missing target look like a rewriter bug
    // rather than a deliberate routing boundary.
    'A bundled non-routable file (HTML) links to a file the walker did not follow, so the target is not in the bundle and the packaged link points at nothing.',
    'Link the target from a markdown file in the bundle, declare it under skills.config.<name>.files, or set severity.LINK_FROM_NON_ROUTABLE_FILE to ignore if the packaged link is meant to resolve outside the bundle.',
    'link_from_non_routable_file',
  ),
  LINK_DROPPED_BY_DEPTH: entry(
    'finding',
    'warning',
    "Depth counts hops from SKILL.md: SKILL.md's own links are depth 1, a link inside a depth-1 file is depth 2, and so on. This link was found deeper than the configured linkFollowDepth, so its target was not bundled and the packaged link points at nothing. A drop caused by an excludeReferencesFromBundle rule instead produces the sibling LINK_EXCLUDED_BY_PATTERN (info).",
    'Raise linkFollowDepth, bundle the file via files config, declare the drop intentional with validation.allow, or exclude via excludeReferencesFromBundle.rules.',
    'link_dropped_by_depth',
  ),
  // The receipt for an exclusion the author asked for (a PATTERN, unlike
  // LINK_DROPPED_BY_DEPTH's NUMBER), hence `info`. The per-issue message names the patterns that matched, supplied by the
  // emitting lane from the walker's own `matchedRule` record — with several
  // rules configured, knowing that one of them fired is not an answer.
  LINK_EXCLUDED_BY_PATTERN: entry(
    'finding',
    'info',
    'A reference was excluded from the bundle by an excludeReferencesFromBundle rule this project declared; the target did not ship.',
    'No action needed if the exclusion is intended — the rule did exactly what it was configured to do. If the target should have shipped, narrow or remove the matching excludeReferencesFromBundle rule, or declare the file under skills.config.<name>.files. Set severity.LINK_EXCLUDED_BY_PATTERN to ignore to drop these from the report entirely.',
    'link_excluded_by_pattern',
  ),
  PACKAGED_UNREFERENCED_FILE: entry(
    'finding',
    'error',
    'File in the packaged output is not referenced from any packaged markdown.',
    'Add a markdown link or code-block mention in SKILL.md or a linked resource. A file consumed programmatically belongs in skills.config.<name>.files as a source/dest pair — a declared dest is exempt, so do NOT restate it in validation.allow.',
    'packaged_unreferenced_file',
  ),
  // The exact inverse of PACKAGED_UNREFERENCED_FILE: that code asks "is every
  // shipped file mentioned?", this one asks "is every mentioned path shipped?".
  // Same substrate, opposite direction — and only this direction catches a
  // BUILD DROP, where the file is correct in the source repo and absent from
  // dist. Severity rationale and the shipped misfire rates live in
  // docs/validation-codes.md.
  PACKAGED_REFERENCED_PATH_MISSING: entry(
    'finding',
    'warning',
    'SKILL.md (or a bundled reference file) names a path under a bundled subdirectory that is not present in the packaged output.',
    'Ship the file, correct the path, or — if the token is an illustrative example rather than a real reference — reword it so it is not a bare bundled-subdirectory path. A file injected at build time belongs in skills.config.<name>.files as a source/dest pair.',
    'packaged_referenced_path_missing',
  ),
  // The only BYTE measurement in the validators. Everything else that sounds like
  // a size check counts lines (SKILL_TOTAL_SIZE_LARGE, ≤2000) or files
  // (SKILL_TOO_MANY_FILES, ≤6), which makes all of them structurally blind to the
  // shape that actually blocks a publish: one large binary. The threshold is the
  // Skills API's own refusal (`413`), not a VAT opinion. The exact ceiling (30 MiB, not the decimal reading of the vendor's "30 MB") and
  // the uploads that bracket it are documented at API_SKILL_MAX_UPLOAD_BYTES.
  //
  // `warning` rather than `error` because the ceiling is target-specific: a bundle
  // over it publishes and installs perfectly well as a Claude Code plugin, and VAT
  // has no API publish target to condition on yet. Promote it there when it exists.
  PACKAGED_SIZE_EXCEEDS_API_LIMIT: entry(
    'finding',
    'warning',
    'The packaged skill totals 30 MiB (31,457,280 bytes) or more uncompressed — at or over the Anthropic Skills API upload ceiling. The total leaves out the directories the uploader never sends (evals/, node_modules/, .git/) and any symbolic link, so it will not agree with `du -sb` on the same directory.',
    'Shrink the bundle: drop or externalise the largest files the message names — a runtime that a skill downloads or that its host already provides does not have to ship inside the skill. The ceiling applies to Skills API uploads only; a bundle over it still installs as a Claude Code plugin, so if this skill is never published to the API, waive the finding with a validation.allow entry whose paths name the largest file the message reports — each finding carries that file as its link, so one entry waives the bundles that file explains and every other skill keeps the check. Set severity.PACKAGED_SIZE_EXCEEDS_API_LIMIT to ignore only as the blunt fallback: that disables the check for the whole project.',
    'packaged_size_exceeds_api_limit',
  ),
  PACKAGED_AGENT_INSTRUCTION_FILE: entry(
    'finding',
    'warning',
    'A repo-internal agent-instruction file (CLAUDE.md, AGENTS.md, GEMINI.md) is present in the scanned tree — a built skill bundle, an installed plugin, or a plugin source directory.',
    // One remediation must be true for a DIST tree (the file shipped: remove it)
    // and a SOURCE tree (it ships only if an explicit files: entry names it). The
    // last clause is for `vat audit <path>`, which resolves by PATH and so cannot
    // reach the `files:` block that may have sanctioned the file.
    'In a distributed tree (a built bundle or an installed plugin) remove the file, or move it outside the directory that is packaged. In a repo source tree, confirm first whether it ships: the build excludes agent-instruction files from the plugin tree-copy and from files: globs, so only an explicit files: entry naming it puts it in the output. If it must ship, set severity.PACKAGED_AGENT_INSTRUCTION_FILE to ignore so the exception is recorded in config. If an explicit files: entry already names this dest, vat build and vat verify honour it and stay silent; vat audit reports it anyway because a path-addressed scan cannot see the config that declared it.',
    'packaged_agent_instruction_file',
  ),
  // The companion PACKAGED_AGENT_INSTRUCTION_FILE needs in order to be allowed to
  // stay silent. Its audit lane only reports files in a DISTRIBUTED tree, and the
  // distributed/source question is answered from git, so a git that cannot answer
  // is reported as a missing answer — never assumed `distributed` (a claim nothing
  // observed) nor `source` (silence). `warning`, matching the code it stands in
  // for. Emitted only when the tree actually holds agent-instruction files.
  TREE_PROVENANCE_INDETERMINATE: entry(
    'finding',
    'warning',
    'Could not determine whether a scanned skill tree is repository source or a distributed artifact, because `git` could not be consulted; agent-instruction files present in the tree were left unclassified rather than silently accepted.',
    'Make `git` runnable for this tree — install it, put it on PATH, or repair the repository whose `.git` directory could not be read — then re-run the audit. Set severity.TREE_PROVENANCE_INDETERMINATE to ignore if this environment deliberately has no git and the unclassified files are known to be repository source.',
    'tree_provenance_indeterminate',
  ),
  // Same stance as TREE_PROVENANCE_INDETERMINATE above, applied to the directory
  // walk instead of to git: a missing answer is reported as a missing answer.
  //
  // `vat audit` is a bulk linter over trees it does not own — an adopter's
  // monorepo, `~/.claude/plugins`, a vendored bundle — so an entry it cannot read
  // is an ordinary condition: the scan continues and names what it could not
  // reach. `warning`, not `error`, because the findings that DID come back are
  // trustworthy and an unreadable path is usually an environment fact.
  SCAN_PATH_UNREADABLE: entry(
    'finding',
    'warning',
    'A path the command had to read could not be read — a directory it could not enter, or a file it could not open — so it was not scanned; findings from every readable sibling are still reported.',
    // Restoring access leads; `--exclude` is the deliberate drop. The severity
    // override is qualified because it is NOT reachable in the case that produces
    // this finding most often: `vat audit` reads one only when a VAT config is found
    // above the scan path, and there is normally none above `~/.claude/plugins`.
    // Advertising a remedy an adopter cannot apply is worse than not offering it.
    'Make the path readable — check its permissions and ownership — then re-run. To drop it deliberately instead: vat audit takes --exclude, and a verb that reads a project config VAT can find honours severity.SCAN_PATH_UNREADABLE: ignore; other verbs have no lever, and their result stays a floor.',
    'scan_path_unreadable',
  ),
  FILES_GLOB_DROPPED_NEVER_PACKAGED: entry(
    'finding',
    'warning',
    'A `files:` glob matched a file that is never packaged into a skill bundle (an agent-instruction file such as CLAUDE.md, or a navigation file such as README.md); it was dropped and did not ship.',
    'No action needed if the drop is intended — a glob is a net, not a declaration. To ship that specific file deliberately, add an explicit `files:` entry naming it (`source: <path>`); to stop matching it at all, narrow the glob.',
    'files_glob_dropped_never_packaged',
  ),
  // Orthogonal to the three verdicts around it: they partition an entry by what the
  // never-package POLICY decided about its matches, this one by what the matched
  // object physically IS. `glob`'s `nodir: true` cannot catch it — glob does not
  // follow symlinks, so a symlink-to-directory is not a directory to it.
  //
  // `warning`, not `error`: the entry still ships everything else, so this is a
  // partial result rather than a failed one — the same grading logic as
  // FILES_GLOB_DROPPED_NEVER_PACKAGED. Louder than `info` because, unlike a
  // never-packaged drop, nothing about a glob's design makes catching a device node
  // the expected outcome.
  FILES_GLOB_SKIPPED_NON_REGULAR_FILE: entry(
    'finding',
    'warning',
    'A `files:` glob matched something that is not a regular file (a symlink to a directory, a dangling symlink, a FIFO, a socket or a device node); it cannot be packaged and was skipped, so it did not ship.',
    'Point the glob at regular files, or narrow it so it stops matching this path. To ship the contents a directory symlink targets, name the real directory in a glob of its own (`source: <real-dir>/**/*`) — a link cannot be packaged as one file. Set severity.FILES_GLOB_SKIPPED_NON_REGULAR_FILE to ignore if the skip is expected.',
    'files_glob_skipped_non_regular_file',
  ),
  // The third of three verdicts a pre-build gate can reach about one glob entry
  // (partial drop / nothing shippable / nothing matched). This one: the glob
  // matched, and the never-package list refused EVERY match, so the entry ships
  // nothing and `copyGlobEntry` raises its own distinct error.
  //
  // A separate code from FILES_GLOB_MATCHED_NOTHING because the two have
  // different causes and therefore different remedies. `warning`, not `error`:
  // a pre-build tree can be a partial artifact, so blocking CI here can be wrong.
  FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED: entry(
    'finding',
    'warning',
    'A `files:` glob matched only files that are never packaged into a skill bundle (agent-instruction files such as CLAUDE.md, navigation files such as README.md), so the entry ships nothing and `vat skills build` fails on it.',
    // Deliberately does NOT say "widen the glob": the never-package filter matches
    // on basename and applies at any width, so a wider glob clears the error while
    // still shipping none of these files — advice that looks like it worked.
    'Name the file you intend to ship in an explicit (non-glob) `files:` entry (`source: <path>`), or point the glob at a directory that holds files which can be packaged. Widening the glob does not help — the never-package filter matches on basename at any width. Set severity.FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED to ignore if the entry is deliberately inert.',
    'files_glob_matched_only_never_packaged',
  ),
  // Distinct from FILES_GLOB_DROPPED_NEVER_PACKAGED, which is about a glob that
  // MATCHED and then had a match refused, and from
  // FILES_GLOB_MATCHED_ONLY_NEVER_PACKAGED, where it matched and none survived.
  // This one is about a glob that matched nothing at all — the other input
  // `vat skills build` dies on.
  //
  // `info`, not `warning`: a pre-build gate runs before the artifact exists, so a
  // glob over an unbuilt `dist/` matching nothing is the expected state and must
  // not fail anyone's CI.
  FILES_GLOB_MATCHED_NOTHING: entry(
    'finding',
    'info',
    'A `files:` glob currently matches no files; `vat skills build` fails on a glob that matches nothing, so the build will fail unless that artifact is produced first.',
    'No action needed if the glob points at a build artifact your project produces before `vat skills build` runs — matching nothing beforehand is expected. Otherwise correct the pattern (a `files:` source resolves relative to the project root) or drop the entry. Set severity.FILES_GLOB_MATCHED_NOTHING to ignore to silence it everywhere.',
    'files_glob_matched_nothing',
  ),
  PACKAGED_TEST_INPUT: entry(
    'finding',
    'warning',
    "A link or files: entry pointed into the skill's declared test input (its test.evals path) and was NOT packaged; test input — including the expected_output answer key — never ships to consumers.",
    'No action needed — the build already excluded it. Remove the link or files: entry to silence this, or move the target out of the test.evals directory if it is genuinely a shipped resource.',
    'packaged_test_input',
  ),
  PACKAGED_BROKEN_LINK: entry(
    'finding',
    'error',
    // The CAUSE deliberately lives in `fix`, not here. This code has two
    // populations — a link-rewriter bug, and a target the never-package filter
    // dropped on purpose — and only the emitting lane knows which one it is
    // holding, so only the per-issue `fix` can name it.
    'Link in the packaged output resolves to a file that is not present in the output.',
    'Report the issue — this indicates a VAT bug. As a temporary workaround, set severity.PACKAGED_BROKEN_LINK to ignore while the underlying bug is fixed.',
    'packaged_broken_link',
  ),
  FILENAME_COLLISION: entry(
    'finding',
    'error',
    'Two source files package to the same destination path in the bundle; one would overwrite the other.',
    "Rename one of the files, or switch resourceNaming to a path-based strategy ('resource-id' or 'preserve-path') so the sources map to distinct destinations.",
    'filename_collision',
  ),
  PLUGIN_EXCLUDE_PATTERN_UNUSED: entry(
    'finding',
    'warning',
    'A plugin `exclude:` pattern matched no file in the plugin source tree; it excluded nothing from the built bundle.',
    // Names only what the author can act on. A dead pattern has no "correct"
    // resolution VAT can pick — the path may be a typo, or the junk it used to
    // catch may simply be gone — so the fix is to check it against the source
    // dir and then either correct it or delete the line.
    "Check the pattern against the plugin source directory (patterns are relative to it, and a bare directory name covers its whole subtree), then correct the path — or drop the entry from the marketplace plugin entry's exclude: list if what it targeted no longer exists.",
    'plugin_exclude_pattern_unused',
  ),
  DUPLICATE_RESOURCE_ID: entry(
    'finding',
    'error',
    'Two files resolve to the same resource id after path normalization.',
    'Rename one of the files so they produce distinct resource ids.',
    'duplicate_resource_id',
  ),
  RESOURCE_UNREADABLE: entry(
    'finding',
    'error',
    'A file the crawl enumerated could not be read, so it was skipped. Most often a committed symlink whose target is missing; also permissions, or a file deleted between enumeration and parse.',
    'Repoint or delete the dangling symlink, restore the missing target, or fix the permissions. Set severity.RESOURCE_UNREADABLE to warning if a corpus is expected to contain unresolvable entries.',
    'resource_unreadable',
  ),
  RESOURCE_PARSE_LIMIT_EXCEEDED: entry(
    'finding',
    'error',
    'A file the crawl enumerated was not admitted because its parse was stopped at one of its limits — wall clock, heap, stack, output depth, rows or bytes, or input size — so nothing in it was checked; it is still counted in `examined`. Nothing was stored for it; the next run parses it again.',
    'Find what makes the named file pathological to parse (deep nesting, a huge generated document) and simplify or exclude it. A limit breach on an ordinary file under heavy machine load clears on the next run.',
    'resource_parse_limit_exceeded',
  ),
  RESOURCE_PARSE_WORKER_DIED: entry(
    'finding',
    'error',
    'A file the crawl enumerated was not admitted because the parse worker holding it died without answering — it exited, or an uncaught error killed the thread — so nothing in it was checked; it is still counted in `examined`. Nothing was stored for it; the next run parses it again.',
    'Re-run. A death that repeats on the same file is a VAT defect, not the file\'s: report it with the named file and the cause in the message.',
    'resource_parse_worker_died',
  ),
  // The two population-time conditions `vat resources validate` surfaces off
  // the projection's `realization_conditions` table (and, for the MIME
  // conflict, off the registry's own resolver). Default
  // severities MATCH the row severities the projection writes, so the two
  // channels never disagree about how loud one fact is.
  COLLECTION_MIME_CONFLICT: entry(
    'finding',
    'error',
    'Two collections declare different mimeType values for the same file. A file has one type and one parser, so the run used the built-in type table\'s answer for it and the declared routing was ignored.',
    'Make the two collections\' mimeType declarations agree, or drop mimeType from the collection that should not be typing this file.',
    'collection_mime_conflict',
  ),
  EXTENT_DIRECTORY_UNLISTABLE: entry(
    'finding',
    'warning',
    'A gitignored directory could not be listed, so nothing beneath it was enumerated. The directory itself is recorded and every readable sibling was enumerated; nothing beneath a gitignored directory is in the validation population, so no count in this report is narrowed by it.',
    'Fix the permissions on that directory if what is beneath it should be visible to the projection. Set severity.EXTENT_DIRECTORY_UNLISTABLE to ignore for a directory that is expected to be unreadable (a root-owned cache under an ignored build directory).',
    'extent_directory_unlistable',
  ),
  // `info` because committing a symlink is ordinary: the row records that VAT
  // did not count the file, it does not say the author did anything wrong.
  EXTENT_SYMLINK_NOT_REALIZED: entry(
    'finding',
    'info',
    'A symbolic link in the tree is not realized: VAT never realizes a link\'s own path, so nothing in the projection is at that path and no size, Claude context chain or load, or claude_rule_patterns row counts it — although Claude Code reads a CLAUDE.md or rules file through a link. The finding names the target, root-relative, and says whether it is realized at its own path. A link whose target resolves outside the project root draws EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT instead, one that resolves to nothing draws EXTENT_SYMLINK_TARGET_UNRESOLVED, and one this host could not resolve draws EXTENT_SYMLINK_TARGET_UNREADABLE, so a query about declined links asks for all four codes.',
    'Nothing to fix when the target is realized at its own path and nothing needs to count the link. If the link is a CLAUDE.md or rules file whose load matters to a budget or rules check, replace the link with the file (or an @ import of it) so VAT sees it at that path. Set severity.EXTENT_SYMLINK_NOT_REALIZED to ignore to silence it.',
    'extent_symlink_not_realized',
  ),
  // The same decline as the code above, under its own name because WHERE the
  // link points must not be carried in message text. A second code, not a
  // nullable column that only links would fill. `info` like its siblings; all
  // four (with EXTENT_SYMLINK_TARGET_UNRESOLVED and _UNREADABLE) are always read
  // together through `DECLINED_SYMLINK_CODES`.
  EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT: entry(
    'finding',
    'info',
    'A symbolic link in the tree is not realized and its target resolves outside the project root, so the target is realized nowhere in this projection and is never named — its text can carry a home directory or any absolute path. Everything EXTENT_SYMLINK_NOT_REALIZED says about the link applies; this code adds only where the target lies, which decides whether Claude Code loads a linked rules file at all.',
    'Nothing to fix when nothing needs to count the link. If the link is a rules file or rules directory, Claude Code skips it too — it loads one reached through a link only when the target stays inside the directory the session started in — so copy or vendor the content into the repository rather than linking it in. What Claude Code does with a CLAUDE.md linked from outside the root is not sourced. Set severity.EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT to ignore to silence it.',
    'extent_symlink_target_outside_root',
  ),
  // The third member of `DECLINED_SYMLINK_CODES`: the host resolves the link to
  // nothing. Neither sibling can say that truthfully — NOT_REALIZED means the
  // link reaches something, OUTSIDE_ROOT would call an in-root spelling outside.
  EXTENT_SYMLINK_TARGET_UNRESOLVED: entry(
    'finding',
    'info',
    'A symbolic link in the tree is not realized and resolves to nothing on this host — its target does not exist, the link loops, or it is a reparse point this host cannot follow: the OS looked and found nothing — while its target text stays inside the project root. Everything EXTENT_SYMLINK_NOT_REALIZED says about the link applies; this code adds that Claude Code reads nothing through it.',
    'Point the link at a file that exists, or delete it. A link that dangles only on this host (its target is generated or checked out elsewhere) resolves where the target exists. Set severity.EXTENT_SYMLINK_TARGET_UNRESOLVED to ignore to silence it.',
    'extent_symlink_target_unresolved',
  ),
  // The fourth member: the OS DECLINED or failed the lookup. Not UNRESOLVED,
  // whose remedy (delete the link) is wrong for a link this host may not follow;
  // the class is the row's `targetFaultClass` column, never only its message.
  EXTENT_SYMLINK_TARGET_UNREADABLE: entry(
    'finding',
    'info',
    'A symbolic link in the tree is not realized and this host could not resolve it: the OS refused or failed the lookup — a permission on the target or on a directory leading to it, an exhausted descriptor table, an I/O error, or a network share that is unreachable or refused its credentials (Windows answers UNKNOWN for both). Everything EXTENT_SYMLINK_NOT_REALIZED says about the link applies; this code adds that Claude Code reads nothing through it on this host, and the row\'s targetFaultClass column says why — refused, exhausted, busy, unsupported or device — with the errno in its message.',
    'Fix the permission on the target or on the directories leading to it, or reconnect the share — the link does not dangle, so deleting it is the wrong remedy. Set severity.EXTENT_SYMLINK_TARGET_UNREADABLE to ignore for a link that is expected to be unreadable on this host.',
    'extent_symlink_target_unreadable',
  ),
  SKILL_LENGTH_EXCEEDS_RECOMMENDED: entry(
    'finding',
    'warning',
    'SKILL.md line count exceeds the recommended limit; longer files degrade skill triggering.',
    'Split content into linked resources (progressive disclosure) or allow if the length is justified.',
    'skill_length_exceeds_recommended',
  ),
  SKILL_TOTAL_SIZE_LARGE: entry(
    'finding',
    'warning',
    'Total packaged line count exceeds the recommended limit.',
    'Reduce bundled content, move references out of the bundle, or allow if the size is justified.',
    'skill_total_size_large',
  ),
  SKILL_TOO_MANY_FILES: entry(
    'finding',
    'warning',
    'Packaged file count exceeds the recommended limit.',
    'Consolidate or restructure references, or allow if the file count is justified.',
    'skill_too_many_files',
  ),
  REFERENCE_TOO_DEEP: entry(
    'finding',
    'warning',
    'Bundled link graph exceeds the recommended depth; deeply nested references hurt discoverability.',
    'Flatten the reference structure or allow if depth is intentional.',
    'reference_too_deep',
  ),
  DESCRIPTION_TOO_VAGUE: entry(
    'finding',
    'warning',
    'SKILL.md description is too short to reliably trigger the skill.',
    'Expand the description with concrete triggers and use cases.',
    'description_too_vague',
  ),
  NO_PROGRESSIVE_DISCLOSURE: entry(
    'finding',
    'warning',
    'Long SKILL.md with no linked references; progressive disclosure recommended.',
    'Move background detail into linked resources and reference them from SKILL.md.',
    'no_progressive_disclosure',
  ),
  SKILL_DESCRIPTION_OVER_CLAUDE_CODE_LIMIT: entry(
    'finding',
    'warning',
    'SKILL.md description exceeds the 250-character Claude Code /skills display limit.',
    'Shorten the description below 250 chars (target ≤200 for a safety margin, or ≤130 if shipping a large skill collection).',
    'skill_description_over_claude_code_limit',
  ),
  SKILL_DESCRIPTION_FILLER_OPENER: entry(
    'finding',
    'warning',
    'SKILL.md description opens with meta-filler (e.g., "This skill...", "A skill that...", "Use when you want to...").',
    'Lead with a verb phrase ("Extracts text from PDFs...") or "Use when <concrete trigger>".',
    'skill_description_filler_opener',
  ),
  SKILL_DESCRIPTION_WRONG_PERSON: entry(
    'finding',
    'warning',
    'SKILL.md description uses first-person or conversational second-person voice.',
    'Rewrite in third person. "I can extract PDFs" → "Extracts text from PDFs". "You can use this to..." → the action itself.',
    'skill_description_wrong_person',
  ),
  SKILL_CLAUDE_PLUGIN_NAME_MISMATCH: entry(
    'finding',
    'warning',
    'plugin.json name does not match the co-located root SKILL.md frontmatter name.',
    'Align the names: update plugin.json `name` to match SKILL.md `name` (the skill is authoritative), or intentionally namespace the plugin (configure `validation.severity` or `validation.allow` with a reason).',
    'skill_claude_plugin_name_mismatch',
  ),
  SKILL_NAME_MISMATCHES_DIR: entry(
    'finding',
    'warning',
    'Frontmatter name field does not match the skill parent directory name.',
    'Align them: rename the directory to match name, or update name to match the directory.',
    'skill_name_mismatches_dir',
  ),
  RESERVED_WORD_IN_NAME: entry(
    'finding',
    'warning',
    'Frontmatter `name` contains a reserved word (`anthropic` or `claude`); Claude Code rejects non-certified skills using these words.',
    'Rename the skill to avoid `anthropic` or `claude` in the name.',
    'reserved_word_in_name',
  ),
  SKILL_TIME_SENSITIVE_CONTENT: entry(
    'finding',
    'info',
    'SKILL.md body contains time-sensitive prose (e.g., "as of November 2025") that may become stale.',
    'Remove the time qualifier, or move deprecated guidance into a clearly labeled "## Old patterns" section with a <details> block.',
    'skill_time_sensitive_content',
  ),
  NON_PORTABLE_ASSET_REFERENCE: entry(
    'finding',
    'warning',
    'A skill document (SKILL.md or a reachable bundled reference file) references a bundled script/asset via a non-portable anchor — a family of five variants, each named in its own finding: CLAUDE_PLUGIN_ROOT, CLAUDE_PROJECT_DIR, CLAUDE_SKILL_DIR, the API code-execution container mount point /skills/<name>/, or an absolute path passed to a runtime. None is part of the portable Agent Skills contract, so the path breaks on some surface the skill can be mounted on.',
    'Reference bundled files by a path relative to the skill directory (e.g. `scripts/run.mjs`), never via an env-var anchor (CLAUDE_PLUGIN_ROOT, CLAUDE_SKILL_DIR), a host-specific mount point (/skills/<name>/), or an absolute path. When a process genuinely needs an absolute path, instruct the agent to cd into the skill directory first. CLAUDE_PROJECT_DIR is the exception: it denotes the repository the skill operates ON, which no skill-relative path can express, so take that location as an explicit parameter with $CLAUDE_PROJECT_DIR only as a fallback. See the vibe-agent-toolkit:vat-skill-authoring skill.',
    'non_portable_asset_reference',
  ),
  NON_PORTABLE_COMMAND: entry(
    'finding',
    'warning',
    'A skill document (SKILL.md or a reachable bundled reference file) instructs an agent to run a shell command that hard-codes a GNU/Linux-only utility or flag (e.g. `timeout`, `grep -P`, `sed -i` with no suffix, `readlink -f`, `date -d`). These fail, or behave differently, on macOS/BSD where the agent may execute them.',
    'Use a portable equivalent: `grep -E` for PCRE, `sed -i.bak`/an explicit suffix, a temp file instead of bare `-i`, a portable resolve instead of `readlink -f`, and `date -v`/`-j -f` instead of `date -d`. Gate or avoid `timeout` (absent on macOS by default). See the vibe-agent-toolkit:vat-skill-review skill.',
    'non_portable_command',
  ),
  // A bare identifier in prose is a defect only when the skill drives MCP, so
  // the detector reports a bare tool name only when the SAME document also spells that tool
  // fully-qualified IN ITS PROSE — an `allowed-tools:` frontmatter list is a
  // manifest and is stripped before the vocabulary is read — so a document that
  // does not drive MCP has an empty vocabulary and cannot produce a finding.
  // Corpus measurements: `agent-skills/src/validators/mcp-tool-qualification.ts`.
  //
  // `warning`, not `error`: with a single MCP server mounted the bare name usually
  // still resolves, so the skill is degraded rather than broken. Anthropic's own
  // wording is conditional for the same reason — "especially when multiple MCP
  // servers are available".
  MCP_TOOL_NAME_UNQUALIFIED: entry(
    'finding',
    'warning',
    'A skill document tells an agent to call an MCP tool by its bare name, in a document that spells that same tool fully-qualified elsewhere.',
    'Write the tool fully-qualified everywhere the skill tells an agent to call it — `ServerName:tool_name` for the API, or the `mcp__<server>__<tool>` form Claude Code uses. Without the server prefix Claude may fail to locate the tool when several MCP servers are mounted. A line that already spells the tool fully-qualified is exempt, so a bare-to-qualified mapping table needs no waiver. If an occurrence really is deliberate — an availability probe naming the tool the way the host lists it, say — waive that one identifier with a validation.allow entry whose paths name the tool.',
    'mcp_tool_name_unqualified',
  ),
  SKILL_FRONTMATTER_EXTRA_FIELDS: entry(
    'finding',
    'warning',
    'SKILL.md frontmatter contains a field outside the standard agentskills.io + Claude Code key set.',
    'Move custom data under `metadata.<key>`, or remove the field. Per-project config belongs in vibe-agent-toolkit.config.yaml, not SKILL.md frontmatter.',
    'skill_frontmatter_extra_fields',
  ),
  SKILL_CROSS_SKILL_AUTH_UNDECLARED: entry(
    'finding',
    'warning',
    'SKILL.md body declares a dependency on a sibling skill or ANTHROPIC_*_KEY environment variable that is not mentioned in the description.',
    'Name the dependency in the description (e.g. "Requires ado skill for auth" or "Requires ANTHROPIC_ADMIN_API_KEY") so agents loading the skill discover it without reading the body. Allow via validation.allow with a reason when the dependency is genuinely runtime-optional.',
    'skill_cross_skill_auth_undeclared',
  ),
  SKILL_DESCRIPTION_STYLE_MIXED_IN_PACKAGE: entry(
    'finding',
    'warning',
    'Sibling skills in the same package use mixed YAML scalar styles for their `description` frontmatter (e.g., folded `>-` alongside inline double-quoted).',
    'Pick one YAML style and apply it to every skill in the package.',
    'skill_description_style_mixed_in_package',
  ),
  PLUGIN_MISSING_DESCRIPTION: entry(
    'finding',
    'info',
    'plugin.json is missing the recommended `description` field.',
    'Add a "description" field to plugin.json so users see what the plugin does in the listing.',
    'plugin_missing_description',
  ),
  PLUGIN_MISSING_AUTHOR: entry(
    'finding',
    'info',
    'plugin.json is missing the recommended `author` field.',
    'Add an "author" object (e.g. { "name": "..." }) to plugin.json so downstream consumers can attribute the plugin.',
    'plugin_missing_author',
  ),
  PLUGIN_MISSING_LICENSE: entry(
    'finding',
    'info',
    'plugin.json is missing the recommended `license` field.',
    'Add a "license" SPDX identifier (e.g. "MIT") to plugin.json so redistribution terms are explicit.',
    'plugin_missing_license',
  ),
  PLUGIN_TOPLEVEL_BIN_DIR: entry(
    'finding',
    'warning',
    'Plugin ships a top-level `bin/` directory. `bin/` is a supported Claude Code CLI feature (its entries join the Bash tool PATH as bare commands), but a claude.ai-hosted marketplace sync has been observed to skip plugins containing it.',
    'If nothing invokes these as bare commands, move them to `scripts/` — the documented home for helper scripts — and invoke by path. Keep `bin/` only if you rely on PATH exposure and distribute via the CLI. Set severity.PLUGIN_TOPLEVEL_BIN_DIR to ignore, or add a validation.allow entry, to opt out.',
    'plugin_toplevel_bin_dir',
  ),
  PLUGIN_NAME_NOT_KEBAB_CASE: entry(
    'finding',
    'info',
    'Plugin name does not match the kebab-case convention required by Claude Code (lowercase alphanumeric with single hyphens).',
    'Rename the plugin to kebab-case (e.g. "my-plugin"). Schema parse already errors; this code surfaces the same finding with a more actionable message.',
    'plugin_name_not_kebab_case',
  ),
  SKILL_NAME_NOT_KEBAB_CASE: entry(
    'finding',
    'info',
    'Skill frontmatter `name` does not match the kebab-case convention.',
    'Rename the skill to kebab-case (e.g. "my-skill"). Schema parse already errors; this code surfaces the same finding with a more actionable message.',
    'skill_name_not_kebab_case',
  ),
  SKILL_REFERENCES_BUT_NO_LINKS: entry(
    'finding',
    'info',
    'Skill directory contains scripts/, references/, or assets/ subdirectories but the SKILL.md body has zero markdown links into them.',
    'Add explicit markdown links from SKILL.md (or a linked file) into the bundled subdirectories, or remove the unreferenced directory. Assets consumed programmatically belong in skills.config.<name>.files as source/dest pairs — a declared dest is exempt, so do NOT restate them in validation.allow.',
    'skill_references_but_no_links',
  ),
  SKILL_BODY_NOT_IMPERATIVE: entry(
    'finding',
    'info',
    'SKILL.md body contains second-person instructional openers (e.g. "You should…", "You need to…", "You can…").',
    'Rewrite as imperative ("Configure the MCP server…" instead of "You should configure…"). Skill bodies read more cleanly as instructions to the agent rather than to a human reader. Allow via validation.allow if the heuristic misfires on quoted prompts or user dialog.',
    'skill_body_not_imperative',
  ),
  CAPABILITY_LOCAL_SHELL: entry(
    'finding',
    'info',
    'Skill references a local-shell tool (Bash/Edit/Write/NotebookEdit) or invokes a shell.',
    'Informational. Declare a plugin target that provides shell (claude-code, claude-cowork) so this observation resolves to an expected verdict.',
    'capability_local_shell',
  ),
  CAPABILITY_EXTERNAL_CLI: entry(
    'finding',
    'info',
    'Skill invokes an external CLI binary not bundled with the skill.',
    'Informational. Ensure the declared target guarantees the binary or document the prerequisite.',
    'capability_external_cli',
  ),
  CAPABILITY_BROWSER_AUTH: entry(
    'finding',
    'info',
    'Skill appears to require an interactive browser login flow.',
    'Informational. If a service-principal flow would work, prefer it. Otherwise declare a browser-capable target.',
    'capability_browser_auth',
  ),
  COMPAT_TARGET_INCOMPATIBLE: entry(
    'finding',
    'warning',
    "Skill's declared target runtime definitively lacks a required capability.",
    'Narrow the declared target to runtimes that support the capability, or allow with a reason.',
    'compat_target_incompatible',
  ),
  COMPAT_TARGET_NEEDS_REVIEW: entry(
    'finding',
    'warning',
    "Declared target's capability profile covers the axis but a specific resource is uncertain.",
    'Document the prerequisite or allow with a reason.',
    'compat_target_needs_review',
  ),
  COMPAT_TARGET_UNDECLARED: entry(
    'finding',
    'info',
    'Skill has capability observations but no target is declared.',
    'Declare targets in vibe-agent-toolkit.config.yaml, plugin.json, or marketplace.json defaults.',
    'compat_target_undeclared',
  ),
  ALLOW_EXPIRED: entry(
    'finding',
    'warning',
    "A validation.allow entry's expires date is in the past; the allowance still applies but should be re-reviewed.",
    'Re-review the allow entry: extend expires, remove the entry, or fix the underlying issue. Upgrade severity to error for zero-tolerance expiry.',
    'allow_expired',
  ),
  ALLOW_UNUSED: entry(
    'finding',
    'warning',
    'A validation.allow entry did not match any emitted issue; the allow entry is dead weight.',
    'Remove the entry or fix the pattern. Upgrade severity to error to block on unused allow entries.',
    'allow_unused',
  ),
  COMPONENT_DECLARED_BUT_MISSING: entry(
    'finding',
    'warning',
    'A component path declared in the plugin manifest does not exist on disk.',
    'Add the missing file, remove the manifest declaration, or correct the path. Use validation.allow if the artifact is generated by an install-time build step.',
    'component_declared_but_missing',
  ),
  COMPONENT_PRESENT_BUT_UNDECLARED: entry(
    'finding',
    'info',
    'A component is present under the canonical layout but the manifest declares an explicit list that omits it; the runtime may silently skip it at install.',
    'Add the component to the appropriate manifest field, or remove the file if unintended. Skipped when the manifest omits the field entirely (auto-discovery is intentional).',
    'component_present_but_undeclared',
  ),
  REFERENCE_TARGET_MISSING: entry(
    'finding',
    'error',
    'A cross-component reference resolved from the manifest points to a path that does not exist.',
    'Add the referenced file or correct the path in the manifest.',
    'reference_target_missing',
  ),
  MARKETPLACE_PLUGIN_SOURCE_MISSING: entry(
    'finding',
    'error',
    'A marketplace declares a plugin with a path-based source that does not exist.',
    'Correct the source path or remove the entry from marketplace.plugins[].',
    'marketplace_plugin_source_missing',
  ),
  REGISTRY_SHAPE_DRIFT: entry(
    'finding',
    'info',
    "An installed-plugins registry written by Claude Code carries a field or scope value VAT's model does not recognize; the registry shape is newer than the model reading it. The value was preserved, not rejected.",
    "No action needed — VAT reads registries it does not own liberally, so the unknown value passed through untouched. Report the field so VAT's model can catch up, or set severity.REGISTRY_SHAPE_DRIFT to ignore.",
    'registry_shape_drift',
  ),
  // Resources path — link / frontmatter / external-URL codes
  // LINK_TO_GITIGNORED here is intentionally distinct from the
  // skills-packaging code LINK_TO_GITIGNORED_FILE — both coexist.
  LINK_BROKEN_FILE: entry(
    'finding',
    'error',
    'Local file link points to a non-existent file.',
    'Fix the path or create the target.',
    'link_broken_file',
  ),
  // The narrow companion to LINK_BROKEN_FILE: the target IS on disk, so this is
  // not a broken link on the author's machine — it is a link that resolves only
  // because macOS/Windows reconcile Unicode normalization forms and Linux does
  // not. `warning`, because it is genuinely fine where it was written and only
  // fails where the corpus is deployed or CI-checked.
  LINK_NORMALIZATION_MISMATCH: entry(
    'finding',
    'warning',
    'A local file link resolves only after Unicode normalization: the link text and the filename on disk are the same visible characters in different normalization forms (NFC vs NFD). It opens on macOS and Windows and fails on a byte-exact filesystem such as Linux/ext4.',
    'Make the two spellings byte-identical — rename the file on disk to its NFC form and write the link in NFC, which is the form editors and git produce. Or set severity.LINK_NORMALIZATION_MISMATCH to ignore if the corpus is only ever read on a normalization-insensitive filesystem.',
    'link_normalization_mismatch',
  ),
  LINK_BROKEN_ANCHOR: entry(
    'finding',
    'error',
    'Anchor link points to a non-existent heading/id.',
    'Fix the fragment or the target heading.',
    'link_broken_anchor',
  ),
  LINK_UNKNOWN: entry(
    'finding',
    'warning',
    'Link type could not be classified.',
    'Use a recognized link form.',
    'link_unknown',
  ),
  LINK_TO_GITIGNORED: entry(
    'finding',
    'error',
    'A tracked file links to a gitignored file.',
    'Link a tracked target, or remove the link. If the target is a build artifact, declare it under skills.config.<name>.files instead.',
    'link_to_gitignored',
  ),
  LINK_UNRESOLVED_REFERENCE: entry(
    'finding',
    'warning',
    'A reference-style link ([text][label] or collapsed [label][]) has no matching [label]: url definition anywhere in the document.',
    'Add the missing [label]: url definition, or rewrite as an inline link [text](url).',
    'link_unresolved_reference',
  ),
  MALFORMED_HTML: entry(
    'finding',
    'info',
    'HTML resource has well-formedness issues reported by the parser.',
    'Fix the malformed markup (unclosed tags, stray characters). Informational by default; raise severity via validation.severity to enforce.',
    'malformed_html',
  ),
  FRONTMATTER_MISSING: entry(
    'finding',
    'error',
    'Schema requires frontmatter but the file has none.',
    'Add the required frontmatter.',
    'frontmatter_missing',
  ),
  FRONTMATTER_INVALID_YAML: entry(
    'finding',
    'error',
    'Frontmatter YAML failed to parse.',
    'Fix the YAML syntax.',
    'frontmatter_invalid_yaml',
  ),
  FRONTMATTER_SCHEMA_ERROR: entry(
    'finding',
    'error',
    'Frontmatter failed JSON Schema validation.',
    'Make the frontmatter conform to the schema.',
    'frontmatter_schema_error',
  ),
  DATA_SCHEMA_ERROR: entry(
    'finding',
    'error',
    "A claimed data file's document failed the collection's dataSchema, or the schema (or a $ref in its closure) failed to load or compile.",
    'Make the file conform, or fix the schema the message names.',
    'data_schema_error',
  ),
  DATA_SCHEMA_UNVALIDATED: entry(
    'finding',
    'error',
    'A claimed data file has no value to validate against the collection dataSchema, so it was not checked. Never a pass.',
    unvalidatedFix(),
    'data_schema_unvalidated',
  ),
  FRONTMATTER_LINK_BROKEN: entry(
    'finding',
    'error',
    'A frontmatter URI reference points to a non-existent file.',
    'Fix the reference path.',
    'frontmatter_link_broken',
  ),
  FRONTMATTER_ANCHOR_MISSING: entry(
    'finding',
    'error',
    'A frontmatter URI reference points to a missing anchor.',
    'Fix the fragment.',
    'frontmatter_anchor_missing',
  ),
  FRONTMATTER_LINK_TO_GITIGNORED: entry(
    'finding',
    'error',
    'A frontmatter URI reference leads to a gitignored file.',
    'Reference a file git tracks.',
    'frontmatter_link_to_gitignored',
  ),
  FRONTMATTER_UNKNOWN_LINK: entry(
    'finding',
    'warning',
    'A frontmatter URI reference could not be classified.',
    'Use a recognized reference form.',
    'frontmatter_unknown_link',
  ),
  EXTERNAL_URL_DEAD: entry(
    'finding',
    'warning',
    'A server answered for an external URL with a status that does not count as a working link.',
    'Read the status in the message. 404 or 410: fix or remove the link. 401 or 403: the page needs a login or refuses automated requests, so open it by hand; then add a `resources.linkAuth` provider for the host, or waive the link with `validation.allow`. 429, or a 5xx other than 501: the server was busy or failing, so run again later. Any other status: open the link, and if the page is right, waive the link with `validation.allow`. When a page that was reported works again, run once with `--no-cache`, because most answers are cached for up to 24 hours. Or set `severity.EXTERNAL_URL_DEAD` to `ignore`.',
    'external_url_dead',
  ),
  EXTERNAL_URL_TIMEOUT: entry(
    'finding',
    'warning',
    'External URL request timed out.',
    'Run again, since a timeout is not cached; check that this machine can reach the host, through a proxy if your network needs one; or set `severity.EXTERNAL_URL_TIMEOUT` to `ignore` for known-slow hosts. The time limits are fixed.',
    'external_url_timeout',
  ),
  EXTERNAL_URL_ERROR: entry(
    'finding',
    'warning',
    'An external URL got no usable answer: a DNS, connection, TLS, proxy or redirect failure, or a link that is not a valid URL.',
    'Read the message: it names the cause. If the link is not a valid URL, correct it. For a request `not sent` because of a header, correct the headers or the token that the host\'s `resources.linkAuth` provider sends. For `proxy failed`, check the proxy settings (`HTTPS_PROXY`, `HTTP_PROXY`, `ALL_PROXY`, `NO_PROXY`). For anything else, check the name of the host, whether this machine can reach it, its certificate and where it redirects. Then run again, since a failure is not cached; or set `severity.EXTERNAL_URL_ERROR` to `ignore` if the host is meant to be unreachable from here.',
    'external_url_error',
  ),
  LINK_AUTH_DEAD: entry(
    'finding',
    'error',
    'Authenticated external link returned 404/410 from a host that gives honest 404s (notFoundMeaning: dead). Genuine link rot.',
    'Fix or remove the link; once the page is back, run once with `--no-cache`, because the answer is cached for up to 24 hours; or set severity.LINK_AUTH_DEAD to ignore if the path is expected to be transient.',
    'link_auth_dead',
  ),
  LINK_AUTH_DEAD_OR_UNAUTHORIZED: entry(
    'finding',
    'warning',
    'Authenticated external link returned 404 from a host that masks access-denied as 404 (notFoundMeaning: ambiguous, e.g. GitHub). The link is either rotted or inaccessible to the current identity — cannot tell which.',
    'Verify the URL by hand (or with a more-privileged token) to disambiguate; fix or remove if rotted; once access is fixed, run once with `--no-cache`, because the answer is cached for up to 24 hours; or set severity.LINK_AUTH_DEAD_OR_UNAUTHORIZED to ignore if cross-identity ambiguity is expected.',
    'link_auth_dead_or_unauthorized',
  ),
  LINK_AUTH_FORBIDDEN: entry(
    'finding',
    'warning',
    'Authenticated external link returned 403: the configured identity is authenticated but lacks access to that resource. Not link rot.',
    'Grant the identity access to the resource; switch to an identity that has access; once access is fixed, run once with `--no-cache`, because the answer is cached for up to 24 hours; or set severity.LINK_AUTH_FORBIDDEN to ignore if cross-identity inaccessibility is expected.',
    'link_auth_forbidden',
  ),
  LINK_AUTH_UNAUTHORIZED: entry(
    'finding',
    'warning',
    'Authenticated external link returned 401: the configured token is missing, expired, or invalid.',
    "Refresh the token (e.g. `gh auth login`, `az login`); check the `token` config in resources.linkAuth; or promote severity.LINK_AUTH_UNAUTHORIZED to error on strict CI lanes.",
    'link_auth_unauthorized',
  ),
  LINK_AUTH_UNVERIFIED: entry(
    'finding',
    'warning',
    'A provider in resources.linkAuth claims this host, but no token source resolved (none of the configured env/command sources produced a value), so no authenticated request was attempted.',
    "Configure a `token` source (env var or argv command); log in to the underlying CLI (e.g. `gh auth login`, `az login`); or set severity.LINK_AUTH_UNVERIFIED to ignore if running without auth is intentional.",
    'link_auth_unverified',
  ),
  // `error`, and its own code rather than LINK_AUTH_UNVERIFIED (whose remedy
  // is `ignore`, which would green a run over links nothing had fetched). A
  // provider that fails is a config defect on the
  // adopter's side of the line, which is what `error` is for. The statically
  // knowable defects (an uncompilable regex, an unknown transform, a template
  // naming an undeclared capture) never reach this code — `vat resources
  // validate` refuses the run for them at config load, exit 2 — so what carries
  // it is per-URL: a declared capture that did not participate in this match.
  LINK_AUTH_PROVIDER_ERROR: entry(
    'finding',
    'error',
    'A provider in resources.linkAuth claims this host but could not build the authenticated request for this URL — a template read a capture the matching rule did not produce, or a transform refused the value — so the link was neither authenticated nor checked anonymously.',
    "Fix the provider: make every capture the template reads mandatory in that rule's `when` (or give the rule a `to` that does not read it), then re-run. The message names the host, the template and the missing name.",
    'link_auth_provider_error',
  ),

  // Projection path — a path-scoped Claude rule nothing can trigger.
  // `info` because no inert-glob population has been observed yet, and
  // because an inert glob can be deliberate: docs/validation-rule-design.md,
  // "Worked case: CLAUDE_RULE_GLOB_INERT ships at info".
  CLAUDE_RULE_GLOB_INERT: entry(
    'finding',
    'info',
    'A path-scoped rules file under .claude/rules/ declares a paths: glob that matches no file VAT can see — tracked files, and untracked files git does not ignore — so no such file can load that rule. Reported per inert pattern, not per rule: a rule whose other patterns still match is reported only for the dead one. A ! pattern is reported when it excludes no file the rule would otherwise load, so it has no effect.',
    'First check whether the glob covers ignored or generated output that VAT cannot see (a glob whose only matches would sit inside an ignored directory it does not itself name, or files an ignore line names that have not been generated yet). If it does, keep it. Otherwise delete the dead glob, or correct it to the path it meant — VAT reports the pattern and never rewrites it. The usual causes are a directory renamed or moved out from under the pattern, a missing ** between segments, or a leading ./ (Claude Code never matches ./docs/**; write docs/**). If the glob is deliberately ahead of its files, or scopes ignored output, set resources.validation.severity.CLAUDE_RULE_GLOB_INERT to ignore.',
    'claude_rule_glob_inert',
  ),
  // Projection path — a rules file whose frontmatter did not parse, so its
  // `paths:` globs never reached `claude_rule_patterns` and CLAUDE_RULE_GLOB_INERT
  // is structurally blind to it. `warning`, not `info`: unlike an inert glob it
  // has no deliberate arm — YAML that does not parse is never what the author meant.
  // Not `error` like FRONTMATTER_INVALID_YAML, validate's parse check over the
  // same file: a new default-on rule ships at `warning` until a corpus says
  // otherwise (docs/validation-rule-design.md). The doc entry says so.
  CLAUDE_RULE_FRONTMATTER_INVALID: entry(
    'finding',
    'warning',
    'A rules file under .claude/rules/ has YAML frontmatter VAT could not read — it does not parse, or it parses to a sequence, a scalar or a typed value (!!set, !!omap, !!timestamp, !!binary) rather than a mapping — so VAT read no paths: from it: the rule is counted as if it had no paths: (a project-root rule at launch, a nested one on demand), and claude_rule_patterns holds no row for any glob it declares — which is why CLAUDE_RULE_GLOB_INERT cannot report them. What Claude Code does with such a file is not documented.',
    'Fix the YAML. The usual cause is a glob that starts with * left unquoted — YAML reads a leading * as an alias — so quote every paths: entry ("**/x/*.ts"); a value containing ": " needs quoting for the same reason. A block that is valid YAML but decodes to a sequence, a scalar or a typed value draws the same code: frontmatter has to be a mapping for paths: to exist at all. Set resources.validation.severity.CLAUDE_RULE_FRONTMATTER_INVALID to ignore to silence it.',
    'claude_rule_frontmatter_invalid',
  ),
  // Projection path — a `.claude/rules/` file or directory that is ITSELF a
  // symlink is realized at no path, so BOTH rule checks above are blind to it.
  // ⛔ ONE code and ONE severity across all four arms — the MESSAGE splits,
  // read from the condition row's code (EXTENT_SYMLINK_NOT_REALIZED /
  // EXTENT_SYMLINK_TARGET_OUTSIDE_ROOT / EXTENT_SYMLINK_TARGET_UNRESOLVED /
  // EXTENT_SYMLINK_TARGET_UNREADABLE), never
  // its prose: one concern, one severity entry, the same size of defect each
  // way. Not `error` (the link is legitimate), not `info` (VAT is not guessing).
  CLAUDE_RULE_LINK_UNCHECKED: entry(
    'finding',
    'warning',
    'A .claude directory, a .claude/rules/ directory, or a file under one is itself a symbolic link. VAT realizes no link path, so the linked rule is in no claude_rule_patterns row and in no blobs row at that path — CLAUDE_RULE_GLOB_INERT cannot see its paths: globs and CLAUDE_RULE_FRONTMATTER_INVALID cannot see its frontmatter. Whether the rule is in force depends on where the link points, and the finding says which of four arms applies: Claude Code loads a rules file or directory reached through a link whose target stays inside the directory the session started in, skips one whose target resolves outside it, loads nothing through a link that resolves to nothing, and loads nothing on this host through a link this host could not resolve.',
    'For a target inside the project root the rule is in force and unchecked: replace the link with the file itself, or with an @ import of the shared file from a rules file that is not a link, if you want VAT to check its globs and frontmatter. For a target outside it the rule is in force nowhere, because Claude Code skips the link too — copy or vendor those rules into the repository, since sharing one rule set across repositories by symlink does not work. For a link that resolves to nothing no rule is loaded through it: point it at a file that exists or delete it. For a link this host could not resolve, fix the permission or the share rather than deleting it. Keep the link and set resources.validation.severity.CLAUDE_RULE_LINK_UNCHECKED to ignore to accept the blind spot.',
    'claude_rule_link_unchecked',
  ),

  // Projection path — a `resources.extractors.data.include` glob that routes
  // nothing. It used to refuse every `data__*` statement (CONFIG_INVALID); an
  // adopter's fixture tree, built for one check, lacked a file another check's
  // glob routes, and the refusal made the whole tree unqueryable. `warning`: the
  // glob is the adopter's own declaration, so a match of nothing is dominantly a
  // typo or a moved file, but the rest of the routing still answers.
  DATA_INCLUDE_GLOB_INERT: entry(
    'finding',
    'warning',
    'A resources.extractors.data.include glob matches no .json, .jsonc, .yaml, .yml, .jsonl or .ndjson file in the run (outside **/node_modules/**), so it routes nothing: a data__* statement about a file it was meant to route answers zero rows. The other routed files still answer. Named even when the defaults route other files.',
    'Fix the glob: an include routes by extension, so a file with another extension belongs under jsonc instead. If the glob is expected to match nothing, set allowEmpty: true on resources.extractors.data (which also excuses a block that routes nothing), or set resources.validation.severity.DATA_INCLUDE_GLOB_INERT to ignore.',
    'data_include_glob_inert',
  ),

  // The same slip for a map an adopter wrote. A code of its own, so silencing one
  // for `data` says nothing about maps.
  MAP_GLOB_INERT: entry(
    'finding',
    'warning',
    'A glob of a map in resources.maps, or of resources.unmapped, matches no git-content file outside **/node_modules/**. For a map it is reported when another of its include globs matches; a map no file reaches at all breaks the checks that reach it instead. Reported only for maps the run reaches, and for resources.unmapped when it reaches any.',
    'Fix or remove the glob. If the map may get no file, set allowEmpty: true on it, or set resources.validation.severity.MAP_GLOB_INERT to ignore.',
    'map_glob_inert',
  ),

  // The glob finds files and the module takes none of them: `*.tsx` over `input.kinds: ['ts']`. A code of
  // its own, since the config and the module disagree here, and no file moved.
  MAP_GLOB_KIND_MISMATCH: entry(
    'finding',
    'warning',
    'An include glob of a map in resources.maps matches files, and the input.kinds of the map\'s module take none of them, so the map skips them all. A glob the map takes any file of is not reported, however many others it skips; a map that takes no file at all breaks the checks that reach it instead. Reported only for maps the run reaches.',
    'Add the kinds the message names to input.kinds in the module, or take those files out of the map: fix the glob, or name them under exclude. To accept it, set resources.validation.severity.MAP_GLOB_KIND_MISMATCH to ignore.',
    'map_glob_kind_mismatch',
  ),

  // Found from config alone, so one whose module is broken still warns.
  MAP_UNUSED: entry(
    'finding',
    'warning',
    'No declared check names a table of this map or reduce, nor of a reduce that reads one, so vat resources check and vat validate never run it.',
    'Name one of its tables in a check, or remove it. If only vat resources query uses it, set resources.validation.severity.MAP_UNUSED to ignore, which silences it for every map and reduce.',
    'map_unused',
  ),

  // A collection with `dataSchema` whose `include` globs claim no data file in
  // the run's population: the schema validates nothing.
  DATA_SCHEMA_INERT: entry(
    'finding',
    'warning',
    'A collection with dataSchema claims no data file in the run: its include globs match no .json, .jsonc, .yaml, .yml, .jsonl, .ndjson or .npmrc file inside the project and outside resources.exclude, so the schema validates nothing.',
    "Correct the collection's include/exclude, or remove dataSchema.",
    'data_schema_inert',
  ),

  // Projection path — a file of a named credentials kind (`.netrc`, `.env` and the
  // rest) a data glob matched and the built-in rule refused, so its secrets
  // never reach the projection store CI caches. `warning`: the rule decided and
  // the run goes on, but a check reading that file answers zero rows, and the
  // author must learn why.
  DATA_CREDENTIAL_FILE_NOT_ROUTED: entry(
    'finding',
    'warning',
    'A resources.extractors.data glob, or a collection dataSchema claim, matches a file of a named credentials kind (the closed list in docs/validation-codes.md: .netrc, .env, .docker/config.json, a GitHub CLI hosts file, cloud and registry credentials, a file under .ssh, a service-account or client-secret JSON, and the like), and the data instance never stores one, whatever glob matches it: its rows would live in the projection store under the cache root, which CI caches. The rule is built in. A data__* statement about the file answers zero rows. The list is not a guarantee: a secret in a file under any other name is routed like any ordinary file. An .npmrc and a .yarnrc.yml are not refused: each is read through a key allowlist that drops every auth key.',
    'Read the setting from a file that holds no secret. To silence the warning for one path, route it away with resources.extractors.data.exclude, or waive it with resources.validation.allow.DATA_CREDENTIAL_FILE_NOT_ROUTED. Names such as auth.json and credentials.json match at any depth, so an unrelated file (an i18n locales/en/auth.json) is refused too and neither allow nor exclude routes it: rename the file to read it as data.',
    'data_credential_file_not_routed',
  ),

  // The `ts` twin: no glob names a script, its extension does. `warning` for the same reason:
  // a check that bans an import passes over a file nobody read.
  TS_CREDENTIAL_FILE_NOT_ROUTED: entry(
    'finding',
    'warning',
    'A script (.ts, .js and the like) is on the credentials list (DATA_CREDENTIAL_FILE_NOT_ROUTED), such as .env.js or a script in a .ssh folder, so the ts instance never reads it. The rule is built in. A ts__* or ts_imports statement answers zero rows about the file, and the imports it makes are not followed.',
    'Rename the script if it holds no secret. To silence the warning for one path, route it away with resources.extractors.ts.exclude, or waive it with resources.validation.allow.TS_CREDENTIAL_FILE_NOT_ROUTED.',
    'ts_credential_file_not_routed',
  ),

  // `warning`: the document is counted as examined, and an author who relied on the check must learn it said nothing.
  DOCUMENT_WITHHELD: entry(
    'finding',
    'warning',
    'A Markdown or HTML document is on the credentials list (DATA_CREDENTIAL_FILE_NOT_ROUTED), such as .env.md or a document in a .ssh folder, so nothing in it was read: not its links, its frontmatter or its markup.',
    'Rename the document, or move it out of the folder that lists it, if it holds no secret. Otherwise leave it out with resources.exclude, or waive it with resources.validation.allow.DOCUMENT_WITHHELD (of a document a skill links, with validation.allow in the config of the skill).',
    'document_withheld',
  ),

  // ---------------------------------------------------------------------------
  // Refusal codes — the run could not do its job. A report's `error.code` is
  // always one of these, and none is a `validation.severity` / `allow` key.
  // ---------------------------------------------------------------------------
  USAGE_INVALID: entry(
    'refusal',
    'error',
    'The command line could not be acted on: a missing or conflicting argument, an unknown option value, or a path argument that names nothing.',
    'Correct the invocation; the message names the argument, and --help on the verb lists what it accepts.',
    'usage_invalid',
  ),
  CONFIG_INVALID: entry(
    'refusal',
    'error',
    'The project configuration could not be used: vibe-agent-toolkit.config.yaml is missing where the verb needs one, does not parse, or fails its schema.',
    'Fix the config file at the path the message names; the message carries the schema error. Run the verb from inside the project it configures.',
    'config_invalid',
  ),
  INPUT_UNREADABLE: entry(
    'refusal',
    'error',
    'An input the command must read to answer at all could not be read — absent, refused by permissions, or not the kind of thing the verb expected.',
    'Make the named input readable, or point the command at the right one.',
    'input_unreadable',
  ),
  BACKEND_UNAVAILABLE: entry(
    'refusal',
    'error',
    'A local backend the command depends on (an optional package, a vector store, a database file, a binary on PATH) is not installed or could not be opened.',
    'Install or start the named backend; the message says which one and how.',
    'backend_unavailable',
  ),
  EXTERNAL_API_FAILED: entry(
    'refusal',
    'error',
    'A remote API the command calls failed or refused the request — a network error, an authentication failure, or a non-success response.',
    "Check credentials and connectivity for the named service, then re-run. The message carries the service's own error.",
    'external_api_failed',
  ),
  NOT_IMPLEMENTED: entry(
    'refusal',
    'error',
    'The command was asked for a mode, target or format VAT does not implement.',
    'Choose a supported alternative; the message lists what is supported.',
    'not_implemented',
  ),
  RUN_INCOMPLETE: entry(
    'refusal',
    'error',
    'The run started and stopped before it finished — a phase failed, a population was interrupted, or a unit of work threw. The report carries whatever did finish.',
    'Fix the unit the message names as having stopped the run. The findings already in the report are real and stand on their own.',
    'run_incomplete',
  ),
  INTERNAL_ERROR: entry(
    'refusal',
    'error',
    'VAT failed in a way it did not anticipate — a defect in VAT, not in the project.',
    'Re-run with --debug for the stack and report it as a VAT bug.',
    'internal_error',
  ),
  // 🔑 A DECLARED CHECK COULD NOT RUN — a run-integrity report. Its own code,
  // never `CUSTOM:<name>`, so `severity: { 'CUSTOM:foo': 'ignore' }` cannot also
  // silence "foo could not run". That code is NOT overridable at all:
  // `ValidationConfigSchema` refuses every refusal-kind code as a `severity` or
  // `allow` key, because a run whose assertions did not execute has no
  // legitimate `ignore`. Downgrade the CHECK all you like; you cannot downgrade
  // the news that it stopped checking.
  //
  // It is also the ONE code every gate uses for "this run checked nothing, so
  // its green means nothing" — a scan over zero files, a budget over no matched
  // path, a marketplace walk that found fewer than the declared local plugins, a
  // verify phase over zero built bundles. One code, because it is one claim and
  // needs one non-overridability; see `run-integrity.ts` in the CLI. It is the
  // generic refusal-AS-FINDING: published at `error` in `findings` (exit 1) when
  // the run itself completed.
  RESOURCE_CHECK_BROKEN: entry(
    'refusal',
    'error',
    "A declared check could not run, or a gate examined nothing (a scan over zero files, a budget over no matched path, a verify over zero bundles) — the run's green would mean nothing.",
    'Fix the check or the population the message names. This code cannot be downgraded or waived, by design.',
    'resource_check_broken',
  ),
  // A `vat resources check` check that DECLARED its denominator (`examined:`)
  // and counted zero. Its own code rather than `RESOURCE_CHECK_BROKEN` because
  // it is a different claim about a check that ran fine: the statement worked
  // and asserted over nothing. A consumer judging "a rule that examined nothing
  // never passes" per check keys on it, and the check's name is in the message.
  // A refusal, so it is unsilenceable exactly as `RESOURCE_CHECK_BROKEN` is —
  // the legitimate-zero escape is the check's own `allowEmpty: true`, which
  // stays visible in every report, never a config override nobody reads.
  RESOURCE_CHECK_EXAMINED_NOTHING: entry(
    'refusal',
    'error',
    'A check that declares what it examined (`examined:`) counted zero rows, so its pass asserts nothing.',
    'Fix the `examined` statement or the population it reads; if zero is a legitimate answer for this check, declare `allowEmpty: true` on it. This code cannot be downgraded or waived.',
    'resource_check_examined_nothing',
  ),
  // `vat ard emit` publishes these two as error-severity FINDINGS (exit 1): VAT
  // read the project and its own rules produced no manifest, so the PROJECT is
  // the subject and editing config fixes it. Registered here so the command has
  // no private code vocabulary.
  ARD_NOT_CONFIGURED: entry(
    'refusal',
    'error',
    'The project was read and declares no ard: block, so no ARD manifest was built.',
    'Add an ard: block to vibe-agent-toolkit.config.yaml declaring the surfaces to advertise, or do not run vat ard emit for this project.',
    'ard_not_configured',
  ),
  ARD_DERIVATION_FAILED: entry(
    'refusal',
    'error',
    'A surface declared under ard: could not be derived into a conformant ARD entry, so no manifest was written.',
    'Fix the declared surface the message names so it derives a conformant entry.',
    'ard_derivation_failed',
  ),
} as const satisfies Record<string, CodeRegistryEntry>;

export type IssueCode = keyof typeof CODE_REGISTRY;

export const IssueCodeSchema = z.enum(
  Object.keys(CODE_REGISTRY) as [IssueCode, ...IssueCode[]],
);

type CodesOfKind<K extends CodeKind> = {
  [C in IssueCode]: (typeof CODE_REGISTRY)[C]['kind'] extends K ? C : never;
}[IssueCode];

/** A registered code saying the run could not do its job — the only space `error.code` is drawn from. */
export type RefusalCode = CodesOfKind<'refusal'>;

/** A registered code about the thing examined — the only space `validation.severity` / `allow` keys are drawn from. */
export type FindingCode = CodesOfKind<'finding'>;

/**
 * The registry's codes of one kind, in registry order.
 *
 * @param kind - Which kind
 * @returns A non-empty tuple, as `z.enum` requires
 */
function codesOfKind<K extends CodeKind>(kind: K): [CodesOfKind<K>, ...CodesOfKind<K>[]] {
  return IssueCodeSchema.options.filter((code) => CODE_REGISTRY[code].kind === kind) as [
    CodesOfKind<K>,
    ...CodesOfKind<K>[],
  ];
}

export const RefusalCodeSchema = z.enum(codesOfKind('refusal'));

/** Every refusal code, derived from the registry by kind — never a hand-kept list. */
export const REFUSAL_CODES: readonly RefusalCode[] = RefusalCodeSchema.options;

export const FindingCodeSchema = z.enum(codesOfKind('finding'));

/**
 * Codes the verify-time consistency check emits (`vat verify`, module
 * `consistency-check.ts` in the CLI): config.yaml discovery cross-referenced
 * against `package.json` `vat.skills` and the plugin assignments.
 *
 * Deliberately NOT `CODE_REGISTRY` entries, for the reason every lane-owned
 * code in {@link NonOverridableCode} is not: nothing reads an override for them.
 */
export const CONSISTENCY_CODES = [
  'CONFIG_REFERENCES_UNKNOWN_SKILL',
  'PUBLISHED_SKILL_NOT_IN_PACKAGE_JSON',
  'PACKAGE_JSON_LISTS_UNKNOWN_SKILL',
  'UNPUBLISHED_SKILL_IN_PACKAGE_JSON',
  'PUBLISHED_SKILL_NOT_IN_PLUGIN',
  'PLUGIN_REFERENCES_UNKNOWN_SKILL',
  'SKILL_UNPUBLISHED',
  'VENDORED_LICENSING_MISSING',
] as const;

export type ConsistencyCode = (typeof CONSISTENCY_CODES)[number];

/**
 * Codes outside the overridable framework — structural reports, always
 * emitted at info and never blocking. Every member has an emit site; a member
 * nothing emits is deleted, not kept "for later" (three inventory codes were).
 */
export type InfoCode =
  | 'SKILL_IMPLICIT_REFERENCE'
  | 'SKILL_UNREFERENCED_FILE';

/** Codes outside the overridable framework — structural prerequisites / errors that are not subject to severity overrides. */
export type NonOverridableCode =
  | 'SKILL_MISSING_FRONTMATTER'
  | 'SKILL_MISSING_NAME'
  | 'SKILL_MISSING_DESCRIPTION'
  | 'SKILL_NAME_INVALID'
  | 'SKILL_DESCRIPTION_XML_TAGS'
  | 'SKILL_DESCRIPTION_TOO_LONG'
  | 'SKILL_DESCRIPTION_EMPTY'
  | 'SKILL_MISCONFIGURED_LOCATION'
  | 'LINK_INTEGRITY_BROKEN'
  // FILENAME_COLLISION is NOT here: it has a CODE_REGISTRY entry, so `finalize()`
  // resolves its severity and a NonOverridable claim would be false.
  | 'DUPLICATE_FILES_DEST'
  | 'PLUGIN_MISSING_MANIFEST'
  | 'PLUGIN_INVALID_JSON'
  | 'PLUGIN_INVALID_SCHEMA'
  | 'PLUGIN_MISSING_VERSION'
  | 'MARKETPLACE_MISSING_MANIFEST'
  | 'MARKETPLACE_INVALID_JSON'
  | 'MARKETPLACE_INVALID_SCHEMA'
  | 'MARKETPLACE_MISSING_LICENSE'
  | 'MARKETPLACE_MISSING_README'
  | 'MARKETPLACE_MISSING_CHANGELOG'
  | 'REGISTRY_MISSING_FILE'
  | 'REGISTRY_INVALID_JSON'
  | 'REGISTRY_INVALID_SCHEMA'
  | 'UNKNOWN_FORMAT'
  | 'SKILL_TOO_LONG'
  // Lane-owned findings: the verb that emits each fixes its severity and reads no
  // `validation.severity`, so a registry entry would let the config accept an inert
  // key — the declared-but-inert shape this registry exists to prevent. Each is
  // documented in docs/validation-codes.md, "Codes outside the overridable
  // framework", which `test/docs/emitted-codes-documented.test.ts` holds to the emit sites.
  // `vat skills build`
  | 'SKILL_BUILD_TARGET_NOT_BUILDABLE'
  | 'SKILL_PACKAGING_FAILED'
  // `vat skills package` (not PACKAGED_SIZE_EXCEEDS_API_LIMIT, the Skills API warning)
  | 'SKILL_PACKAGE_TOO_LARGE'
  // `vat verify`, files-config-dests phase
  | 'FILES_CONFIG_DEST_MISSING'
  // `vat skill test run` (`warning` under `--allow-eval-failure`, a flag, not config)
  | 'SKILL_TEST_EVAL_FAILED'
  // `vat doctor`
  | 'DOCTOR_CHECK_FAILED'
  | 'DOCTOR_CHECK_WARNED'
  // `vat rag index`
  | 'RAG_DOCUMENT_INDEX_FAILED'
  | 'RAG_CHUNKING_CONFIG_ADJUSTED'
  | 'RAG_METADATA_NOT_STORED'
  | 'RAG_DOCUMENT_WITHHELD'
  // `vat corpus scan`
  | 'CORPUS_ENTRY_INCOMPLETE'
  // `vat claude plugin uninstall`
  | 'PLUGIN_UNINSTALL_INCOMPLETE'
  | 'PLUGIN_NOT_INSTALLED_BY_VAT'
  // `vat claude plugin uninstall`, and `vat claude plugin install`'s vat.replaces uninstall
  | 'PLUGIN_KEPT_SIBLING_UNEXAMINED'
  // Any verb's refusal whose failure path left a temporary or staged entry behind
  | 'TREE_CLEANUP_INCOMPLETE'
  // `vat audit settings`
  | 'SETTINGS_FILE_INVALID'
  | 'SETTINGS_TYPE_AMBIGUOUS'
  | 'SETTINGS_PATH_DEPRECATED'
  | 'SETTINGS_RULE_SHADOWED'
  | 'SETTINGS_MARKETPLACE_TOKEN_MISSING'
  // `vat audit --compat` / `--settings`
  | 'SETTINGS_POLICY_CONFLICT'
  | 'COMPAT_NOT_CHECKED'
  // `vat resources check` / `vat resources query` (and `vat validate`'s checks phase): a file the
  // `data` instance routed has no rows this run. One code for every pair code (`DATA_PARSE_ERROR`,
  // `BLOB_NOT_TEXT`, ...), which the message names: the pair codes are `data__routes.code` values,
  // not findings. Not a `validation.severity` key, so the escape is the visible `exclude`.
  | 'DATA_FILE_NO_ROWS'
  // The same, for a file the `ts` instance routed (`TS_PARSE_ERROR`, `BLOB_NOT_TEXT`, ... are
  // `ts__routes.code` values); the escape is `resources.extractors.ts.exclude`.
  | 'TS_FILE_NO_ROWS'
  // The same, for the maps in `resources.maps`: one per file and code, naming every map it stopped
  // (`MAP_FAILED`, `MAP_CREDENTIAL_FILE`, ... are `<map>__routes.code` values); the escapes are a
  // map's own `exclude` and `resources.unmapped`.
  | 'MAP_FILE_NO_ROWS';
