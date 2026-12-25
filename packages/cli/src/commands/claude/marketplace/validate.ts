/**
 * `vat claude marketplace validate [path]` — strict marketplace validation.
 *
 * Validates a marketplace directory with strict requirements:
 * - .claude-plugin/marketplace.json must exist and be valid
 * - Each plugin must have valid plugin.json with version (error, not warning)
 * - A plugin's hooks/hooks.json and .mcp.json must be JSON that Claude loads (error)
 * - LICENSE file must exist (error)
 * - README.md should exist (warning)
 * - CHANGELOG.md should exist (warning)
 *
 * Publishes the `Report<T>` envelope (`validate-schema.ts`): every finding flat
 * with its `location` relative to `data.root`, one `data.plugins` row per
 * declared local plugin walked.
 */

import type { Dirent } from 'node:fs';

import {
  materializeIssue,
  validateMarketplace,
  validateSkill,
  type ValidationResult,
} from '@vibe-agent-toolkit/agent-skills';
import { SHIPPED_JSON_FILES, shippedJsonErrors, validatePlugin } from '@vibe-agent-toolkit/claude-marketplace';
import {
  anchoredAt,
  buildReport,
  exitCodeForReport,
  summarizeIssues,
  toFindings,
  type Report,
  type Severity,
  type ValidationConfig,
  resolveFindings,
  type ValidationIssue,
} from '@vibe-agent-toolkit/schema';
import { everywhere, forEachInOrder, fsFaultOf, isPathAbsentError, issueLocation, isVatError, mapInOrder, PathEscapesRootError, relativeEscapesRoot, safePath, toForwardSlash, toForwardSlashAnyPlatform, appendAll } from '@vibe-agent-toolkit/utils';
import { followedKindSync, pathPresent, normalizePath, findProjectRoot, direntKindFollowingSync, isLinkChainRefusedError, readdirSync } from '@vibe-agent-toolkit/utils/io';
import { Command } from 'commander';

import { refusalCodeOf } from '../../../utils/command-refusal.js';
import { ConfigLoadError, loadConfig, loadConfigCached } from '../../../utils/config-loader.js';
import { NOTHING_FINISHED, refusalReport, writeDocument } from '../../../utils/document-writer.js';
import { reportFindings } from '../../../utils/issue-rendering.js';
import { createLogger } from '../../../utils/logger.js';
import { assertReadableDirectoryArgument } from '../../../utils/project-root-policy.js';
import { relativizePath } from '../../../utils/relativize-paths.js';
import { runIntegrityFinding } from '../../../utils/run-integrity.js';
import { inventoryRowIssue } from '../../audit/inventory-findings.js';
import type { PhaseOutcome } from '../../phase-utils.js';

import type { MarketplaceValidateData, MarketplaceValidateReport } from './validate-schema.js';

/** `vat claude marketplace validate` offers no `--strict`: warnings never fail it. */
const GATE = { strict: false } as const;

interface MarketplaceValidateOptions {
  debug?: boolean;
  /** Print every finding in full on stderr. The published document is the same either way. */
  verbose?: boolean;
}

/**
 * Check for required/recommended files in the marketplace root.
 */
function checkMarketplaceFiles(marketplacePath: string): ValidationIssue[] {
  const issues: ValidationIssue[] = [];

  const fileChecks: Array<{ file: string; code: string; severity: Severity; verb: string }> = [
    { file: 'LICENSE', code: 'MARKETPLACE_MISSING_LICENSE', severity: 'error', verb: 'required for distribution' },
    { file: 'README.md', code: 'MARKETPLACE_MISSING_README', severity: 'warning', verb: 'recommended for documentation' },
    { file: 'CHANGELOG.md', code: 'MARKETPLACE_MISSING_CHANGELOG', severity: 'warning', verb: 'recommended for tracking changes' },
  ];

  for (const check of fileChecks) {
    // A probe the OS refuses is the marketplace's source fault, never "missing".
    if (!pathPresent(safePath.join(marketplacePath, check.file), { follow: marketplacePath }, everywhere('source'), 'probe')) {
      issues.push({
        severity: check.severity,
        code: check.code as ValidationIssue['code'],
        ...anchoredAt(`Marketplace is missing a ${check.file} — ${check.verb}`, issueLocation(safePath.join(marketplacePath, check.file), marketplacePath)),
        fix: `Add a ${check.file} to the marketplace root directory`,
      });
    }
  }

  return issues;
}

/**
 * The boundary of what this command may read, applied to every path the walk
 * opens below a contained plugin — not only to the declared `source`.
 *
 * 🚨 **Containment used to stop at the `source`.** Inside a contained plugin,
 * `skills/` was `readdir`ed through a directory link, a `SKILL.md` parsed
 * through a file link, and `.claude-plugin/plugin.json` read through one — each
 * pointing OUT of the root — and the outside file's findings were published at
 * a root-relative location whose real file is not under the root. A
 * marketplace checkout is the untrusted input (git carries symlinks), so the
 * class the source lane closed was open one level down, while the help text
 * and the refusal message promised the absolute.
 *
 * Same predicate as {@link containedPluginDir}: real path against the root's
 * own real path, so a link INSIDE the root is followed (the link is not the
 * offence, leaving the root is) and one that leaves it is recorded by its
 * root-relative spelling in `refused` and never opened. The record is what the
 * document publishes and what the builder turns into the run-integrity
 * refusal: a path the run would not read is a plugin the run did not finish
 * validating, and silence there is the reassuring failure.
 */
class WalkBoundary {
  readonly refused: string[] = [];
  /** Root-relative paths inside a validated plugin the OS would not let the walk read. */
  readonly unread: string[] = [];

  constructor(
    private readonly marketplacePath: string,
    private readonly realRoot: string,
  ) {}

  /**
   * May the walk open `abs`? `true` when its real path sits under the root.
   * `false` records the refusal by name and is final for that path: nothing
   * beneath it is visited either, because nothing beneath it was read.
   */
  contains(abs: string): boolean {
    if (this.resolvesInside(abs)) return true;
    this.refused.push(issueLocation(abs, this.marketplacePath));
    return false;
  }

  /**
   * Whether `abs`'s real path — its links read beneath the root first — sits under the root. A
   * chain through a network or device path leaves the root by definition, and is never handed to
   * the kernel: it is outside.
   */
  private resolvesInside(abs: string): boolean {
    try {
      return !relativeEscapesRoot(safePath.relative(this.realRoot, toForwardSlash(normalizePath(abs, { within: this.marketplacePath }))));
    } catch (error) {
      if (!isLinkChainRefusedError(error)) throw error;
      return false;
    }
  }

  /**
   * Record `abs` as a path the OS refused to let the walk read, and return its
   * `SCAN_PATH_UNREADABLE` warning. The record, not the warning, is what the
   * builder turns into the run-integrity refusal: a severity override may
   * silence the warning, never the fact that nothing behind the path was read.
   * Anything that is not a filesystem refusal is a defect and is rethrown.
   */
  unreadable(abs: string, error: unknown): ValidationIssue {
    const fault = fsFaultOf(error);
    if (fault === undefined) throw error;
    const location = this.notRead(abs);
    return materializeIssue('SCAN_PATH_UNREADABLE', { location, detail: `${location}: read refused with ${fault.errno}` });
  }

  /** Record `abs` as {@link unreadable} does, for a refusal its reader has already made a finding of. */
  notRead(abs: string): string {
    const location = issueLocation(abs, this.marketplacePath);
    this.unread.push(location);
    return location;
  }
}

/**
 * Validate all SKILL.md files within a plugin's skills/ directory.
 *
 * Every path opened here — `skills/`, each skill directory, each `SKILL.md` —
 * is checked against `boundary` first, so a link out of the root at any of
 * the three depths is refused by name rather than read. A skill directory is
 * recognised by what it RESOLVES to (a link to an in-root directory is a
 * skill directory; `Dirent.isDirectory()` said no to every link and skipped
 * the skill silently), which is the same by-real-path rule the source gets.
 */
async function validatePluginSkills(
  pluginDir: string,
  marketplacePath: string,
  boundary: WalkBoundary,
  validation: ValidationConfig | undefined,
): Promise<ValidationIssue[]> {
  const skillsDir = safePath.join(pluginDir, 'skills');
  // Containment first: it reads the chain, so a link out (a network one included) is refused by
  // name before anything follows it; an absent `skills/` is inside and then not present.
  if (!boundary.contains(skillsDir)) return [];

  let skillEntries: Dirent[];
  try {
    if (!pathPresent(skillsDir, { follow: marketplacePath }, everywhere('source'), 'probe')) return [];
    skillEntries = readdirSync(skillsDir, { withFileTypes: true });
  } catch (error) {
    return resolveFindings([boundary.unreadable(skillsDir, error)], validation ?? {});
  }

  // In order: `boundary` records refused and unread paths in the order the run names them.
  const perSkill = await mapInOrder(skillEntries, (skillEntry) =>
    validateOneSkill(safePath.join(skillsDir, skillEntry.name), marketplacePath, boundary, validation));
  return perSkill.flat();
}

/**
 * Validate one entry of a plugin's `skills/`: nothing when it is not a skill
 * directory holding a SKILL.md under the root. A skill the OS will not let the
 * run stat or read is one this gate did not check — named through `boundary`
 * and refused by the builder, never a crash (it was INTERNAL_ERROR, exit 2).
 */
async function validateOneSkill(
  skillDir: string,
  marketplacePath: string,
  boundary: WalkBoundary,
  validation: ValidationConfig | undefined,
): Promise<ValidationIssue[]> {
  const refusedAt = (path: string, error: unknown): ValidationIssue[] =>
    resolveFindings([boundary.unreadable(path, error)], validation ?? {});
  // Containment before every followed probe: `contains` reads the chain and refuses a link out
  // (a network one included) by name, so the probe after it only ever follows a chain in the root.
  try {
    if (!boundary.contains(skillDir) || !isDirectory(skillDir, marketplacePath)) return [];
  } catch (error) {
    return refusedAt(skillDir, error);
  }
  const skillMdPath = safePath.join(skillDir, 'SKILL.md');
  try {
    if (!boundary.contains(skillMdPath) || !pathPresent(skillMdPath, { follow: marketplacePath }, everywhere('source'), 'probe')) return [];
    // Severity only (no `allow`), resolved here so a default-`ignore` code can still be raised.
    const severity = validation?.severity === undefined ? {} : { severity: validation.severity };
    const skillResult = await validateSkill({
      skillPath: skillMdPath,
      run: undefined,
      rootDir: skillDir,
      locationRoot: marketplacePath,
      validation: severity,
      resourcesValidation: projectResourcesValidation(marketplacePath),
      side: 'source',
      unreadable: 'refuse',
    });
    return skillResult.issues;
  } catch (error) {
    return refusedAt(skillMdPath, error);
  }
}

/**
 * The governing project's `resources.validation` — what a file the parse worker refused is
 * resolved under. `{}` when no config governs the marketplace, or when it cannot be loaded: the
 * same lenient ruling as {@link resolveProjectValidationConfig}, which already logged why.
 */
function projectResourcesValidation(marketplacePath: string): ValidationConfig {
  const projectRoot = findProjectRoot(marketplacePath);
  if (projectRoot === null) return {};
  try {
    return loadConfigCached(projectRoot, 'source')?.resources?.validation ?? {};
  } catch (error) {
    // A broken config, reported once by resolveProjectValidationConfig's own load of it.
    if (error instanceof ConfigLoadError) return {};
    throw error;
  }
}

/** One manifest entry with a relative-path `source`, as the manifest wrote it. */
export interface LocalPluginSource {
  name: string;
  source: string;
}

/** One declared local plugin the run validated, keyed by the entry it satisfies. */
export interface LocalPluginResult extends LocalPluginSource {
  result: ValidationResult;
  /**
   * `false` when the plugin's manifest was refused (it resolves outside the
   * marketplace root) and never opened. REQUIRED: the library `status` of an
   * unread plugin is `ok` over an empty issue list, so without this bit the
   * row would read as a clean plugin — see {@link validateContainedPlugin}.
   */
  manifestRead: boolean;
}

/**
 * Whether `dir` is a directory. `false` for a file and for nothing — both are
 * "no plugin directory here". A path the process cannot stat is NOT: a
 * declared source the OS refuses used to be reported as one that does not
 * resolve, sending the reader to create a directory that is there. The refusal
 * propagates and the command refuses the run by errno, like every other verb.
 */
function isDirectory(dir: string, within: string): boolean {
  try {
    return followedKindSync(dir, within) === 'directory';
  } catch (error) {
    if (isPathAbsentError(error)) return false;
    throw error;
  }
}

/**
 * The directory a declared `source` names, as the two paths the run needs —
 * or `undefined` when it names nothing this command may enter.
 *
 * 🚨 **This used to be `safePath.resolve(root, source)` + `isDirectory`, and
 * that walked `/etc`.** `marketplace.json` is attacker-reachable content — it
 * is the thing being audited — and every string `source` was resolved and
 * ENTERED. The document then published `../../../../etc/…` locations, breaking
 * the "every location is relative to root" contract the help text claims.
 *
 * Containment is decided by REAL path, in two steps:
 *
 * 1. `joinUnderRoot` refuses lexically: an absolute source (POSIX root, drive
 *    letter) or a `..` that climbs above the root. The source is
 *    forward-slashed FIRST, because on POSIX `plugins\..\..\x` is one segment
 *    to `path.resolve` — it resolved to a name containing backslashes, and the
 *    same string walks out of the root on Windows. That also fixes the LOW:
 *    `.\plugins\x` resolved to `<root>/./plugins/x`, which `statSync` accepts
 *    but which is not the string `undeclared` builds for the same directory,
 *    so one plugin was published as both validated and undeclared.
 * 2. `realpath` refuses what only the filesystem knows: a symlink inside the
 *    root pointing out is outside. The check is against the root's OWN real
 *    path, so a root reached through a symlink (macOS `/var` → `/private/var`)
 *    does not read as escaping itself.
 *
 * The schema refuses step 1's cases at the manifest before this runs, so here
 * step 1 is the belt to that suspender. The consumer keeps it because the
 * schema is `.passthrough()` Postel's-Law tolerant by design and this is the
 * one place a wrong answer opens a directory.
 *
 * @returns `lexical` — the path as declared, resolved, which is what the
 *   validators are handed so findings read `plugins/s/…` as the manifest spells
 *   it; `real` — the identity, for "have I seen this directory?"
 */
function containedPluginDir(
  marketplacePath: string,
  realRoot: string,
  source: string,
): { lexical: string; real: string } | undefined {
  let lexical: string;
  try {
    lexical = safePath.joinUnderRoot(marketplacePath, toForwardSlashAnyPlatform(source));
  } catch (error) {
    // `joinUnderRoot` refuses an escape by design. Anything else (a
    // `TypeError` from a bad argument) is a bug.
    if (!isVatError(error, PathEscapesRootError.code)) throw error;
    return undefined;
  }
  let real: string;
  try {
    if (!isDirectory(lexical, marketplacePath)) return undefined;
    real = toForwardSlash(normalizePath(lexical, { within: marketplacePath }));
  } catch (error) {
    // A source whose link chain names a network or device path leaves the root by definition: it
    // names nothing this command may enter, and the builder refuses the run by name from its absence.
    if (!isLinkChainRefusedError(error)) throw error;
    return undefined;
  }
  return relativeEscapesRoot(safePath.relative(realRoot, real)) ? undefined : { lexical, real };
}

/**
 * Validate the plugins the manifest DECLARES with a local source.
 *
 * 🚨 **This walked `plugins/*` and shipped both defects that has.** The
 * denominator was a count of directories under `plugins/`, so a co-located
 * marketplace (`source: "./"` — the shape `detectResourceFormat` recognises on
 * purpose and `vat audit` recurses into) declared 1, walked 0, and was refused
 * at exit 1 on a code no override can lower; and a manifest declaring
 * `./plugins/a` over a `plugins/` holding only an undeclared `b` validated
 * "1 of 1" and passed with `a` never looked at. Each declared `source` is now
 * resolved against the marketplace root and THAT directory is validated — see
 * {@link containedPluginDir} for the containment the resolution enforces;
 * `extractClaudeMarketplaceInventory` (`vat inventory`/`vat audit`) applies
 * the same predicate on its side. A source that does not resolve to a directory INSIDE the root is
 * simply absent from the results; the builder derives the refusal from that
 * absence, so it lands on the document whatever this function's caller does.
 *
 * Directories under `plugins/` that no entry names come back as `undeclared`,
 * relative to the root: listed, not validated, not a failure. The manifest is
 * the marketplace's contract with its installer — Claude Code installs only
 * what `plugins[]` names — so an undeclared directory cannot ship and grading
 * it would grade something no consumer can receive; failing on it would turn a
 * publishing gate into a tree-hygiene gate. Naming it costs nothing and is what
 * lets a reader tell "the plugin you meant is under another name" from "it is
 * not there at all" when a declared source did not resolve.
 *
 * `validation` is the governing project's severity map (see
 * {@link resolveProjectValidationConfig}). It is applied to each plugin result
 * HERE rather than to the flat list at the end because the emitted document
 * publishes both: the envelope's `findings` and each `data.plugins[]` row's
 * `status` + `summary` tally the same findings. Resolving once, at the
 * producer, is what keeps them from disagreeing — a row counting a warning
 * the envelope suppressed, or a row `findings` over nothing published.
 */
async function validateDeclaredPlugins(
  marketplacePath: string,
  declared: readonly LocalPluginSource[],
  validation: ValidationConfig | undefined,
): Promise<{ pluginResults: LocalPluginResult[]; undeclared: string[]; refused: string[]; unread: string[]; issues: ValidationIssue[] }> {
  const pluginResults: LocalPluginResult[] = [];
  const issues: ValidationIssue[] = [];
  // Keyed by REAL path: one directory is validated once however many entries
  // name it, and the same key is what `undeclaredPluginDirs` compares against.
  const validatedByDir = new Map<string, ContainedPlugin>();
  // The marketplace root is the operator's own argument: its own `within`.
  const realRoot = toForwardSlash(normalizePath(marketplacePath, { within: marketplacePath }));
  const boundary = new WalkBoundary(marketplacePath, realRoot);

  // In order: `validatedByDir` dedupes a directory two entries name, which a
  // concurrent first visit would validate twice.
  await forEachInOrder(declared, async (entry) => {
    // A source that names nothing inside the root — nothing at all, a file,
    // an absolute path, a `..` climb, a symlink out — is simply absent from the
    // results, and the builder refuses the run by name from that absence.
    const dir = containedPluginDir(marketplacePath, realRoot, entry.source);
    if (dir === undefined) return;

    // Two entries, one directory: the directory's findings were collected
    // twice and COUNTED twice (`PLUGIN_MISSING_AUTHOR: 2` for one file). Each
    // entry still gets its row — the manifest declared two — but the file is
    // inspected once and its findings enter `issues` once.
    const seen = validatedByDir.get(dir.real);
    if (seen !== undefined) {
      pluginResults.push({ ...entry, ...seen });
      return;
    }

    const contained = await validateContainedPlugin(dir.lexical, marketplacePath, boundary, validation);
    validatedByDir.set(dir.real, contained);
    pluginResults.push({ ...entry, ...contained });
    appendAll(issues, contained.result.issues);

    appendAll(issues, await validatePluginSkills(dir.lexical, marketplacePath, boundary, validation));
  });

  return {
    pluginResults,
    undeclared: undeclaredPluginDirs(marketplacePath, new Set(validatedByDir.keys())),
    refused: boundary.refused,
    unread: boundary.unread,
    issues,
  };
}

/**
 * Validate one contained plugin directory — unless its manifest is a link out
 * of the root, in which case the manifest is refused by name and the plugin's
 * row says so instead of carrying findings about a file the run did not read.
 *
 * The row is published with `manifestRead: false` and nothing counted: the
 * error is the refusal the builder publishes once for the run, and a bare
 * `ok` row for a plugin whose manifest was never opened would be the
 * reassuring lie this whole boundary exists to refuse — `manifestRead` is
 * what tells the two apart. A manifest the OS will not read is the same
 * claim: the row is `manifestRead: false` and the builder names it in that refusal.
 */
async function validateContainedPlugin(
  pluginDir: string,
  marketplacePath: string,
  boundary: WalkBoundary,
  validation: ValidationConfig | undefined,
): Promise<ContainedPlugin> {
  const manifestPath = safePath.join(pluginDir, '.claude-plugin', 'plugin.json');
  // No presence probe: `contains` reads the chain, and an absent (or dangling) manifest is inside.
  if (!boundary.contains(manifestPath)) {
    return {
      manifestRead: false,
      result: {
        path: pluginDir,
        type: 'claude-plugin',
        ...summarizeIssues([]),
        description: `Plugin manifest not read: ${issueLocation(manifestPath, marketplacePath)} resolves outside the marketplace root`,
        issues: [],
      },
    };
  }

  // `locationRoot` is not optional here even though the parameter is: omitted,
  // `validatePlugin` anchors at the plugin's own discovered project root, so
  // its findings land in a different coordinate system than the marketplace
  // and skill findings beside them — and every plugin's manifest collapses to
  // the same `.claude-plugin/plugin.json`.
  const rawResult = await validatePlugin(pluginDir, { strict: true, locationRoot: marketplacePath });
  // A manifest the OS refused is a `SCAN_PATH_UNREADABLE` WARNING from the
  // validator — right for `vat audit`, a pass for this gate. Read off the RAW
  // issues, so a severity override cannot turn "not read" back into "read".
  const manifestLocation = issueLocation(manifestPath, marketplacePath);
  const manifestRead = !rawResult.issues.some(
    (issue) => issue.code === 'SCAN_PATH_UNREADABLE' && issue.location === manifestLocation,
  );
  const assets = await assetFindings(pluginDir, marketplacePath, boundary);
  const pluginIssues = resolveFindings([...rawResult.issues, ...assets], validation ?? {});
  return {
    manifestRead,
    result: {
      ...rawResult,
      issues: pluginIssues,
      ...summarizeIssues(pluginIssues),
    },
  };
}

/** What is wrong with the plugin's `hooks/hooks.json` and `.mcp.json`: with either one broken, Claude does not load the plugin. */
async function assetFindings(pluginDir: string, marketplacePath: string, boundary: WalkBoundary): Promise<ValidationIssue[]> {
  // In order: `boundary` records refused and unread paths in the order the run names them.
  const perFile = await mapInOrder(SHIPPED_JSON_FILES, async (file) => {
    const path = safePath.join(pluginDir, file);
    try {
      if (!boundary.contains(path)) return [];
    } catch (error) {
      return [boundary.unreadable(path, error)];
    }
    const rows = await shippedJsonErrors(pluginDir, file, 'operatorPath');
    if (rows.some(({ unreadable }) => unreadable === true)) boundary.notRead(path);
    return rows.map((row) => inventoryRowIssue(row, marketplacePath));
  });
  return perFile.flat();
}

/** One contained plugin directory's validation, and whether its manifest was opened at all. */
type ContainedPlugin = Pick<LocalPluginResult, 'result' | 'manifestRead'>;

/**
 * Directories under `<root>/plugins/` that no declared source resolved to,
 * relative to the root. The conventional location is the only one walked: an
 * undeclared plugin anywhere else is indistinguishable from any other directory.
 *
 * @param validatedDirs - REAL paths of the directories the run validated, so
 *   the comparison cannot be defeated by two spellings of one directory.
 */
function undeclaredPluginDirs(marketplacePath: string, validatedDirs: ReadonlySet<string>): string[] {
  const pluginsDir = safePath.join(marketplacePath, 'plugins');
  if (!pathPresent(pluginsDir, { follow: marketplacePath }, everywhere('source'), 'probe')) return [];
  return readdirSync(pluginsDir, { withFileTypes: true })
    // Followed: a plugin directory that is a link is a plugin the marketplace
    // ships, and `validatedDirs` is real paths for exactly that reason.
    .flatMap((entry) => {
      const dir = safePath.join(pluginsDir, entry.name);
      const real = undeclaredCandidateIdentity(pluginsDir, entry, marketplacePath);
      return real === undefined || validatedDirs.has(real) ? [] : [issueLocation(dir, marketplacePath)];
    });
}

/**
 * The real path of a `plugins/` entry that resolves to a directory, or `undefined` when it does
 * not. An entry whose link chain names a network or device path is never followed: no declared
 * source can resolve to it (the source lane refuses the same chain), so it is listed by its own
 * spelling — named, never silently dropped.
 */
function undeclaredCandidateIdentity(pluginsDir: string, entry: Dirent, within: string): string | undefined {
  const dir = safePath.join(pluginsDir, entry.name);
  try {
    if (direntKindFollowingSync(pluginsDir, entry, within) !== 'directory') return undefined;
    return toForwardSlash(normalizePath(dir, { within: within }));
  } catch (error) {
    if (!isLinkChainRefusedError(error)) throw error;
    return dir;
  }
}

/**
 * The `validation` config governing findings about `marketplacePath`.
 *
 * A built marketplace tree lives under the project that produced it
 * (`dist/.claude/plugins/marketplaces/<name>/`), so the governing config is
 * found by walking UP through {@link findProjectRoot} — the same discovery
 * ladder every other lane uses, so they cannot disagree about which project
 * governs a path.
 *
 * `skills.defaults.validation` is the ONE available scope, and deliberately so.
 * A marketplace finding is not attributable to a skill, and neither
 * `ClaudeMarketplaceSchema` nor `ClaudeMarketplacePluginEntrySchema` has a
 * `validation` key — both are `.strict()`, so adding one to a config is a config
 * error rather than an override. Per-plugin granularity is therefore
 * unreachable by design until those schemas gain a key, which is a config-surface
 * decision, not a fix.
 *
 * Why this phase needed it at all: `PACKAGED_AGENT_INSTRUCTION_FILE` ships at
 * `warning` precisely because a legitimate exception exists — a plugin
 * intentionally shipping a scaffold `CLAUDE.md` — and the code's own `fix` text
 * tells the reader to record it as `severity.PACKAGED_AGENT_INSTRUCTION_FILE:
 * ignore`. This command never read any config, so that instruction was a total
 * no-op here: measured, the warnings survived the override at `skills.defaults`,
 * at every per-skill key, and at the plugin's own name, and `vat verify` could
 * not be made to reach `status: success` on a project that intends to ship one.
 *
 * A config that exists but does not parse yields no overrides rather than
 * aborting: `vat verify` runs its `resources` and `skills` phases against the
 * same config and both report the real parse error, so the run is not silent —
 * and failing marketplace validation over an unrelated config defect would be a
 * worse answer than validating it unmodified. The reason is logged, never
 * swallowed.
 */
function resolveProjectValidationConfig(
  marketplacePath: string,
  logger: ReturnType<typeof createLogger>,
): ValidationConfig | undefined {
  const projectRoot = findProjectRoot(marketplacePath);
  if (projectRoot === null) return undefined;
  try {
    return loadConfig(projectRoot, 'source')?.skills?.defaults?.validation;
  } catch (error) {
    logger.error(
      `Warning: could not read ${projectRoot} config for validation.severity overrides — ` +
        `reporting unmodified severities (${error instanceof Error ? error.message : String(error)})`,
    );
    return undefined;
  }
}

/** Every finding the command reports, all anchored at one marketplace root. */
export interface MarketplaceFindings {
  marketplaceResult: ValidationResult;
  /** Empty when the manifest failed: the run bails before reaching plugins. */
  pluginResults: LocalPluginResult[];
  /** `plugins/*` directories no declared source resolved to, relative to the root. */
  undeclared: string[];
  /**
   * Paths INSIDE a validated plugin the walk refused to open because their
   * real path lies outside the root (a `skills/` link, a skill dir link, a
   * `SKILL.md` or `plugin.json` link pointing out), relative to the root.
   * Empty when the manifest failed: the run never reached a plugin.
   */
  refused: string[];
  /**
   * Paths inside a validated plugin's `skills/` the OS would not let the walk
   * list or read (a `skills/` dir, a skill dir, a `SKILL.md`), relative to the
   * root. Each also has its `SCAN_PATH_UNREADABLE` warning in `issues`.
   */
  unread: string[];
  /**
   * Manifest, required-file, plugin and skill issues, in report order, with
   * every severity already resolved against the governing project's
   * `validation.severity` map.
   */
  issues: ValidationIssue[];
}

/**
 * Run every validator this command reports on, each anchored at
 * `marketplacePath`, and resolve their severities against the governing
 * project's `validation.severity` map.
 *
 * Anchoring is what makes this one function rather than four call sites in the
 * command body. Unlike `path`, an issue `location` cannot be re-based at the
 * document boundary — `relative()` is not idempotent, so an already-relative
 * value is indistinguishable from an absolute one and re-basing it yields
 * nonsense. "Relative to what?" therefore has to be answered identically by
 * every producer at the moment it emits, and answering it in four places is how
 * three producers agreed and the fourth silently anchored at the enclosing
 * PROJECT root instead — putting two coordinate systems in one document, where
 * `join(root, location)` resolved for some findings and named nothing for
 * others.
 *
 * Severity resolution is likewise INSIDE this function rather than a step the
 * command adds after it. Its absence is the whole defect this addressed, and a
 * command-body step is one a caller can forget: with it here, the envelope's
 * `findings` and the `data.plugins[]` tallies derive from a single resolved set, and the
 * smallest testable entry point is the one that includes the filter. The run's
 * `status` — and with it the exit code — is derived one step later, in
 * {@link buildMarketplaceValidateReport}, from the issues the document actually
 * publishes: that is where the run-integrity refusal is added, and a status
 * computed here would not see it.
 *
 * Exported so that contract is testable against a real marketplace without a
 * CLI spawn; the command adds only the exit code and the emission.
 *
 * @param logger - Used only to report a config that exists but cannot be read.
 *   Required, not optional: a defaulted logger is how that diagnosis goes
 *   nowhere.
 */
export async function collectMarketplaceFindings(
  marketplacePath: string,
  logger: ReturnType<typeof createLogger>,
): Promise<MarketplaceFindings> {
  const marketplaceResult = await validateMarketplace(marketplacePath, {
    locationRoot: marketplacePath,
  });

  // A missing or malformed manifest makes every downstream check meaningless.
  //
  // These issues are deliberately NOT severity-resolved: an override governs
  // findings ABOUT a marketplace that could be read, not the failure to read
  // one. Resolving them would let `MARKETPLACE_MISSING_MANIFEST: ignore` empty
  // the list and report `status: ok` beside a manifest that is missing — a run that never happened claiming it passed.
  if (marketplaceResult.summary.errors > 0) {
    return {
      marketplaceResult,
      pluginResults: [],
      undeclared: [],
      refused: [],
      unread: [],
      issues: [...marketplaceResult.issues],
    };
  }

  const validation = resolveProjectValidationConfig(marketplacePath, logger);
  const fileIssues = checkMarketplaceFiles(marketplacePath);
  const { pluginResults, undeclared, refused, unread, issues: pluginIssues } = await validateDeclaredPlugins(
    marketplacePath,
    marketplaceResult.metadata?.localPluginSources ?? [],
    validation,
  );

  const issues = [
    ...resolveFindings(marketplaceResult.issues, validation ?? {}),
    ...resolveFindings(fileIssues, validation ?? {}),
    ...pluginIssues,
  ];

  return { marketplaceResult, pluginResults, undeclared, refused, unread, issues };
}

/** Everything the emitted report is built from. */
export interface MarketplaceValidateReportInput {
  /**
   * The marketplace directory: the ONE base every reported `path` AND every
   * issue `location` is relative to.
   *
   * `location` is the half that has to be got right upstream. This builder
   * re-bases `path` (producers hand over absolute paths on purpose), but it
   * cannot re-base a `location` — re-basing is not idempotent, so a location
   * that arrived anchored elsewhere is indistinguishable from a correct one.
   * Every producer feeding this report must therefore already have been told
   * this root: `validatePlugin`/`validateSkill` via `locationRoot`,
   * `checkMarketplaceFiles` via `issueLocation`.
   */
  root: string;
  marketplace: ValidationResult['metadata'];
  /**
   * One entry per DECLARED local plugin the run validated, each naming the
   * manifest entry it satisfies. Compared against `marketplace.localPluginSources`
   * by the builder: a declared source with no entry here did not resolve.
   */
  pluginResults: readonly LocalPluginResult[];
  /** `plugins/*` directories no declared source resolved to; listed, never graded. */
  undeclared: readonly string[];
  /**
   * Root-relative paths inside a validated plugin the walk refused to open
   * because their real path lies outside the root. Required, not optional: a
   * caller that cannot say is a caller whose walk may have left the root
   * unrecorded, and the builder turns a non-empty list into the run-integrity
   * refusal.
   */
  refused: readonly string[];
  /**
   * Root-relative paths in a validated plugin's `skills/` the OS would not let
   * the walk read. Required for the same reason as `refused`: the builder turns
   * a non-empty list into the run-integrity refusal.
   */
  unread: readonly string[];
  issues: readonly ValidationIssue[];
  durationMs: number;
}

/**
 * The plugin entries the run examined: every REMOTE entry — the manifest's
 * schema is its whole validation, and it passed — plus every declared local
 * plugin the walk reached. A local entry whose source did not resolve is not
 * counted; the builder's run-integrity finding names it.
 *
 * Remote entries count because an all-remote marketplace is a real verdict
 * about a manifest whose every entry validated, not a run over nothing.
 */
function pluginEntriesExamined(
  marketplace: ValidationResult['metadata'],
  pluginResults: readonly LocalPluginResult[],
): number {
  const declared = marketplace?.pluginEntries ?? 0;
  const local = marketplace?.localPluginSources?.length ?? 0;
  return declared - local + pluginResults.length;
}

/** The manifest's facts the document publishes, or `null` when it did not validate. */
function marketplaceData(marketplace: ValidationResult['metadata']): MarketplaceValidateData['marketplace'] {
  if (marketplace === undefined) return null;
  const { name, description, version, pluginEntries, localPluginSources } = marketplace;
  return {
    ...(name === undefined ? {} : { name }),
    ...(description === undefined ? {} : { description }),
    ...(version === undefined ? {} : { version }),
    ...(pluginEntries === undefined ? {} : { pluginEntries }),
    ...(localPluginSources === undefined ? {} : { localPluginSources }),
  };
}

/**
 * Build the report `vat claude marketplace validate` publishes on stdout.
 *
 * Pure — returns the document rather than writing it — so the emitted shape,
 * `path` included, is under unit test instead of only under a CLI spawn. One
 * builder serves both exits (manifest-missing bail and full run) so the
 * document has a single shape either way.
 *
 * `status` and `summary` are derived by `buildReport` from the findings — the
 * run-integrity refusal below included — so the status, the counts and the
 * exit code cannot disagree. A plugin row's `summary` is the tally of the
 * findings its own validator published; every finding itself is on the
 * envelope, once.
 *
 * Being pure is also the limit of what it can guarantee: it re-bases `path`,
 * and passes `issues` through verbatim. The single-coordinate-system property
 * is therefore only as true as its inputs — see `root` above — and is enforced
 * against a real marketplace in `payload-path-coordinates.test.ts`, not here.
 */
export function buildMarketplaceValidateReport(
  input: MarketplaceValidateReportInput,
): MarketplaceValidateReport {
  const { root, marketplace, pluginResults, undeclared, refused } = input;
  const unread = [...unreadManifests(pluginResults, refused, root), ...input.unread];

  const findings = toFindings([
    ...unfinishedRunFinding(marketplace, pluginResults, refused, unread),
    ...input.issues,
  ]);

  const plugins = pluginResults.map(({ name, source, result, manifestRead }) => ({
    name,
    source,
    path: relativizePath(result.path, root),
    manifestRead,
    ...summarizeIssues(toFindings(result.issues)),
  }));

  return buildReport({
    examined: pluginEntriesExamined(marketplace, pluginResults),
    findings,
    data: {
      // Stated once, and the only absolute path in the document.
      root,
      marketplace: marketplaceData(marketplace),
      plugins,
      // Named, not graded — see `validateDeclaredPlugins`. Always present, so an
      // empty list is a statement that `plugins/` was looked at.
      undeclared: [...undeclared],
      // Paths the walk would not open (real path outside the root) — see
      // `WalkBoundary`. Always present: an empty list says every path the run
      // read was under `root`, which is the containment claim the help text makes.
      refused: [...refused],
    },
    gate: GATE,
    durationMs: input.durationMs,
  });
}

/**
 * The refusal for a run in which a declared local source did not resolve.
 *
 * 🚨 **Two shapes of this shipped.** First, the plugin walk returned nothing
 * when `plugins/` was absent, and the document carried no count, so a
 * marketplace declaring three relative-path plugins over a missing `plugins/`
 * reported `status: success`, exit 0. Then the count that fixed it —
 * `validated < declared` by NUMBER — was wrong in both directions: a co-located
 * `source: "./"` marketplace walked 0 against declared 1 and was refused, and
 * an undeclared `plugins/b` counted for a declared `a` that did not exist.
 *
 * 🔑 **The condition is by IDENTITY, not by count.** `marketplace.localPluginSources`
 * is the manifest's own list of local entries; `pluginResults` names the entry
 * each validated plugin satisfies. A declared entry with no result is a source
 * that did not resolve to a directory, and that is what is refused — whatever
 * else the tree holds. Both halves are in the document, so the refusal is
 * derivable from the document alone. All-remote stays green (nothing local
 * declared); no entries stays green; an undeclared directory is listed under
 * `undeclared` and stays green here — it cannot ship, so it is not a plugin
 * that went unvalidated; a bailed manifest carries no sources and stays a
 * manifest error alone.
 *
 * The message names the unresolved sources: the reader's next move is to fix
 * the `source` or build the tree, and either needs the name.
 *
 * The second half is the same claim one level down: a path INSIDE a validated
 * plugin that the walk refused to open because it resolves outside the root
 * (`refused`, from {@link WalkBoundary}). The plugin's row exists, but what
 * sits behind that path was never read, so the document is not a verdict
 * about it either. ONE finding carries both halves — the claim is about the
 * run, and two reports about one run is the per-finding duplication
 * `run-integrity.ts` forbids.
 *
 * Derived here in the builder, not in {@link collectMarketplaceFindings}, so
 * the status the document publishes — and the exit code taken from it — cannot
 * be computed over an issue set that lacks it. Shared mechanism:
 * `run-integrity.ts`.
 *
 * @param marketplace - The manifest's metadata; `undefined` when the run bailed
 * @param validated - The declared local plugins the run validated
 * @param refused - Root-relative paths the walk would not open
 * @returns The one finding, or nothing
 */
function unfinishedRunFinding(
  marketplace: ValidationResult['metadata'],
  validated: readonly LocalPluginResult[],
  refused: readonly string[],
  unread: readonly string[],
): readonly ValidationIssue[] {
  const declared = marketplace?.localPluginSources ?? [];
  const unresolved = declared.filter(
    (entry) => !validated.some((v) => v.name === entry.name && v.source === entry.source),
  );
  if (unresolved.length === 0 && refused.length === 0 && unread.length === 0) return [];
  const parts: string[] = [];
  if (unresolved.length > 0) {
    const named = unresolved.map((entry) => `\`${entry.name}\` (${entry.source})`).join(', ');
    parts.push(
      `The manifest declares ${declared.length} plugin(s) with a local source and this run validated`
      + ` ${validated.length} of them, so this document is not a verdict about the rest: it reads the`
      + ' same as a run over a marketplace whose plugins are all clean.'
      + ` Declared source(s) that did not resolve to a directory under the marketplace root: ${named}.`
      + ' Usually the marketplace was not built, was built somewhere else, or the entry\'s `source`'
      + ' names the wrong directory — `undeclared` above lists the `plugins/` directories the'
      + ' manifest does not name. A source that resolves OUTSIDE the root (a symlink pointing out)'
      + ' is refused the same way: this command never leaves the directory it was pointed at.'
      + ' Fix the `source`, run `vat build` first, or point this command at the built marketplace.',
    );
  }
  if (refused.length > 0) {
    const named = refused.map((path) => `\`${path}\``).join(', ');
    parts.push(
      `This run refused to open ${refused.length} path(s) inside a validated plugin because each resolves`
      + ` OUTSIDE the marketplace root (a symbolic link pointing out): ${named}.`
      + ' Nothing behind them was read, so this document is not a verdict about the skills or manifest'
      + ' they hold — this command never leaves the directory it was pointed at. Replace each link'
      + ' with the files it points at, or move its target under the marketplace root.',
    );
  }
  if (unread.length > 0) {
    const named = unread.map((path) => `\`${path}\``).join(', ');
    parts.push(
      `The operating system refused to let this run read ${unread.length} path(s) inside a validated plugin: ${named}`
      + ' (the SCAN_PATH_UNREADABLE finding beside each names the errno). Nothing behind them was'
      + ' checked — a plugin.json\'s manifest checks, a skill\'s SKILL.md checks — so this document is'
      + ' not a verdict about them. Make each path readable — check its permissions and ownership — and re-run.',
    );
  }
  return [runIntegrityFinding(parts.join(' '))];
}

/**
 * The root-relative manifest of every plugin row whose manifest was not read
 * for a reason OTHER than a link out of the root — those are already named in
 * `refused`. Derived from the document's own rows, like the rest of the refusal.
 */
function unreadManifests(
  pluginResults: readonly LocalPluginResult[],
  refused: readonly string[],
  root: string,
): string[] {
  const manifests = pluginResults
    .filter((row) => !row.manifestRead)
    .map((row) => toForwardSlash(safePath.join(relativizePath(row.result.path, root), '.claude-plugin', 'plugin.json')))
    .filter((manifest) => !refused.includes(manifest));
  return [...new Set(manifests)];
}

/**
 * Validate a marketplace and hand back its report, printing nothing on stdout.
 *
 * The phase entry point for `vat verify`, which runs this once per configured
 * marketplace, and the command's own. The report is the one BEFORE the
 * writer's run-integrity pass: inside an orchestrator, `runPhase` applies the same
 * pass to this phase's report, by the declaration this verb gives its own writer. A refusal is the envelope's error
 * branch, its message already on stderr.
 */
export async function runMarketplaceValidatePhase(
  targetPath: string | undefined,
  options: MarketplaceValidateOptions,
): Promise<PhaseOutcome> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  const startTime = Date.now();

  try {
    const marketplacePath = safePath.resolve(targetPath ?? '.');
    logger.info(`Validating marketplace: ${marketplacePath}`);

    const { marketplaceResult, pluginResults, undeclared, refused, unread, issues } =
      await collectMarketplaceFindings(marketplacePath, logger);

    const report = buildMarketplaceValidateReport({
      root: marketplacePath,
      marketplace: marketplaceResult.metadata,
      pluginResults,
      undeclared,
      refused,
      unread,
      issues,
      durationMs: Date.now() - startTime,
    });
    // The human half, on stderr: every error in full, and the rest under `--verbose`.
    reportFindings(report.findings, { verbose: options.verbose === true, write: logger.error });
    return { report };
  } catch (error) {
    return { report: refusedReport(error) };
  }
}

/** The error branch for a run that could not do its job — classified by code, never by message. */
function refusedReport(error: unknown): Report<unknown> {
  return refusalReport(refusalCodeOf(error), error, GATE, NOTHING_FINISHED);
}

/**
 * The command lane: the operator's `[path]` is judged before anything runs.
 *
 * A path naming nothing is the invocation's mistake (`USAGE_INVALID`); one the
 * OS will not list is the input's (`INPUT_UNREADABLE`). Neither is a finding
 * about a marketplace. Only the TYPED argument is judged: `vat verify` hands
 * the phase a path it computed (`dist/.claude/plugins/marketplaces/<name>`),
 * where an absent directory is an unbuilt marketplace — a finding about the
 * project (`MARKETPLACE_MISSING_MANIFEST`), not an invocation mistake.
 */
async function marketplaceValidateCommand(
  targetPath: string | undefined,
  options: MarketplaceValidateOptions,
): Promise<void> {
  let report: Report<unknown>;
  try {
    const marketplacePath = assertReadableDirectoryArgument(targetPath ?? '.');
    ({ report } = await runMarketplaceValidatePhase(marketplacePath, options));
  } catch (error) {
    // Only the argument check throws here: the phase returns its own refusals.
    report = refusedReport(error);
  }
  // This command offers no `--format`: its document is YAML. Written first, so a run-integrity
  // refusal the writer adds is said on stderr before the count line that includes it.
  const written = writeDocument('claude marketplace validate', report, 'yaml');
  // The PUBLISHED counts — never "0 error(s)" beside exit 1 — and none for a refusal, which counted nothing.
  if (written.status !== 'error') {
    const { errors, warnings, info } = written.summary;
    createLogger().info(`${errors} error(s), ${warnings} warning(s), ${info} info`);
  }
  process.exit(exitCodeForReport(written));
}

export function createMarketplaceValidateCommand(): Command {
  const command = new Command('validate');

  command
    .description('Validate a marketplace directory for publishing')
    .argument('[path]', 'Path to marketplace directory (default: current directory)')
    .option('-d, --debug', 'Enable debug logging')
    .option('-v, --verbose', 'Print every finding in full on stderr, not only the errors')
    .action(marketplaceValidateCommand)
    .addHelpText('after', `
Description:
  Validates a marketplace directory with strict requirements for publishing.
  Checks marketplace.json, plugin manifests, skills, LICENSE, README, and CHANGELOG.

  Plugin versions are required (error, not warning) in strict marketplace validation.

Output (YAML on stdout — the report envelope):
  status: ok | findings | error. findings means at least one finding was
          published; error means the run did not finish (error.code says why).
  examined: the plugin entries validated — every remote entry of
          marketplace.json plus each declared local plugin the walk reached.
  summary: the findings by severity.
  findings[]: every finding, flat — {code, severity, message, location, …};
          location is relative to data.root.
  data.root: the marketplace directory — every path in the document is
          relative to it.
  data.marketplace: the manifest's name, version, pluginEntries and
          localPluginSources; null when the manifest is missing or invalid.
  data.plugins[]: one row per declared local plugin walked — {name, source,
          path, manifestRead, status, summary}. A declared source that does
          not resolve is reported as RESOURCE_CHECK_BROKEN at error (exit 1),
          naming it, rather than as a pass — a plugin the manifest ships and
          this run never saw is not a verdict. A source is never followed
          outside the root: an absolute path or a ".." segment fails the
          manifest schema, and a symlink that points out is refused like an
          unresolved source. Co-located marketplaces (source: "./") are
          validated at the root. An all-remote marketplace has nothing local
          to walk; its entries still count as examined.
  data.undeclared: directories under plugins/ that no manifest entry names.
          Listed only — they cannot be installed, so they are neither
          validated nor a failure.
  data.refused: paths inside a validated plugin this run would not open
          because they resolve outside the root (a skills/ dir, skill dir,
          SKILL.md or plugin.json that is a symlink pointing out). Containment
          is by real path at every depth, not only at the declared source;
          each is named here and in the RESOURCE_CHECK_BROKEN finding (exit 1).
          A plugin.json the OS will not read is the same: its row is
          manifestRead: false and the RESOURCE_CHECK_BROKEN finding names it
          (exit 1) beside the SCAN_PATH_UNREADABLE warning — never a pass. So
          is a plugin's skills/ directory the OS will not list, or a skill
          directory, SKILL.md, hooks/hooks.json or .mcp.json it will not stat
          or read: named in that finding (exit 1), each beside its SCAN_PATH_UNREADABLE warning.

  stderr prints every error in full; --verbose adds every warning and info.
  The document is the same either way.

Exit Codes (derived from the document):
  0 - status ok, or findings with no error-severity finding
  1 - status findings with at least one error-severity finding (including a
      marketplace declaring no plugin entry: nothing was examined)
  2 - status error: the run did not finish — USAGE_INVALID for a path that
      does not exist or is not a directory, INPUT_UNREADABLE for one the OS
      will not list

Example:
  $ vat claude marketplace validate .         # Validate current directory
`);

  return command;
}
