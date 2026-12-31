/**
 * Audit command - audits plugins, marketplaces, registries, and Agent Skills
 * Top-level command: vat audit [path]
 */

import { basename } from 'node:path';

import {
  conventionalSuiteProbe,
  detectDeclaredButMissing,
  detectMarketplacePluginSourceMissing,
  detectPresentButUndeclared,
  detectReferenceTargetMissing,
  describeIssues,
  validateMarketplace,
  validateSkill,
  validateSkillForPackaging,
  type ConventionalSuiteProbe,
  type EvidenceRecord,
  type PackagingValidationResult,
  type RunSkillRegistries,
  type SkillPackagingConfig,
  type SkillValidationSharedContext,
  type ValidationResult,
  type SkillTextRun,
} from '@vibe-agent-toolkit/agent-skills';
import {
  analyzeCompatibility,
  checkSettingsCompatibility,
  classifyCompatibilityFailure,
  detectSkillClaudePluginNameMismatch,
  crawlSkillLinkRegistry,
  extractClaudeMarketplaceInventory,
  extractClaudePluginInventory,
  getClaudeUserPaths,
  readEffectiveSettings,
  validatePlugin,
  type ClaudeMarketplaceInventory,
  type ClaudePluginInventory,
  type ClaudePluginInventoryOptions,
  type CompatibilityResult,
  type EffectiveSettings,
  type Target,
} from '@vibe-agent-toolkit/claude-marketplace';
import { detectFormat } from '@vibe-agent-toolkit/discovery';
import {
  ResourceRegistry,
  listingRefusalRemedy,
  type ParseDispatcher,
  type PopulationUnreadablePolicy,
} from '@vibe-agent-toolkit/resources';
import {
  buildReport,
  countBySeverity,
  exitCodeForReport,
  summarizeIssues,
  toFindings,
  type Finding,
  type FindingsReport,
  type Gate,
  type OkReport,
  type Report,
  type SeverityCounts,
  type ValidationIssue,
  withAddedFindings,
  type ValidationConfig,
} from '@vibe-agent-toolkit/schema';
import { everywhere, forEachInOrder, fsFaultOf, isPathAbsentError, issueLocation, LINK_CHAIN_REFUSED_CODE, promised, relativeEscapesRoot, safePath, toForwardSlash, appendAll } from '@vibe-agent-toolkit/utils';
import { DirectoryListingRefusedError } from '@vibe-agent-toolkit/utils/crawl';
import {
  gitFindRoot,
  type GitTracker,
  isGitUrl,
  parseGitUrl,
} from '@vibe-agent-toolkit/utils/git';
import { currentDirectory, followedKindSync, type FollowedPathKind, pathPresent, followedKind, resetProjectRootCaches, lstatSync } from '@vibe-agent-toolkit/utils/io';
import { Command } from 'commander';

import {
  resetSkillDiscoveryCache,
  resolveIsDeclaredSkill,
  resolveProjectDeclaredEvalSuites,
  resolveSkillPackagingConfig,
  stripValidationAllowForDisplay,
  withValidation,
} from '../skill-resolution/packaging-config.js';
import { CommandRefusalError, errorMessageOf, refusalCodeOf } from '../utils/command-refusal.js';
import {
  ConfigLoadError,
  loadConfigCached,
  resetLoadedConfigCache,
} from '../utils/config-loader.js';
import { endWithRefusal, leftoverIssueOf, NOTHING_FINISHED, writeDocument } from '../utils/document-writer.js';
import { getOrCreateGitTracker, gitTrackerForProjectRoot } from '../utils/git-trackers.js';
import {
  countCollapsedFindings,
  formatCollapsedFindingsHint,
  formatFindingLine,
  formatIssueLines,
  formatSeverityBreakdown,
  issuesToRenderAtVerbosity,
} from '../utils/issue-rendering.js';
import { createLogger } from '../utils/logger.js';
import { classifyInputFault, refuseUnreadableOperatorFile, unlistableDirectoryRefusal } from '../utils/project-root-policy.js';
import { relativizePath } from '../utils/relativize-paths.js';
import { collectRepeated } from '../utils/repeatable-option.js';
import { type RunContext, NO_HOME_SETTLED_LISTENER, withRunContext } from '../utils/resource-loader.js';
import { RUN_INTEGRITY_CODE } from '../utils/run-integrity.js';
import { mergeSkillPackagingConfig } from '../utils/skill-packaging-config.js';
import { renderSkillQualityFooter } from '../utils/skill-quality-footer.js';
import { runSkillRegistries } from '../utils/skill-registries.js';
import { computeConfigVerdicts } from '../utils/verdict-helpers.js';

import { compatLaneIssues } from './audit/compat-lane-findings.js';
import {
  crawlOwnsSubtree,
  distributedTreeFindings,
  isWithin,
  resetGitTrackerCache,
} from './audit/distributed-tree.js';
import { withClonedRepo } from './audit/git-url-clone.js';
import { addMisconfigurationIssues, buildHierarchicalOutput, type HierarchicalOutput } from './audit/hierarchical-output.js';
import { inventoryIssues, inventoryRowIssue, withRelativePath } from './audit/inventory-findings.js';
import { auditedValidation, mergeResults } from './audit/merge.js';
import {
  renderProvenanceHeader,
  rewritePathsInResults,
  type Provenance,
} from './audit/provenance.js';
import {
  auditedProjectRoot,
  type AuditScanPopulation,
  type AuditScanSubject,
  enumerateAuditPopulation,
  type Excluded,
  excludedBy,
  inWalkOrder,
  REGISTRY_VALIDATORS,
  type RegistryValidator,
  resolveProjectExcludes,
  VAT_CONFIG_FILENAME,
} from './audit/scan-population.js';
import { appendIssues, isUnreadablePathResult, UnreadPaths } from './audit/unread.js';
import { createAuditSettingsCommand } from './audit-settings.js';
import {
  type DiscoveryUnreadablePolicy,
  discoverSkillsFromConfig,
  SKILLS_INCLUDE_REMEDY,
} from './skills/skill-discovery.js';

/**
 * The command's options inside one audit run: the run's skill registries ride
 * with them to every lane that validates a skill, so each project root an audit
 * reaches is crawled once per run (see {@link withAuditRun}, which opens the run).
 */
type AuditRunOptions = AuditOptions & {
  readonly registries: RunSkillRegistries;
  /** Whose files the run reads: `claudeSettings` for what Claude installed (`--user`), `operatorPath` for a path it was given. */
  readonly purpose: ClaudePluginInventoryOptions['purpose'];
  /** Where every step records what it could not read and no result is about: reported at the end ({@link mergeResults}). */
  readonly unread: UnreadPaths;
  /** What `--exclude` leaves out: one answer for every step. */
  readonly excluded: Excluded;
};

/**
 * An audit's options with the `validation:` its caller sets in place of every one the project's
 * config holds, or `undefined` for none — the verb's case, which has no flag for it.
 */
type AuditOptions = AuditCommandOptions & { readonly validation: ValidationConfig | undefined };

export interface AuditCommandOptions {
  compat?: boolean;
  debug?: boolean;
  exclude?: string[];
  includeArtifacts?: boolean;
  recursive?: boolean; // Commander sets this to false when --no-recursive is used
  settings?: string | boolean; // true = auto-discover, string = explicit path
  user?: boolean;
  verbose?: boolean; // Commander sets this for --verbose
  warnUnreferencedFiles?: boolean; // Commander sets this for --warn-unreferenced-files
}

/** The directory that holds the manifests. */
const PLUGIN_MARKER = '.claude-plugin';
/** Resource type constant for agent skills, avoiding duplicate string literals. */
const RESOURCE_TYPE_AGENT_SKILL: ValidationResult['type'] = 'agent-skill';
/** Resource type constant for Claude plugins, avoiding duplicate string literals. */
const RESOURCE_TYPE_CLAUDE_PLUGIN: ValidationResult['type'] = 'claude-plugin';

/**
 * Config-aware context for VAT project scanning. Built once per audit, passed through recursion.
 * @internal Exported for integration testing only.
 */
export interface VATProjectContext {
  /** Map of absolute SKILL.md path → merged SkillPackagingConfig (without validation.allow) */
  skillConfigs: Map<string, SkillPackagingConfig>;
}

/**
 * Build config-aware context for a single VAT project at `scanRoot`.
 *
 * VAT's design: one `vibe-agent-toolkit.config.yaml` per project. Configs do
 * NOT compose across projects. This helper loads only the config at
 * `scanRoot` (no walk) and expands its declared skills into a map keyed by
 * absolute SKILL.md path.
 *
 * Used by compat analysis to resolve the plugin-level `targets` union. For
 * scan-time per-skill validation, see {@link resolveSkillPackagingConfig} —
 * audit walks UP from each discovered SKILL.md to its nearest-ancestor
 * config (via `auditedProjectRoot` + `loadConfigCached`) so per-skill packaging
 * rules still apply when auditing from above a project.
 *
 * Its SKILL.md files are read through the audit run's population: served by its
 * store when it holds them, else parsed on the run's dispatcher (a pool of its
 * own would open beside the run's and start a second thread).
 *
 * Returns `null` if `scanRoot` has no config or the config has no skills.
 */
async function buildVATProjectContext(
  scanRoot: string,
  logger: ReturnType<typeof createLogger>,
  unread: UnreadPaths,
  run: SkillTextRun,
): Promise<VATProjectContext | null> {
  let config: ReturnType<typeof loadConfigCached>;
  try {
    config = loadConfigCached(scanRoot, 'source');
  } catch (error) {
    if (!(error instanceof ConfigLoadError)) throw error;
    recordUnloadableConfig(error, logger, unread);
    return null;
  }

  if (config?.skills === undefined) return null;

  const skillConfigs = new Map<string, SkillPackagingConfig>();
  // A SKILL.md the parse worker refused has no name to key a config by, so it gets none
  // here; this audit's own validation of that file reports the refusal under its code.
  const { skills: discovered } = await discoverSkillsFromConfig(
    config.skills,
    scanRoot,
    degradingDiscovery(scanRoot, logger, unread),
    run,
  );
  const { defaults, config: perSkillConfig } = config.skills;

  for (const skill of discovered) {
    const absPath = safePath.resolve(skill.sourcePath);
    const packagingConfig = stripValidationAllowForDisplay(
      mergeSkillPackagingConfig(
        defaults as Record<string, unknown> | undefined,
        perSkillConfig?.[skill.name] as Record<string, unknown> | undefined,
      ),
    );
    skillConfigs.set(absPath, packagingConfig);
  }

  logger.debug(`Config-aware audit: found ${discovered.length} skill(s) in ${scanRoot}`);

  if (skillConfigs.size === 0) {
    return null;
  }

  return { skillConfigs };
}

/** A file carries an error-severity finding — the `filesWithErrors` bucket. */
function hasErrors(result: ValidationResult): boolean {
  return countBySeverity(result.issues).errors > 0;
}

/** A file's worst actionable finding is a warning — the `filesWithWarnings` bucket. */
function hasOnlyWarnings(result: ValidationResult): boolean {
  const { errors, warnings } = countBySeverity(result.issues);
  return errors === 0 && warnings > 0;
}

/** `vat audit` has no `--strict`: warnings never move its exit code. */
const AUDIT_GATE: Gate = { strict: false };

/**
 * Convert PackagingValidationResult to ValidationResult for consistent audit output.
 * In audit mode, we merge allErrors (which includes both errors and warnings after
 * severity resolution but WITHOUT allow suppression) into the standard issues array.
 *
 * Compat verdicts (COMPAT_TARGET_*) are computed from the result's observations
 * and the config-level targets, then merged into the issue list.
 */
function packagingResultToValidationResult(
  skillPath: string,
  result: PackagingValidationResult,
  configTargets: ReadonlyArray<Target> | undefined,
  locationRoot: string,
): ValidationResult {
  // allErrors contains all emitted issues (errors + warnings) after severity resolution
  // but without allow suppression — exactly what audit wants. Verdicts are
  // computed from the observations carried on the result.
  const verdictIssues = computeConfigVerdicts(
    result.observations,
    configTargets,
    skillPath,
    locationRoot,
  );
  const issues = verdictIssues.length > 0
    ? [...result.allErrors, ...verdictIssues]
    : result.allErrors;
  const out: ValidationResult = {
    path: skillPath,
    type: RESOURCE_TYPE_AGENT_SKILL,
    ...describeIssues(issues, RESOURCE_TYPE_AGENT_SKILL),
    issues,
    metadata: {
      lineCount: result.metadata.skillLines,
      name: result.skillName,
    },
  };
  if (result.evidence.length > 0) {
    out.evidence = result.evidence;
  }
  return out;
}

/**
 * Resolve a skill's nearest-ancestor `vibe-agent-toolkit.config.yaml`, treating
 * one that cannot be LOADED as absent rather than as fatal.
 *
 * Degrading beats destroying, and silence is not the alternative: this warns AND
 * files a finding on the config path, because the warning goes to stderr while
 * the report goes to stdout.
 *
 * ⚠️ The filesystem question IS asked (`fsFaultOf`), and the answer changes what
 * the operator is told: a permissions problem is not a broken config.
 *
 * 🔑 Asking it and still DEGRADING is deliberate: re-throwing so the per-entry
 * guard anchors the finding would lose every check on the readable skills beside
 * the refused config. The finding is filed on the CONFIG, and the skill goes on
 * to config-free validation.
 *
 * @returns the skill's display-safe packaging config and the root it governs from, or
 *   `null` when there is no governing config OR when the one found could not be loaded.
 */
async function resolveGoverningConfig(
  skillPath: string,
  logger: ReturnType<typeof createLogger>,
  options: AuditRunOptions,
): Promise<{ readonly config: SkillPackagingConfig; readonly root: string } | null> {
  // The walk-up the resolver is about to do (cached), so the degrade handler can
  // name the config whose include reached the directory. `null` means no config
  // governs this skill; the resolver answers the same and nothing can be refused.
  const configRoot = auditedProjectRoot(safePath.resolve(skillPath, '..'));
  if (configRoot === null) return null;
  let fullConfig: Awaited<ReturnType<typeof resolveSkillPackagingConfig>>;
  try {
    fullConfig = await resolveSkillPackagingConfig(skillPath, degradingDiscovery(configRoot, logger, options.unread), options.registries);
  } catch (err) {
    if (err instanceof ConfigLoadError) {
      recordUnloadableConfig(err, logger, options.unread);
      return null;
    }
    throw err;
  }
  return fullConfig === null ? null : { config: stripValidationAllowForDisplay(withValidation(fullConfig, options.validation)), root: configRoot };
}

/** The caller's `validation:` for a skill no config declares: its severities, as {@link stripValidationAllowForDisplay} keeps. */
function undeclaredSkillValidation({ validation }: AuditRunOptions): ValidationConfig {
  return validation?.severity === undefined ? {} : { severity: validation.severity };
}

/**
 * The RUN's conventional-suite probe — the memo behind "does
 * `<skill-root>/evals/evals.json` exist?".
 *
 * Resolving one skill's test input asks that question of the SUBJECT and of
 * every entry in `projectSkills`, so a probe minted per skill costs S questions
 * per skill and S² per run over the same S paths.
 *
 * 🚨 MODULE-scoped and cleared by {@link resetAuditCaches}: {@link auditSkill}
 * builds its shared context PER SKILL, so a probe minted there would be quadratic.
 *
 * ⚠️ Its lifetime is the RUN, never longer. The answer is a filesystem snapshot,
 * and a memo outliving the invocation would keep answering for a tree that has
 * since changed — in the CLI entrypoint AND in an in-process test sharing a
 * vitest worker.
 */
let runSuiteProbe: ConventionalSuiteProbe | undefined;

/** The run's probe, minted on first use and dropped by {@link resetAuditCaches}. */
function suiteProbeForRun(): ConventionalSuiteProbe {
  runSuiteProbe ??= conventionalSuiteProbe();
  return runSuiteProbe;
}

/**
 * Warn about — and file a finding for — a governing config this run could not
 * load, once per config however many skills it governs.
 *
 * @param err - The load failure, carrying the project root that owns the config
 * @param logger - Warnings go to stderr; the finding goes to the report
 * @param unread - The run's record, which files it in the report
 */
function recordUnloadableConfig(
  err: ConfigLoadError,
  logger: ReturnType<typeof createLogger>,
  unread: UnreadPaths,
): void {
  const configPath = safePath.join(err.projectRoot, VAT_CONFIG_FILENAME);
  // The filesystem answer changes the NOUN, because the two conditions need
  // different actions from the operator: `chmod`/ownership on one side, an edit
  // to the file on the other. Collapsing them into one sentence was the whole
  // cost of never asking.
  const why = fsFaultOf(err) === undefined ? 'unloadable' : 'unreadable';
  unread.refuseAndWarn(configPath, err, () => {
    logger.warn(
      `Ignoring ${why} config at ${configPath}; skills it governs are validated`
      + ` config-free: ${err.message}`,
    );
  });
}

/**
 * Audit's discovery policy: enumerate AROUND a directory the crawl cannot list,
 * report the gap, and keep every skill the crawl could see under its config.
 *
 * 🔑 This is what keeps ONE `chmod 000` sibling from costing a readable,
 * declared skill every config-aware check. Discovery's default is to refuse —
 * right for a build that must not ship a shorter bundle — but audit already
 * validates "a skill beside the unreadable path exactly as if it were not
 * there", and that promise is only kept if discovery degrades the same way the
 * walk does. The refusal is recorded through the same ledger as an unloadable
 * config, so it is warned about once and filed once however many skills ask.
 *
 * @param configRoot - The project root whose `skills.include` is being expanded
 * @param logger - Warnings go to stderr; the finding goes to the report
 * @param unread - The run's record, which files it in the report
 */
function degradingDiscovery(
  configRoot: string,
  logger: ReturnType<typeof createLogger>,
  unread: UnreadPaths,
): DiscoveryUnreadablePolicy {
  return {
    degrade: (refusal) => {
      recordRefusedDiscovery(
        new DirectoryListingRefusedError(refusal, { root: configRoot, remedy: SKILLS_INCLUDE_REMEDY, side: 'source' }),
        configRoot,
        logger,
        unread,
      );
    },
    // A link to nothing is the validator's to say, where the audit has that skill.
    degradeSkill: (path, error) => { if (isPathAbsentError(error)) unread.recordUnfollowed([{ path, subject: path }]); else unread.refuse(path, error); },
  };
}

/**
 * Audit's ruling for the registry crawl — the link graph the run's skill
 * registries build over the whole project root for the config-aware lane: enumerate
 * AROUND a directory it cannot list, file the gap, keep every readable document.
 *
 * The other half of {@link degradingDiscovery}, on the other crawl the
 * config-aware lane makes. Every other verb hands this crawl `'refuse'` (a build
 * must not ship a shorter bundle), and while the registry carried that ruling
 * INSIDE itself `vat audit` on a tree with one `chmod 000` sibling exited 2
 * with `status: error` and ZERO findings — the unreadable-directory defect's
 * exact shape, from the crawl its first fix never looked at. Audit's contract is the opposite:
 * status describes what was found, exit describes whether the run completed.
 *
 * Recorded through the same per-directory ledger as a refused discovery, so a
 * directory both crawls meet is warned about once and filed once; a directory
 * only THIS crawl meets (the link graph covers the whole root, discovery only
 * `skills.include`'s bases) gets its own sentence, naming the crawl that
 * skipped it. The finding carries the projection's remedy — the same sentence
 * the refuse ruling throws — because an ignore rule is the one knob that keeps
 * this crawl out of the directory. `--exclude` does not: it only takes the finding
 * out of the report ({@link mergeResults}).
 *
 * @param projectRoot - The root the link graph is crawled from
 * @param logger - Warnings go to stderr; the finding goes to the report
 * @param unread - The run's record, which files it in the report
 */
function degradingRegistry(
  projectRoot: string,
  logger: ReturnType<typeof createLogger>,
  unread: UnreadPaths,
): PopulationUnreadablePolicy {
  return {
    degrade: (refusal) => {
      const err = new DirectoryListingRefusedError(refusal, { root: projectRoot, remedy: listingRefusalRemedy(projectRoot), side: 'source' });
      recordRefusedListing(err, logger, unread, () =>
        `The link graph under ${projectRoot} skipped an unreadable directory; every document beneath it`
        + ` is missing from this audit's link and reference checks: ${err.message}`);
    },
  };
}

/**
 * Warn about — and file a finding for — a directory that skill discovery under
 * `configRoot` could not list, once per directory however many skills ask.
 *
 * The finding is anchored on the DIRECTORY, not the config: the config loaded
 * fine, and the directory is the path the filesystem refused. In the directory
 * lane the walk's own per-entry guard meets the same directory, and the run's
 * record has one row for it. The warning carries the crawl's
 * own sentence, which already names the directory against the project root and
 * the `skills.include` remedy.
 *
 * @param err - The refusal, naming the directory the crawl could not list
 * @param configRoot - The project root whose `skills.include` reached it
 * @param logger - Warnings go to stderr; the finding goes to the report
 * @param unread - The run's record, which files it in the report
 */
function recordRefusedDiscovery(
  err: DirectoryListingRefusedError,
  configRoot: string,
  logger: ReturnType<typeof createLogger>,
  unread: UnreadPaths,
): void {
  const configPath = safePath.join(configRoot, VAT_CONFIG_FILENAME);
  recordRefusedListing(err, logger, unread, () =>
    `Skill discovery under ${configPath} skipped an unreadable directory; any skill beneath it`
    + ` is missing from this audit: ${err.message}`);
}

/**
 * The one ledger write for a refused listing, whichever crawl met it: file
 * `SCAN_PATH_UNREADABLE` on the directory and warn once on stderr. Keyed on the
 * refused directory, so the second crawl to meet it — discovery and the link
 * graph both walk `skills/locked` in the directory lane — says nothing more.
 *
 * @param err - The refusal, naming the directory the crawl could not list
 * @param logger - Warnings go to stderr; the finding goes to the report
 * @param unread - The run's record, which files it in the report
 * @param warning - The stderr sentence, built only when this is the first record
 */
function recordRefusedListing(
  err: DirectoryListingRefusedError,
  logger: ReturnType<typeof createLogger>,
  unread: UnreadPaths,
  warning: () => string,
): void {
  unread.refuseAndWarn(err.refusal.directory, err, () => { logger.warn(warning()); });
}

/** What a skill's validation is told of the audit it is a part of. */
interface SkillPlace {
  /** The tracker of what git ignores around it, or `null` when that decides nothing. */
  readonly gitTracker: GitTracker | null;
  readonly locationRoot: string;
  /**
   * Whether this call owns the presence-side crawl of the skill's directory
   * ({@link appendDistributedTreeFindings}). REQUIRED and never defaulted: the wrong
   * answer is silent in both directions. A skill inside a plugin is already crawled by
   * `validatePlugin` at any depth, so crawling again reports one file twice, while
   * omitting it for a standalone bundle never asks the question at all.
   */
  readonly crawlTree: boolean;
}

/**
 * Validate one SKILL.md, however the audit met it: named, a surface or a part of what was
 * named, or found by the scan. Under the skill's nearest-ancestor config when one governs
 * it ({@link resolveGoverningConfig}); configs do not compose across VAT projects.
 */
async function auditSkill(
  skillPath: string,
  options: AuditRunOptions,
  logger: ReturnType<typeof createLogger>,
  place: SkillPlace,
): Promise<ValidationResult> {
  const { gitTracker, locationRoot, crawlTree } = place;
  const checkUnreferencedFiles = options.warnUnreferencedFiles === true;
  const governing = await resolveGoverningConfig(skillPath, logger, options);
  // Severity is applied by `mergeResults`. The audited skill is the verb's input.
  const result = governing === null
    ? await validateSkill({ skillPath, locationRoot, validation: undeclaredSkillValidation(options), resourcesValidation: {}, side: 'source', unreadable: 'report', run: options.registries, checkUnreferencedFiles })
    : await validateDeclaredSkill(skillPath, governing, options, logger, { gitTracker, locationRoot, checkUnreferencedFiles });
  await appendDistributedTreeFindings(result, skillPath, locationRoot, crawlTree);
  return result;
}

/** {@link auditSkill} for a skill a config governs: what its build would ship is what is validated. */
async function validateDeclaredSkill(
  skillPath: string,
  { config, root }: { readonly config: SkillPackagingConfig; readonly root: string },
  options: AuditRunOptions,
  logger: ReturnType<typeof createLogger>,
  { gitTracker, locationRoot, checkUnreferencedFiles }: Pick<SkillPlace, 'gitTracker' | 'locationRoot'> & { readonly checkUnreferencedFiles: boolean },
): Promise<ValidationResult> {
  logger.debug(`  Using config-aware validation for: ${skillPath}`);
  const discovery = degradingDiscovery(root, logger, options.unread);
  const shared: SkillValidationSharedContext = {
    registries: options.registries,
    unreadable: degradingRegistry(root, logger, options.unread),
    // An audit only reads the trees it scans.
    outputs: [],
    skillFile: 'ships',
    checkUnreferencedFiles: checkUnreferencedFiles && { isDeclaredSkill: await resolveIsDeclaredSkill(root, discovery, options.registries) },
    locationRoot,
    // The project's declared eval suites, memoized per config root: no skill's report
    // counts a SIBLING skill's eval suite as an ordinary bundled file.
    projectSkills: await resolveProjectDeclaredEvalSuites(skillPath, discovery, options.registries),
    // The RUN's probe, not this call's: see {@link runSuiteProbe}.
    suiteProbe: suiteProbeForRun(),
    ...(gitTracker !== null && { gitTracker }),
  };
  // `{}`: audit resolves a file not admitted at its own boundary (`mergeResults`), under
  // the AUDITED project's `resources.validation`, never twice, never under a config found here.
  const packagingResult = await validateSkillForPackaging(skillPath, {}, config, 'source', shared);
  return packagingResultToValidationResult(skillPath, packagingResult, config.targets as readonly Target[] | undefined, locationRoot);
}

/**
 * Crawl a DISTRIBUTED skill's own directory for agent-instruction files and
 * append what it finds. Mutates `result`, like every other additive detector
 * pass in this command.
 *
 * Which trees count as distributed — and why the config's declaration is NOT the
 * discriminator any more — lives with the classifier in
 * `./audit/distributed-tree.ts` (`classifyScannedSkillTree`). In short: a repository that never adopted
 * VAT declares nothing, and an adopting repo's `include` globs never enumerate
 * its drafts and fixtures, so "not declared" swept up two populations of
 * ordinary repo source.
 *
 * Asked of a declared skill and a wild one alike: whether the project also declares
 * a skill says nothing about where that skill lives.
 *
 * @param crawlTree `false` when a plugin lane already crawled this subtree — see
 *   {@link SkillPlace}.
 */
async function appendDistributedTreeFindings(
  result: ValidationResult,
  skillPath: string,
  locationRoot: string,
  crawlTree: boolean,
): Promise<void> {
  appendIssues(result, await distributedTreeFindings(skillPath, locationRoot, crawlTree));
}

/**
 * Create audit command
 * Top-level command: vat audit [path]
 *
 * Publishes the report envelope through the one writer, and ends on the code
 * the written document derives — the rule every report verb shares: `OK` when
 * no finding is at error severity, `FINDINGS` when one is (a run that audited
 * zero files carries the writer's `RESOURCE_CHECK_BROKEN`), `ERROR` only when
 * the audit did not finish (`status: error`, with the refusal in `error.code`).
 * Warnings never move the exit code — audit has no `--strict`;
 * `validation.severity` is the dial that decides what counts.
 */
export function createAuditCommand(): Command {
  const audit = new Command('audit');

  audit
    .description('Audit Claude plugins, marketplaces, registries, and skills')
    .argument(
      '[git-url-or-path]',
      'Path or git URL to audit. An argument that names an existing file or directory is always treated as a path. Otherwise, URL forms: https://host/owner/repo.git[#ref[:subpath]], git@host:owner/repo.git, ssh://..., owner/repo (GitHub shorthand), or a GitHub web URL like https://github.com/owner/repo/tree/<ref>/<subpath>. Default: current directory.'
    )
    .option('--no-recursive', 'Disable recursive directory scanning (scans top level only; a plugin or marketplace you name still has what its manifest declares audited)')
    .option('--exclude <glob>', 'Exclude paths matching glob pattern (repeatable)', collectRepeated, [])
    .option('--include-artifacts', 'Include gitignored paths (build artifacts, dependencies) that are excluded by default')
    .option('--user', 'Audit user-level Claude resources (default: $CLAUDE_CONFIG_DIR or ~/.claude — scans plugins/, skills/, marketplaces/)')
    // `-v` means `--verbose` on every verb.
    .option('-v, --verbose', 'Show all scanned resources, including those without issues')
    .option('--warn-unreferenced-files', 'Warn about files not referenced in skill markdown')
    .option('--compat', 'Run compatibility analysis for each plugin (shows claude-code, claude-cowork, claude-chat support)')
    .option('--settings [file]', 'Check plugins against Claude settings (auto-discover or specify file; requires --compat)')
    .option('--debug', 'Enable debug logging')
    .action(async function (this: Command, targetPath: string | undefined) {
      // `--debug` is declared on both the root program and this command;
      // Commander binds it to the program, so the command's own `opts()`
      // arrives empty. Use `optsWithGlobals()` to merge both layers.
      await auditCommand(targetPath, this.optsWithGlobals() as AuditCommandOptions);
    })
    .addCommand(createAuditSettingsCommand())
    .addHelpText(
      'after',
      `
Description:
  Audits Claude plugins, marketplaces, registries, and Agent Skills for
  quality, correctness, and compatibility. Automatically detects resource
  type and validates accordingly. Outputs YAML report to stdout,
  errors/warnings to stderr.

  Supported resource types:
  - Plugin directories (.claude-plugin/plugin.json)
  - Marketplace directories (.claude-plugin/marketplace.json)
  - Registry files (installed_plugins.json, known_marketplaces.json)
  - Agent Skills (SKILL.md files)
  A directory with several of these manifests is audited as each of them.

  Path or URL to audit: resource directory, registry file, SKILL.md file,
  scan directory, or a git URL (HTTPS, SSH, GitHub shorthand, GitHub web URL).
  An argument naming an existing file or directory is always a path — bare
  owner/repo shorthand only applies when nothing of that name exists
  locally, so "vat audit plugins/arc" audits your directory and never
  contacts the network. When given a URL, VAT shallow-clones to a temp
  directory, audits, and cleans up on exit. See packages/cli/docs/audit.md
  for URL forms.
  Default: current directory
  Use --user to audit user-level installation automatically

  A directory is audited with everything beneath it, a plugin or a marketplace
  too: skills and plugins in it count wherever they sit and whatever its
  manifest lists. Use --exclude, or resources.exclude in the project's config,
  to leave some out.

  Name a plugin or a marketplace to check what it declares: from a directory
  above it, or with --user, a component file its manifest names that is not
  there, or a plugin source that is not, goes unreported.

  --user scope:
  - By default, scans $CLAUDE_CONFIG_DIR if set, otherwise ~/.claude.
  - Inside the chosen directory, scans:
    - plugins/ (installed plugins)
    - skills/ (standalone skills)
    - marketplaces/ (marketplace plugins)
  - Skips: projects/, logs/, cache/

  Multi-dir workflows:
    for dir in ~/.claude ~/.claude-personal; do
      CLAUDE_CONFIG_DIR="$dir" vat audit --user --verbose
    done
  (See packages/cli/docs/audit.md for details.)

Output:
  The report envelope every report verb publishes (YAML on stdout):
  - status: ok (no findings) | findings (at least one) | error (did not finish)
  - examined: files read; summary: findings by severity; gate: { strict: false }
  - findings: every finding, each with the file to open as 'location', once for
      each skill, plugin, marketplace or registry file that has it
  - data.root: the scan root every path is relative to (null for a git URL,
      whose data.provenance names the source instead)
  - data.counts: filesPassed / filesWithWarnings / filesWithErrors /
      pathsUnreadable; data.files: one row per file (status, summary,
      compatibility, settings); data.hierarchical: the --user grouping
  - error: { code, message } when status is error

  A run that audited ZERO files is not a pass: the report carries one
  non-overridable RESOURCE_CHECK_BROKEN finding and ends on exit 1.

Validation Behavior:
  Audit surfaces all validation issues for inspection.
  Unlike 'vat skills validate', audit:
  - NEVER applies validation.allow (allowed codes are always shown)
  - Respects validation.severity: a code set to 'ignore' is hidden; warnings
    and errors are both reported, each at its configured severity

  For gated validation that honours validation.allow, use: vat skills validate
  For the full list of codes and severity defaults, see: docs/validation-codes.md

  Default: Validates SKILL.md and all transitively linked markdown files
  --warn-unreferenced-files: Also report markdown in a skill's directory that
  nothing in the skill links to, for every skill, declared in a config or not.
  A file the skill's 'files:' ships, its test input, or one in node_modules/ is
  not reported. In a skill that a config declares, nor is another skill of that
  config; in one that no config declares, a file that git ignores is

Validation Checks:
  Errors (must fix):
  - Missing or invalid manifests/frontmatter
  - Schema validation failures
  - Broken links to other files (Skills only)
  - Reserved words in names (Skills only)
  - XML tags in frontmatter fields (Skills only)
  - Windows-style backslashes in paths (Skills only)

  Warnings (should fix):
  - Skill exceeds recommended length (>5000 lines)
  - With --compat: a declared target cannot or may not run the skill
    (COMPAT_TARGET_INCOMPATIBLE, COMPAT_TARGET_NEEDS_REVIEW); a plugin or a
    path the analysis could not look at (COMPAT_NOT_CHECKED)
  - With --compat --settings: something the plugin declares that the settings
    block (SETTINGS_POLICY_CONFLICT)

  Info (observations):
  - Unreferenced files detected (with --warn-unreferenced-files)
  - Capability observations — browser auth, local shell, or external CLI
    (CAPABILITY_BROWSER_AUTH, CAPABILITY_LOCAL_SHELL, CAPABILITY_EXTERNAL_CLI);
    with --compat, a skill declaring no targets (COMPAT_TARGET_UNDECLARED).
    See docs/validation-codes.md.

Gitignore-Aware Scanning:
  When scanning inside a git repository, paths matched by .gitignore are
  skipped by default. This excludes build artifacts (dist/), dependencies
  (node_modules/), and any other project-specific ignored paths without
  requiring a hardcoded list.

  Use --include-artifacts to scan gitignored paths (e.g., to audit a
  bundled marketplace plugin in dist/).

  User-supplied --exclude patterns are always applied on top, to all that the
  audit reaches, and are read from the directory you name (with --user, from
  plugins/ and skills/: 'cache/**', not 'plugins/cache/**'), a path outside it
  as '../dist/**': an excluded path is not counted in 'examined' and has no
  finding, but for what is wrong in the manifest of the plugin or marketplace you
  named, or in the SKILL.md you named. The directories no VAT crawl enters
  (node_modules/, .git/, coverage/, .turbo/, git worktrees) stay out under every flag, in or out of git.

Config-Aware Validation:
  The governing vibe-agent-toolkit.config.yaml is found by walking UP from
  the audited path, so a built bundle deep under dist/ is still governed by
  its project's config. Audit uses that project's build settings
  (linkFollowDepth, files, excludeReferencesFromBundle) to validate skills,
  which prevents false warnings for links the build pipeline resolves.

  Config-aware mode never applies validation.allow — audit always shows
  all issues — except to a file the scan could not read or parse
  (RESOURCE_UNREADABLE, RESOURCE_PARSE_LIMIT_EXCEEDED,
  RESOURCE_PARSE_WORKER_DIED), which resources.validation.allow excuses
  as in every other verb. validation.severity IS applied, from three
  scopes, least specific first:
    resources.validation.severity          project-wide (the same dial
                                           'vat resources validate' reads)
    skills.defaults.validation.severity    project-wide (skills, plugins and
                                           marketplaces alike)
    skills.config.<name>.validation...     that one skill

Exit Codes:
  0 - The audit finished and no finding is at error severity (warnings and
      informational findings are in the report, not the exit code).
  1 - The audit finished with at least one error-severity finding
      ('status: findings'), including zero files audited. A path inside the
      tree the scan could not read, a linked SKILL.md, manifest or registry that
      it did not follow, or a governing config that cannot be loaded, is
      SCAN_PATH_UNREADABLE (warning): the run is degraded, not failed, and the
      path is counted in data.counts.pathsUnreadable, never in 'examined'.
  2 - The audit did not finish ('status: error', the reason in error.code):
      USAGE_INVALID for a path that does not exist, a file no audit lane
      recognises, a git URL that does not parse, --user with no Claude
      config dir, --settings without --compat or together with --user, or a
      --settings file that does not exist; INPUT_UNREADABLE for a root
      directory the OS will not list, a git URL that would not clone, or a
      settings file (named or auto-discovered) the OS refuses, that does not
      parse, or that fails the settings schema; INTERNAL_ERROR for a defect
      in VAT.

Examples:
  $ vat audit ./plugins/              # Audit recursively (default)
  $ vat audit --user                  # Audit default ~/.claude (or $CLAUDE_CONFIG_DIR)
  $ CLAUDE_CONFIG_DIR=~/.claude-work vat audit --user   # Scan a custom Claude config dir
  $ vat audit --no-recursive ./dir/   # Top level only, but for what a named manifest declares
  $ vat audit --include-artifacts ./repo/   # Include gitignored paths
  $ vat audit --exclude "vendor/**" ./repo/   # Add extra exclusions
  $ vat audit --compat ./plugin/      # Include per-surface compatibility analysis
  $ vat audit https://github.com/octocat/Hello-World.git   # Audit a remote git repo
`
    );

  return audit;
}


/**
 * Which of the Claude install roots a `--user` run actually walks.
 *
 * The three roots read as siblings and are NOT: `marketplacesDir` is
 * `<claudeDir>/plugins/marketplaces`, i.e. INSIDE `pluginsDir`. A recursive walk
 * of `plugins/` already reaches every installed marketplace, so scanning
 * `marketplaces/` afterwards audited each marketplace-installed plugin and skill
 * a SECOND time, in a second result, under the identical `path:`. On one real
 * machine that turned 7 distinct agent-instruction files into 12 reported rows —
 * and it inflates every finding class, not one code, because the whole subject
 * is re-audited rather than one detector re-firing.
 *
 * The containment test is `isWithin`, the same one the provenance classifier
 * uses, so "inside" means the same thing on both sides and on Windows.
 *
 * Gated on `recursive`, and that is not defensive dressing: under
 * `--no-recursive` a walk of `plugins/` stops at its top level and never reaches
 * `marketplaces/`, so dropping the nested root there would replace a double
 * count with no coverage at all.
 *
 * Pure, and exported for that reason: the shape of the defect is "the list of
 * roots was wrong", which is assertable as a list.
 *
 * @internal Exported for unit testing only — not part of the public CLI API.
 */
export function userScanTargets(candidates: readonly string[], recursive: boolean): string[] {
  const resolved = candidates.map((dir) => safePath.resolve(dir));
  if (!recursive) return resolved;
  return resolved.filter(
    (dir) => !resolved.some((other) => other !== dir && isWithin(other, dir)),
  );
}

/**
 * Handle --user audit: scans ~/.claude/plugins, ~/.claude/skills, ~/.claude/marketplaces
 * and publishes the report with its `data.hierarchical` view. Calls process.exit() when done.
 */
async function auditUserDirectories(
  recursive: boolean,
  options: AuditCommandOptions,
  startTime: number,
  logger: ReturnType<typeof createLogger>
): Promise<void> {
  const { claudeDir, pluginsDir, skillsDir, marketplacesDir } = getClaudeUserPaths();
  // --user scans three sibling directories; they share ONE enclosing Claude
  // config dir, so that is the run's single stated root.
  const scanRoot = safePath.resolve(claudeDir);

  // Each install root is the operator's own configuration (`CLAUDE_CONFIG_DIR`/`HOME`), so it is
  // its own `within`; a probe the OS refuses is that root's source fault, never "not installed".
  const userRootPresent = (dir: string): boolean => pathPresent(dir, { follow: dir }, everywhere('source'), 'probe');
  const pluginsDirExists = userRootPresent(pluginsDir);
  const skillsDirExists = userRootPresent(skillsDir);
  const marketplacesDirExists = userRootPresent(marketplacesDir);

  if (!pluginsDirExists && !skillsDirExists && !marketplacesDirExists) {
    throw new CommandRefusalError(
      'USAGE_INVALID',
      `No user-level Claude directories found (plugins: ${pluginsDir}, skills: ${skillsDir}, marketplaces: ${marketplacesDir}). `
      + 'Claude plugins, skills and marketplaces have not been installed yet — set CLAUDE_CONFIG_DIR to the config dir to audit.',
    );
  }

  // The roots that exist, minus any one another already covers — see
  // {@link userScanTargets}. `marketplaces/` lives inside `plugins/`.
  const present = [
    ...(pluginsDirExists ? [pluginsDir] : []),
    ...(skillsDirExists ? [skillsDir] : []),
    ...(marketplacesDirExists ? [marketplacesDir] : []),
  ];
  const { results, compatMap } = await withAuditRun(scanRoot, async (run) => {
    const scanned: ValidationResult[] = [];
    const targets = userScanTargets(present, recursive);
    const runOptions = inAuditRun({ ...options, validation: undefined }, run, 'claudeSettings', scanRoot, targets);
    logger.debug(`Auditing user-level resources at: ${targets.join(', ')}`);
    appendAll(scanned, await auditTargets(targets, { recursive, options: runOptions, logger, locationRoot: scanRoot }));

    // The misconfiguration findings join the RESULTS, not only the hierarchy, so the envelope counts them.
    addMisconfigurationIssues(scanned, scanRoot, pluginsDir);
    // Run compatibility analysis if --compat flag is set; --settings is refused under --user.
    const userCompat = options.compat ? await runCompatAnalysis(scanned, logger, scanRoot, run.dispatcher, runOptions.excluded.isExcluded) : undefined;
    // What Claude installed is no project, so no config rates it: only that of a skill, for the skill's own findings.
    return { results: reportedResults(scanned, userCompat, { ...runOptions, validation: {} }, claudeDir, logger), compatMap: userCompat };
  });

  const verbose = options.verbose ?? false;
  const skillResults = results.filter((r: ValidationResult) => SKILL_RESULT_TYPES.has(r.type));
  const hierarchical = buildHierarchicalOutput(skillResults, verbose, scanRoot);
  const report = buildAuditDocument(results, {
    root: scanRoot,
    compatMap,
    verbose,
    hierarchical,
    durationMs: Date.now() - startTime,
  });
  const written = writeDocument('audit', report, 'yaml');
  if (verbose) {
    renderVerboseEvidence(results, scanRoot, logger);
  }
  logHierarchicalSummary({ results, written, data: report.data, root: scanRoot, verbose }, logger);
  process.exit(exitCodeForReport(written));
}

/** Skill resource types that can have per-skill validation config. */
const SKILL_RESULT_TYPES: ReadonlySet<ValidationResult['type']> = new Set([RESOURCE_TYPE_AGENT_SKILL]);

/**
 * The invocation scan root: the ONE base every `path` and `location` in a
 * report is expressed relative to.
 *
 * This is an ANCHOR, not a validation-policy boundary. Deliberately NOT
 * {@link deriveConfigRoot} — a config root is discovered per resource by
 * walking up, and a single `vat audit` spans many of them, so using it as the
 * anchor emits one document in many coordinate systems. The scan root is
 * whatever the operator pointed the command at, so it is well defined even
 * where no config or git root exists at all (auditing `~/.claude`, a plugin
 * cache, a bare directory of skills).
 *
 * A file target anchors at its containing directory, so its own `path` reads as
 * the bare filename rather than as an empty string.
 */
function deriveScanRoot(targetPath: string): string {
  const resolved = safePath.resolve(targetPath);
  // The operator's own target: its own `within`.
  const isDirectory = followedKindSync(resolved, resolved) === 'directory';
  return isDirectory ? resolved : safePath.resolve(resolved, '..');
}

/**
 * Derive the project root directory for config loading.
 *
 * Walks UP from the audit target through {@link auditedProjectRoot} — the same
 * discovery ladder (`vibe-agent-toolkit.config.yaml`, then `.git/`) that
 * `resolveSkillPackagingConfig` uses per skill, so the two cannot disagree about
 * which project governs a path.
 *
 * Never guessed by SHAPE: a built bundle's own directory is not its project
 * root. `null` (no config and no git anywhere above) falls back to the target.
 */
function deriveConfigRoot(targetPath: string | undefined): string {
  const start = targetPath === undefined ? currentDirectory() : deriveScanRoot(targetPath);
  return auditedProjectRoot(start) ?? start;
}

/**
 * Refuse a `--settings` the run would otherwise ignore, before any scan or clone.
 *
 * Every arm refuses rather than warning and exiting 0, matching the sibling verb
 * `audit settings --file <missing>`.
 *
 * @throws {CommandRefusalError} `USAGE_INVALID` for a flag the run cannot honour
 *   or a named file that is absent; `INPUT_UNREADABLE` for one the OS refuses
 */
function refuseUnusableSettingsFlag(options: AuditCommandOptions): void {
  if (options.settings === undefined || options.settings === false) return;
  if (!options.compat) {
    throw new CommandRefusalError('USAGE_INVALID', '--settings requires --compat: the settings check runs inside the compatibility analysis. Add --compat, or drop --settings.');
  }
  if (options.user) {
    throw new CommandRefusalError('USAGE_INVALID', '--settings is not supported with --user. Audit the plugin directory with --compat --settings instead, or drop --settings.');
  }
  if (typeof options.settings !== 'string') return;
  refuseUnreadableOperatorFile(safePath.resolve(options.settings), { origin: 'argument', message: `Path does not exist: ${safePath.resolve(options.settings)}` });
}

/**
 * The EffectiveSettings `--settings` asks the compat analysis to check against.
 * Called only under `--compat`; {@link refuseUnusableSettingsFlag} has already
 * refused every combination the run cannot honour.
 *
 * @throws {CommandRefusalError} `INPUT_UNREADABLE` when a settings file (named
 *   or auto-discovered) the OS refuses, does not parse, or fails its schema — the check cannot run
 */
async function resolveEffectiveSettings(
  options: AuditCommandOptions,
  scanPath: string,
): Promise<EffectiveSettings | undefined> {
  if (!options.settings) return undefined;
  const settingsFile = typeof options.settings === 'string' ? options.settings : undefined;
  try {
    return await readEffectiveSettings({ settingsFile, projectDir: scanPath });
  } catch (error) {
    throw new CommandRefusalError('INPUT_UNREADABLE', `Claude settings could not be loaded for --settings: ${errorMessageOf(error)}`, { cause: error });
  }
}

interface AuditAtPathOverrides {
  provenance?: Provenance;
  tempRoot?: string;
}

/**
 * Run the audit pipeline at `scanPath` and assemble the report, without
 * writing anything. The report states its coordinate system once
 * (`data.root`) and every `path`/`location` beneath it is relative to that root.
 *
 * The zero-files refusal is NOT here: the writer adds it from the registry's
 * denominator on the way out, as it does for every report verb.
 *
 * @internal Shared with the corpus runner, whose rows are this report; not part of the public CLI API.
 */
export function buildAuditReport(
  scanPath: string,
  options: AuditOptions,
  startTime: number,
  logger: ReturnType<typeof createLogger>,
): Promise<{
  results: ValidationResult[];
  report: CompletedAuditReport;
}> {
  return withAuditRun(deriveScanRoot(scanPath), (run) => auditReportInRun(run, scanPath, options, startTime, logger));
}

/** {@link buildAuditReport} inside its run: the scan and the compatibility lanes share its dispatcher. */
async function auditReportInRun(
  run: RunContext,
  scanPath: string,
  options: AuditOptions,
  startTime: number,
  logger: ReturnType<typeof createLogger>,
): Promise<{
  results: ValidationResult[];
  report: CompletedAuditReport;
}> {
  const recursive: boolean = options.recursive !== false;
  logger.debug(`Auditing resources at: ${scanPath}`);

  const scanRoot = deriveScanRoot(scanPath);
  const runOptions = inAuditRun(options, run, 'operatorPath', scanRoot, [scanRoot]);
  const scanned = await auditTargets([scanPath], { recursive, options: runOptions, logger, locationRoot: scanRoot });

  // Build config-aware context scoped to the single derived config root —
  // used by compat analysis to resolve the plugin-level `targets` union.
  // VAT's design: one config per project, no composition.
  //
  // Without --compat too: this is the lane that expands `skills.include` even when the scan
  // reached no SKILL.md under the config, and a refusal it meets is recorded as every other is.
  const projectRoot = deriveConfigRoot(scanPath);
  const vatContextForCompat = await buildVATProjectContext(projectRoot, logger, runOptions.unread, run.population);

  // Run compatibility analysis if --compat flag is set
  const compatMap = options.compat
    ? await runCompatAnalysis(scanned, logger, scanRoot, run.dispatcher, runOptions.excluded.isExcluded, await resolveEffectiveSettings(options, scanPath), vatContextForCompat)
    : undefined;
  const results = reportedResults(scanned, compatMap, runOptions, projectRoot, logger);

  const verbose = options.verbose ?? false;
  return {
    results,
    report: buildAuditDocument(results, {
      root: scanRoot,
      compatMap,
      verbose,
      hierarchical: null,
      durationMs: Date.now() - startTime,
    }),
  };
}

/**
 * What a run reports of the results it `found`, and of what the compat lanes did: {@link mergeResults}, by the config
 * of `projectRoot` where the options set no `validation`.
 */
function reportedResults(
  found: readonly ValidationResult[],
  compatMap: ReadonlyMap<string, PluginCompatEntry> | undefined,
  { unread, excluded, validation }: AuditRunOptions,
  projectRoot: string,
  logger: ReturnType<typeof createLogger>,
): ValidationResult[] {
  if (compatMap !== undefined) appendLaneFindings(found, compatMap, unread.locationRoot);
  return mergeResults(found, { unread, exclude: excluded, validation: auditedValidation(projectRoot, validation, logger), projectRoot });
}

/**
 * A URL audit's report: its run root is a random tempdir — not reproducible and
 * useless to a reader — so `data.root` is `null`, `data.provenance` states the
 * base instead (url @ ref @ commit), and any string still spelling the tempdir
 * is rewritten relative to the clone.
 */
export function urlAuditReport(report: CompletedAuditReport, provenance: Provenance, tempRoot: string): CompletedAuditReport {
  const rewritten = rewritePathsInResults(report, tempRoot);
  return { ...rewritten, data: { ...rewritten.data, root: null, provenance } };
}

/** An audit that ran: its report as it will be published, and what the stderr half reads beside it. */
interface BuiltAudit {
  readonly results: ValidationResult[];
  readonly report: CompletedAuditReport;
  readonly scanRoot: string;
  readonly logger: ReturnType<typeof createLogger>;
  readonly verbose: boolean;
  readonly startTime: number;
}

/**
 * Audit `scanPath` and build the report, without publishing it: a URL audit publishes it only
 * once its clone is disposed of, so a clone left behind is a warning IN the document.
 */
async function buildAuditAtPath(
  scanPath: string,
  options: AuditCommandOptions,
  overrides: AuditAtPathOverrides = {}
): Promise<BuiltAudit> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  const startTime = Date.now();
  const verbose = options.verbose ?? false;

  const { results, report } = await buildAuditReport(scanPath, { ...options, validation: undefined }, startTime, logger);
  const scanRoot = deriveScanRoot(scanPath);

  if (overrides.provenance !== undefined) {
    // The human half of the provenance: the machine half is `data.provenance`.
    logger.info(renderProvenanceHeader(overrides.provenance).trimEnd());
  }
  const published = overrides.provenance === undefined || overrides.tempRoot === undefined
    ? report
    : urlAuditReport(report, overrides.provenance, overrides.tempRoot);
  return { results, report: published, scanRoot, logger, verbose, startTime };
}

/**
 * Publish a built audit, with `added` findings the run learned of after building it.
 *
 * @returns What was published. The caller exits with the code it calls for.
 */
function publishAudit(built: BuiltAudit, added: readonly Finding[]): ReturnType<typeof writeDocument> {
  const { results, scanRoot, logger, verbose } = built;
  const report = withAddedFindings(built.report, added);
  const written = writeDocument('audit', report, 'yaml');
  if (verbose) {
    renderVerboseEvidence(results, scanRoot, logger);
  }
  handleAuditResults({ results, written, data: report.data, root: scanRoot, verbose }, logger);
  logger.debug(`Audit complete in ${Date.now() - built.startTime}ms`);
  return written;
}

async function runUrlAudit(rawInput: string, options: AuditCommandOptions): Promise<void> {
  let parsed: ReturnType<typeof parseGitUrl>;
  try {
    parsed = parseGitUrl(rawInput);
  } catch (error) {
    // The argument is the operator's, and it does not name a source.
    throw new CommandRefusalError('USAGE_INVALID', errorMessageOf(error), { cause: error });
  }
  const { value: built, leftover } = await withClonedRepo(
    parsed,
    { keepTempForDebug: options.debug === true },
    ({ targetDir, tempdir, provenance }) => {
      // Re-enter the audit pipeline against the cloned target. Strip --user
      // (it doesn't apply to URL audits).
      const innerOptions: AuditCommandOptions = { ...options, user: false };
      return buildAuditAtPath(targetDir, innerOptions, {
        provenance,
        tempRoot: tempdir,
      });
    }
  );
  // Only now, the clone disposed of: one it left behind is a warning in the document.
  const written = publishAudit(built, leftover === undefined ? [] : toFindings([leftoverIssueOf(leftover)]));
  process.exit(exitCodeForReport(written));
}

export async function auditCommand(
  targetPath: string | undefined,
  options: AuditCommandOptions
): Promise<void> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  const startTime = Date.now();

  resetAuditCaches();

  try {
    refuseUnusableSettingsFlag(options);

    // A local path always wins. `isGitUrl` accepts bare `owner/repo` GitHub
    // shorthand, which is indistinguishable from an ordinary two-segment
    // relative path (`plugins/arc`, `docs/guides`, `packages/cli`). Asking
    // the URL question first meant those never got audited — the command
    // cloned https://github.com/<that>.git instead, reaching out to the
    // network with a name derived from the caller's own directory layout.
    // Shorthand is a fallback for arguments that name nothing on disk.
    // The operator's own argument: its own `within`. A probe the OS refuses is its source fault,
    // never "names nothing on disk" — that would send a local path to the network.
    if (targetPath !== undefined && !pathPresent(targetPath, { follow: targetPath }, everywhere('source'), 'probe') && isGitUrl(targetPath)) {
      await runUrlAudit(targetPath, options);
      return;
    }

    // Commander sets options.recursive to false when --no-recursive is passed, true otherwise
    const recursive: boolean = options.recursive !== false;

    if (options.user) {
      await auditUserDirectories(recursive, options, startTime, logger);
      return;
    }

    const scanPath = targetPath ? safePath.resolve(targetPath) : currentDirectory();
    const unusable = await unusableRootRefusal(scanPath);
    if (unusable !== undefined) throw unusable;
    process.exit(exitCodeForReport(publishAudit(await buildAuditAtPath(scanPath, options), [])));
  } catch (error) {
    logger.debug(`Audit did not finish after ${Date.now() - startTime}ms`);
    endWithRefusal('audit', refusalCodeOf(error), error, 'yaml', AUDIT_GATE, NOTHING_FINISHED);
  }
}

/**
 * Why the ROOT argument cannot be audited at all, or `undefined` when the scan
 * may start.
 *
 * The exit-code contract every verb shares: a path that does not exist, or a
 * file no audit lane recognises, is the INVOCATION's mistake — a `USAGE_INVALID`
 * refusal (exit 2) before any scan, the same ending `vat resources validate` and
 * `vat skill review` give the same argument. Until this check the audit ran anyway and
 * published `UNKNOWN_FORMAT` as a finding at exit 1 with `filesScanned: 1`: a
 * typo in a CI step read as "the tree failed its gate", and the denominator
 * counted a file that was never there.
 *
 * 🚨 **And a root DIRECTORY the OS refuses to list**: nothing under it can be
 * examined, so it is an `INPUT_UNREADABLE` refusal, exit 2 like a missing path.
 *
 * ONLY the root. A sub-path inside a readable tree is never the invocation's
 * fault and stays a finding. Pinned by the `audit → error` rows of
 * `exit-codes.system.test.ts` and the `audit` row of
 * `exit-code-matrix-path-unlistable.system.test.ts`.
 */
async function unusableRootRefusal(scanPath: string): Promise<unknown> {
  let isDirectory: boolean;
  try {
    isDirectory = lstatSync(scanPath).isDirectory();
  } catch (error) {
    // Absent is the invocation's mistake; any other error (an `EACCES` parent) is
    // the input's refusal — never a scan that starts anyway.
    return classifyInputFault(scanPath, error, { origin: 'argument', message: `Path does not exist: ${scanPath}` });
  }
  if (isDirectory) return unlistableDirectoryRefusal(scanPath);
  if (detectFormat(scanPath) === RESOURCE_TYPE_AGENT_SKILL) return undefined;
  try {
    // A link to a plugin or a marketplace is audited as what it leads to; one to any other directory is not entered.
    const { plugin, marketplace } = manifestsAt(scanPath);
    if (plugin || marketplace || registryValidatorFor(scanPath, await followedKind(scanPath, scanPath)) !== undefined) return undefined;
  } catch (error) {
    return classifyInputFault(scanPath, error, { origin: 'argument', message: `Path does not exist: ${scanPath}` });
  }
  return new CommandRefusalError(
    'USAGE_INVALID',
    `Path is not a resource this command can audit (a SKILL.md, a plugin or marketplace directory, or a Claude registry file): ${scanPath}`,
  );
}

/** What every step of one audit is told. */
interface SubjectScan {
  readonly recursive: boolean;
  readonly options: AuditRunOptions;
  readonly logger: ReturnType<typeof createLogger>;
  /**
   * The invocation scan root: the ONE base every emitted `ValidationIssue.location` in this run is expressed relative
   * to. It is an ANCHOR, not a validation-policy boundary — per-skill governing-config discovery still decides packaging
   * rules, but it must never decide how a location reads, or a run spanning several configs emits one document in
   * several coordinate systems.
   */
  readonly locationRoot: string;
  readonly told: Told;
  /** What has been searched for agent-instruction files. */
  readonly claims: SubtreeClaims;
}

/** The manifests a directory has, readable or not. They alone say what it is, wherever the audit came to it from. */
interface Manifests {
  readonly plugin: boolean;
  readonly marketplace: boolean;
}

function manifestOf(dir: string, of: keyof Manifests): string {
  return safePath.resolve(dir, PLUGIN_MARKER, `${of}.json`);
}

/** Whether `dir` has a manifest. One that the system will not look for is thrown, never taken for absent. */
function hasManifest(dir: string, of: keyof Manifests): boolean {
  return followedKindSync(manifestOf(dir, of), dir) !== 'absent';
}

function manifestsAt(dir: string): Manifests {
  return { plugin: hasManifest(dir, 'plugin'), marketplace: hasManifest(dir, 'marketplace') };
}

/** What `path`, of the kind `kind`, is validated by when it is one of Claude's registry files. */
function registryValidatorFor(path: string, kind: FollowedPathKind): RegistryValidator | undefined {
  return kind === 'file' ? REGISTRY_VALIDATORS.get(basename(path)) : undefined;
}

/** The result of a path that is nothing the audit knows, `issues` being all that is wrong with it. */
function unknownResult(path: string, issues: ValidationIssue[]): ValidationResult {
  return { path, type: 'unknown', ...describeIssues(issues, 'unknown'), issues };
}

function unknownFormat(path: string, message: string, locationRoot: string): ValidationResult {
  const location = issueLocation(path, locationRoot);
  const fix = 'Name a plugin, a marketplace, a registry file or a SKILL.md; of a .claude-plugin/ with neither manifest, add the plugin.json or marketplace.json, or delete the .claude-plugin/';
  return unknownResult(path, [{ severity: 'error', code: 'UNKNOWN_FORMAT', message, ...(location === '' ? { link: '.' } : { location }), fix }]);
}

/**
 * The result of `path`, which is of the kind `kind` and is audited as a registry file or as nothing. Never as a directory:
 * git lists a link as a file, so one that is met may lead to any directory of the disk.
 */
async function auditRegistry(path: string, kind: FollowedPathKind, locationRoot: string): Promise<ValidationResult> {
  const validateRegistry = registryValidatorFor(path, kind);
  if (validateRegistry !== undefined) return await validateRegistry(path, { locationRoot });
  return unknownFormat(path, kind === 'absent' ? 'Path does not exist' : 'Not a file that the audit knows', locationRoot);
}

/** Whether a SKILL.md is there. One at the end of links VAT will not follow is: its own validation refuses it, at no cost to what is beside it. */
function isSkillThere(skillMd: string, dir: string): boolean {
  try {
    return followedKindSync(skillMd, dir) !== 'absent';
  } catch (error) {
    if (fsFaultOf(error)?.errno === LINK_CHAIN_REFUSED_CODE) return true;
    throw error;
  }
}

/** `result` with `issues` that are of its directory `dir`; they are said by themselves where a refusal left it no result. */
function withIssuesOf(dir: string, result: ValidationResult | undefined, issues: ValidationIssue[]): ValidationResult[] {
  if (result === undefined) return issues.length === 0 ? [] : [unknownResult(dir, issues)];
  appendIssues(result, issues);
  return [result];
}

/** What an audit was told of: one record, by where each is on disk, however many paths lead there. */
interface Told {
  /**
   * Each directory it was given and each that a marketplace it was told of lists, with what it holds as a marketplace, or that
   * its manifests are refused; the SKILL.md of each skill that a walk audited; and that of each skill that a plugin it was told
   * of ships and no walk met, until one does.
   */
  readonly places: Map<string, ToldPlace>;
  /** Each path that a marketplace lists, until it is looked at by it or another; with what the walk that met it leaves out. */
  readonly listed: Map<string, Walk['isExcluded']>;
}

type ToldPlace =
  | { readonly is: 'told'; readonly held: ClaudeMarketplaceInventory | undefined }
  | { readonly is: 'refused' }
  | { readonly is: 'audited' }
  | { readonly is: 'shipped'; readonly skillMd: string };

/**
 * Tell the audit of `dir`, by the path that `walk` has for it, and of the plugins it holds as a marketplace.
 *
 * @returns What the walk left out of it: a manifest, and the SKILL.md beside one, that git ignores. Of a directory the operator
 *   named, its manifest is audited whatever is excluded. `undefined` when its manifests are excluded: by another path they may
 *   not be. One whose manifests are refused is said by `saidAs`, the path that is listed, and so by every path to it
 */
async function tellOf(dir: string, scan: SubjectScan, walk: Walk, saidAs = dir): Promise<AuditScanSubject[] | undefined> {
  const { options: { purpose, unread, excluded }, told: { places } } = scan;
  const place = unread.placeOf(dir);
  if (places.get(place)?.is === 'told') return [];
  const manifests = await manifestsMet(dir, scan, saidAs);
  const kinds = (['plugin', 'marketplace'] as const).filter((of) => manifests[of] !== false);
  const isRefused = manifests.plugin === undefined && manifests.marketplace === undefined;
  // One that holds neither manifest is no plugin and no marketplace, and the walk left nothing of it out.
  const hasManifest = kinds.length > 0;
  const added: AuditScanSubject[] = [];
  if (hasManifest && !walk.met.has(`plugin ${dir}`)) {
    // Each manifest it has is excluded by this path, and the operator did not name it: by another path, they may not be.
    const isLeftOut = !excluded.bases.includes(dir) && kinds.every((of) => walk.isExcluded(manifestOf(dir, of)));
    if (isLeftOut) return undefined;
    added.push({ kind: 'plugin', dir });
  }
  const skillMd = safePath.resolve(dir, 'SKILL.md');
  const mayHoldSkill = hasManifest && !walk.met.has(`skill ${dir}`) && !walk.isExcluded(skillMd);
  if (mayHoldSkill && await orRecorded(skillMd, scan, () => promised(() => isSkillThere(skillMd, dir)))) {
    added.push({ kind: 'skill', dir, path: skillMd });
  }
  // Its remote plugins (git, npm) are declarations: they are not fetched.
  const held = manifests.marketplace === true
    ? await orRecorded(dir, scan, () => extractClaudeMarketplaceInventory(dir, { gitTrackerSource: gitTrackerForProjectRoot, purpose, skipUnexpected: true }))
    : undefined;
  places.set(place, isRefused ? { is: 'refused' } : { is: 'told', held });
  listThrough(dir, place, walk.isExcluded, scan);
  return added;
}

/**
 * List what the audit was not told of yet in the marketplace at `place`, by the paths through `path`, another than it was
 * told of: a plugin that is excluded by the one may not be by the other.
 */
function listThrough(path: string, place: string, isExcluded: Walk['isExcluded'], scan: SubjectScan, seen = new Set<string>()): void {
  const { options: { unread: { placeOf } }, told: { places, listed } } = scan;
  const at = places.get(place);
  if (at?.is !== 'told' || at.held === undefined || seen.has(place)) return;
  seen.add(place);
  for (const { path: held } of at.held.discovered.plugins) {
    const through = safePath.resolve(path, safePath.relative(at.held.path, held));
    if (isExcluded(through)) continue;
    if (places.get(placeOf(held))?.is === 'told') listThrough(through, placeOf(held), isExcluded, scan, seen);
    else listed.set(through, isExcluded);
  }
}

/** What the detectors say of the plugin or marketplace the audit was told of. One met from above is not judged by them. */
function detectorFindings(inv: ClaudePluginInventory | ClaudeMarketplaceInventory, locationRoot: string): ValidationIssue[] {
  const findings = inv.kind === 'marketplace' ? detectMarketplacePluginSourceMissing(inv, locationRoot) : [
    ...detectDeclaredButMissing(inv, locationRoot),
    ...detectPresentButUndeclared(inv, locationRoot),
    ...detectReferenceTargetMissing(inv, locationRoot),
    ...(inv.vendor === 'claude-code' ? detectSkillClaudePluginNameMismatch(inv, locationRoot) : []),
  ];
  // What the system refused to show is not known to be missing.
  const refused = new Set(inv.parseErrors.filter(({ unreadable }) => unreadable === true).map(({ path }) => issueLocation(path, locationRoot)));
  return findings.filter(({ location }) => location === undefined || !refused.has(location));
}

/**
 * Run `work` in the audit's one run, opened as every verb opens its run: each project root
 * the audit reaches is crawled once, under audit's ruling. Every crawl degrades, and a degraded
 * enumeration is a listing that never opens the projection store, so audit stores nothing; the
 * run declares it has no store (`projectionStore: 'none'`), so a skills lane's stored-document
 * question answers nothing without opening a home or taking a snapshot, and the lane reads and
 * scans the file itself, counted (`content.read`, `skillText.noStore`). The run's ignore
 * oracle is the repository's tracker the scan holds, so the repository is listed once.
 *
 * @param locationRoot - The invocation scan root, the run's home
 * @param work - The audit inside the run
 * @returns Whatever `work` returned
 */
export async function withAuditRun<T>(locationRoot: string, work: (run: RunContext) => Promise<T>): Promise<T> {
	const repositoryRoot = gitFindRoot(locationRoot);
	const gitTracker = repositoryRoot === null ? undefined : await getOrCreateGitTracker(repositoryRoot);
	return withRunContext({ verb: 'audit', projectionStore: 'none', root: locationRoot, tree: 'read-only', outputs: [], gitTracker, homeSettledListener: NO_HOME_SETTLED_LISTENER }, work);
}

/** The command's options inside `run`, which scans `targets`: what every step shares rides with them. */
function inAuditRun(options: AuditOptions, run: RunContext, purpose: AuditRunOptions['purpose'], locationRoot: string, targets: readonly string[]): AuditRunOptions {
	return { ...options, registries: runSkillRegistries(run), purpose, unread: new UnreadPaths(locationRoot), excluded: excludedBy(options.exclude ?? [], targets) };
}

/**
 * Audit each of `targets`, and what their walks did not meet of what they were told of: a listed plugin that is a link,
 * ignored by git or too deep, by a walk of its own, and last, for a walk has the first claim to search what is beneath it,
 * each skill that a plugin ships.
 */
async function auditTargets(targets: readonly string[], run: Omit<SubjectScan, 'told' | 'claims'>): Promise<ValidationResult[]> {
	const { options, logger, locationRoot } = run;
	const { placeOf } = options.unread;
	const told: Told = { places: new Map(), listed: new Map() };
	const scan: SubjectScan = { ...run, told, claims: new SubtreeClaims(placeOf, options.excluded.isExcluded, targets) };
	// The outermost first, for its walk meets those in it; and another path to one that was looked at once there is nothing else.
	const unmet = function* (): Generator<string> {
		while (told.listed.size > 0) {
			const isKnown = (path: string): boolean => told.places.get(placeOf(path))?.is === 'told';
			const [next] = [...told.listed].toSorted(([a], [b]) => Number(isKnown(a)) - Number(isKnown(b)) || placeOf(a).length - placeOf(b).length);
			if (next === undefined) return;
			const [path, isExcluded] = next;
			told.listed.delete(path);
			if (isKnown(path)) listThrough(path, placeOf(path), isExcluded, scan);
			else yield path;
		}
	};
	const results: ValidationResult[] = [];
	const audit = async (path: string): Promise<void> => appendAll(results, await auditSubject(path, scan));
	await forEachInOrder(targets, audit);
	await forEachInOrder(unmet(), audit);
	await forEachInOrder([...told.places.values()].flatMap((at) => (at.is === 'shipped' ? [at.skillMd] : [])), async (skillMd) =>
		appendAll(results, await orRecorded(skillMd, scan, async () => [await auditSkillIn(scan.claims, skillMd, options, logger, { gitTracker: await activeGitTracker(skillMd), locationRoot })]) ?? []));
	return results;
}

/**
 * Audit ONE path, degrading if the filesystem refuses it: the one the operator named, each `--user` target, and each plugin
 * of a marketplace that the walk of it did not meet. What the environment refuses is a finding, and costs its own subject
 * and nothing else; the walk of a directory guards each thing it finds besides.
 */
async function auditSubject(scanPath: string, scan: SubjectScan): Promise<ValidationResult[]> {
	const { options, logger, locationRoot } = scan;
	return await orRecorded(scanPath, scan, async () => {
		if (detectFormat(scanPath) === RESOURCE_TYPE_AGENT_SKILL) {
			return [await auditSkill(scanPath, options, logger, { gitTracker: await activeGitTracker(scanPath), locationRoot, crawlTree: true })];
		}
		// `scanPath` is crawled beneath the run's scan root: its links are read before the kernel follows them.
		const kind = await followedKind(scanPath, locationRoot);
		return kind === 'directory' ? scanDirectory(safePath.resolve(scanPath), scan) : [await auditRegistry(scanPath, kind, locationRoot)];
	}) ?? [];
}

/**
 * What `work` on `part` answers. When the filesystem refuses it: `undefined`, with the refused path in the run's
 * record. A defect in a validator is thrown on, never taken for a refusal.
 */
async function orRecorded<T>(part: string, { options, logger }: Pick<SubjectScan, 'options' | 'logger'>, work: () => Promise<T>): Promise<T | undefined> {
	try {
		return await work();
	} catch (error) {
		if (fsFaultOf(error) === undefined) throw error;
		logger.debug(`Unreadable: ${part}`);
		options.unread.refuse(part, error);
		return undefined;
	}
}

/**
 * Resolve the config-layer targets to pass to `analyzeCompatibility` for a
 * single plugin directory.
 *
 * Strategy for multi-skill plugins: take the **union** of every in-plugin
 * skill's `targets`. Rationale — a plugin is only "covered" for a target when
 * it can satisfy every skill it ships, so the plugin-level declaration should
 * include any target that any of its skills declares. This mirrors how the
 * verdict engine treats the plugin as a whole rather than slicing
 * capabilities per-skill. Skills that omit `targets` contribute nothing
 * (their declaration is silent, not zero).
 *
 * Returns `undefined` when there is no config context, no skills in the
 * plugin, or no skill declares targets — which preserves the pre-existing
 * behavior (plugin.json / marketplace.json wins; otherwise undeclared).
 */
function resolveConfigTargetsForPlugin(
  pluginDir: string,
  vatContext: VATProjectContext | null,
): Target[] | undefined {
  if (vatContext === null) return undefined;

  const pluginDirAbs = safePath.resolve(pluginDir);
  const union = new Set<Target>();

  for (const [skillPathAbs, packagingConfig] of vatContext.skillConfigs) {
    const rel = safePath.relative(pluginDirAbs, skillPathAbs);
    // Skill lives inside the plugin directory iff the relative path neither
    // climbs out nor (on Windows, cross-drive) comes back absolute.
    if (rel === '' || relativeEscapesRoot(rel)) continue;

    const skillTargets = packagingConfig.targets;
    if (skillTargets === undefined) continue;
    for (const t of skillTargets) {
      union.add(t);
    }
  }

  return union.size === 0 ? undefined : [...union];
}

/** What the settings check compared and what it could not — the checker's own answer, paths absolute. */
type SettingsCheck = Awaited<ReturnType<typeof checkSettingsCompatibility>>;

/**
 * The `compatibility:` block when the analyzer produced no verdicts: it says
 * so, in the document, rather than the block being absent.
 *
 * Reserved for a PLUGIN-WIDE failure — no valid `plugin.json`, a root that
 * cannot be listed. A single file the analyzer cannot read, list or parse is
 * NOT this: the analyzer names it under its own `CompatibilityResult.unchecked`
 * and analyzes every other file, so its verdicts are over fewer files than the
 * plugin ships and the document says which.
 */
interface CompatibilityUnavailable {
  analyzed: false;
  /** The analyzer's own message, with the refused path root-relative. */
  reason: string;
}

/** What the `compatibility:` block can hold. */
type CompatibilityBlock = CompatibilityResult | CompatibilityUnavailable;

/**
 * One plugin's entry in the compat map: what each lane the operator asked for
 * produced. The two lanes are INDEPENDENT — the settings check is present iff
 * the run asked for `--settings`, whether or not the analyzer succeeded.
 */
interface PluginCompatEntry {
  compat: CompatibilityBlock;
  settings?: SettingsCheck;
}

/**
 * Run compatibility analysis on plugin results and return a map of path -> PluginCompatEntry.
 * Non-plugin results are skipped silently.
 * When effectiveSettings is provided, also runs settings conflict detection.
 *
 * `locationRoot` is the invocation scan root: the ONE base every emitted
 * evidence `location.file` is relative to. One audit run spans many plugin
 * directories, so anchoring evidence at each plugin would mix coordinate
 * systems in a single document.
 *
 * When vatContext is provided, config-layer `targets` declarations are
 * threaded through to the analyzer so `vat audit .` inside a VAT project
 * matches `vat skills validate` verdicts. See
 * {@link resolveConfigTargetsForPlugin} for the multi-skill union strategy.
 *
 * @internal Exported for integration testing only — not part of the public CLI API.
 */
export async function runCompatAnalysis(
  results: ValidationResult[],
  logger: ReturnType<typeof createLogger>,
  locationRoot: string,
  dispatcher: ParseDispatcher,
  isExcluded: (path: string) => boolean,
  effectiveSettings?: EffectiveSettings,
  vatContext: VATProjectContext | null = null,
): Promise<Map<string, PluginCompatEntry>> {
  const compatMap = new Map<string, PluginCompatEntry>();

  // In order: each plugin's explanations go to the logger as it is analyzed.
  // Both lanes parse on the run's one dispatcher, which the scan parsed on too.
  await forEachInOrder(results, async (result) => {
    if (result.type !== RESOURCE_TYPE_CLAUDE_PLUGIN || isExcluded(result.path)) return;

    const entry: PluginCompatEntry = {
      compat: await analyzeOrExplain(result.path, locationRoot, vatContext, logger, { dispatcher, isExcluded }),
    };
    if (effectiveSettings !== undefined) {
      entry.settings = await settingsVerdict(result.path, effectiveSettings, locationRoot, logger, { dispatcher, isExcluded });
    }
    compatMap.set(result.path, entry);
  });

  return compatMap;
}

/** The entry of a plugin's own result: a marketplace that is its own plugin has a result at the same path. */
function compatEntryOf(result: ValidationResult, compatMap: ReadonlyMap<string, PluginCompatEntry>): PluginCompatEntry | undefined {
  return result.type === RESOURCE_TYPE_CLAUDE_PLUGIN ? compatMap.get(result.path) : undefined;
}

/**
 * Say what the lanes found, and what they could not look at, as findings of each plugin's own
 * result — so the envelope's status, the row's status and the file counts say what the
 * `compatibility:` and `settings:` blocks say.
 */
function appendLaneFindings(results: readonly ValidationResult[], compatMap: ReadonlyMap<string, PluginCompatEntry>, locationRoot: string): void {
  for (const result of results) {
    const entry = compatEntryOf(result, compatMap);
    if (entry === undefined) continue;
    appendIssues(result, compatLaneIssues(issueLocation(result.path, locationRoot) || '.', {
      compatibility: entry.compat,
      ...(entry.settings !== undefined && { settings: renderSettingsBlock(entry.settings, locationRoot) }),
    }));
  }
}

/**
 * The analyzer's result for one plugin, or — when it threw for a reason that is
 * the plugin's — that reason, said on stderr and carried into the document.
 * Compat analysis is best-effort per plugin: a plugin it could not analyze is
 * reported as exactly that, never as a plugin with no `compatibility:` block.
 * A VAT defect (a broken parser install) is not the plugin's:
 * `classifyCompatibilityFailure` rethrows it, and the audit fails loud.
 */
async function analyzeOrExplain(
  pluginDir: string,
  locationRoot: string,
  vatContext: VATProjectContext | null,
  logger: ReturnType<typeof createLogger>,
  { dispatcher, isExcluded }: { readonly dispatcher: ParseDispatcher; readonly isExcluded: (path: string) => boolean },
): Promise<CompatibilityBlock> {
  try {
    logger.debug(`Running compatibility analysis for: ${pluginDir}`);
    const configTargets = resolveConfigTargetsForPlugin(pluginDir, vatContext);
    const analyzeOptions = configTargets === undefined ? undefined : { configTargets };
    return await analyzeCompatibility(pluginDir, locationRoot, dispatcher, isExcluded, analyzeOptions);
  } catch (err) {
    classifyCompatibilityFailure(err);
    const refused = typeof (err as { path?: unknown }).path === 'string' ? (err as { path: string }).path : undefined;
    const raw = err instanceof Error ? err.message : String(err);
    const named = refused === undefined ? '' : issueLocation(refused, locationRoot) || '.';
    const said = refused === undefined ? raw : withRelativePath(raw, refused, locationRoot);
    // The system names the path it refused; a parser, or a read of an open file, does not.
    const reason = said.includes(named) ? said : `${named}: ${said}`;
    logger.warn(`Compatibility analysis could not run for ${issueLocation(pluginDir, locationRoot) || '.'}: ${reason}`);
    return { analyzed: false, reason };
  }
}

/**
 * One plugin's settings verdict: the checker's conflicts and the paths it
 * never saw — and, when the checker itself fails for a reason that is the
 * plugin's, the plugin as the one thing unchecked, rather than no `settings:`
 * block at all. A VAT defect is rethrown by `classifyCompatibilityFailure`.
 */
async function settingsVerdict(
  pluginDir: string,
  effectiveSettings: EffectiveSettings,
  locationRoot: string,
  logger: ReturnType<typeof createLogger>,
  { dispatcher, isExcluded }: { readonly dispatcher: ParseDispatcher; readonly isExcluded: (path: string) => boolean },
): Promise<SettingsCheck> {
  try {
    return await checkSettingsCompatibility(pluginDir, effectiveSettings, dispatcher, isExcluded);
  } catch (settingsErr) {
    classifyCompatibilityFailure(settingsErr);
    const reason = settingsErr instanceof Error ? settingsErr.message : String(settingsErr);
    logger.warn(`Settings compatibility could not be checked for ${issueLocation(pluginDir, locationRoot) || '.'}: ${reason}`);
    return { conflicts: [], unchecked: [{ path: pluginDir, reason }] };
  }
}

/** A path the settings check never compared, as the report renders it. */
interface SettingsUncheckedEntry {
  /** Root-relative, like every other location in the document. */
  path: string;
  reason: string;
}

/** The `settings:` block as the report renders it. */
interface SettingsBlock {
  /** `false` when a conflict was found OR when anything went unchecked — never "fine by omission". */
  compatible: boolean;
  conflicts: SettingsCheck['conflicts'];
  /** Present only when non-empty: what the check never saw, and why. */
  unchecked?: SettingsUncheckedEntry[];
}

/** A file entry with the compat lanes' blocks attached. */
type ResultWithCompat = ValidationResult & { compatibility?: CompatibilityBlock; settings?: SettingsBlock };

/**
 * The `settings:` block for one plugin, every path anchored at `locationRoot`.
 * `compatible` is derived from BOTH halves: zero conflicts over a skill the
 * check never read is not compatibility, it is silence.
 */
function renderSettingsBlock(check: SettingsCheck, locationRoot: string): SettingsBlock {
  const settings: SettingsBlock = {
    compatible: check.conflicts.length === 0 && check.unchecked.length === 0,
    conflicts: check.conflicts,
  };
  if (check.unchecked.length > 0) {
    settings.unchecked = check.unchecked.map(({ path, reason }) => ({
      path: issueLocation(path, locationRoot) || '.',
      reason: withRelativePath(reason, path, locationRoot),
    }));
  }
  return settings;
}

/**
 * Merge compatibility analysis results into validation result output objects.
 * Returns an array of plain objects ready for YAML serialization.
 * A plugin the run asked `--settings` about gets a `settings:` block, whatever
 * the analyzer did.
 */
function mergeCompatIntoResults(
  results: ValidationResult[],
  compatMap: Map<string, PluginCompatEntry>,
  locationRoot: string,
): ResultWithCompat[] {
  return results.map(r => {
    const entry = compatEntryOf(r, compatMap);
    if (entry === undefined) return r;
    const merged: ResultWithCompat = { ...r, compatibility: entry.compat };
    if (entry.settings !== undefined) merged.settings = renderSettingsBlock(entry.settings, locationRoot);
    return merged;
  });
}

/**
 * Apply compatibility data to results if a compatMap is provided and non-empty.
 * Returns the original results array when no compat data is available.
 */
function applyCompatMap(
  results: ValidationResult[],
  compatMap: Map<string, PluginCompatEntry> | undefined,
  locationRoot: string,
): ResultWithCompat[] {
  if (compatMap !== undefined && compatMap.size > 0) {
    return mergeCompatIntoResults(results, compatMap, locationRoot);
  }
  return results;
}

/**
 * `compatibility.evidence` is published only under `--verbose`. Producing the
 * field at all (even as `[]`) would clutter terse YAML; the key is omitted.
 */
function stripCompatEvidence(compat: CompatibilityBlock): CompatibilityBlock {
  const out: Record<string, unknown> = { ...compat };
  delete out['evidence'];
  return out as unknown as CompatibilityBlock;
}

/** One `data.files[]` row: what the file is and how its findings are distributed — its findings are the envelope's. */
interface AuditFileRow {
  path: string;
  type: ValidationResult['type'];
  status: 'ok' | 'findings';
  summary: SeverityCounts;
  compatibility?: CompatibilityBlock;
  settings?: SettingsBlock;
}

/** What `vat audit` publishes under `data` — the TS twin of `AUDIT_REPORT_SCHEMA`'s data, which the writer validates against. */
export interface AuditData {
  root: string | null;
  provenance: Provenance | null;
  counts: FileStatusCounts;
  files: AuditFileRow[];
  hierarchical: HierarchicalOutput | null;
}

export type AuditReport = Report<AuditData>;

/** A report the audit FINISHED — the only kind its builder produces. */
export type CompletedAuditReport = OkReport<AuditData> | FindingsReport<AuditData>;

/** What the stderr half reads: the published report, and the data and results behind it. */
interface AuditOutcomeView {
  results: ValidationResult[];
  /** The report as written — the writer may have added the run's refusal finding. */
  written: AuditReport;
  data: AuditData;
  /** The scan root the results' absolute paths are relative to. */
  root: string;
  verbose: boolean;
}

/** Everything {@link buildAuditDocument} needs beyond the results. */
interface AuditDocumentContext {
  /** The scan root every path and location is relative to. */
  root: string;
  compatMap: Map<string, PluginCompatEntry> | undefined;
  verbose: boolean;
  /** `--user` only. */
  hierarchical: HierarchicalOutput | null;
  durationMs: number;
}

/**
 * A result's row. `status` and `summary` are re-derived from its FINAL issue
 * list here — a producer that appended findings after publishing its counts
 * cannot leave the row describing the list as it was.
 */
function fileRow(result: ResultWithCompat, root: string, verbose: boolean): AuditFileRow {
  const row: AuditFileRow = { path: relativizePath(result.path, root), type: result.type, ...summarizeIssues(result.issues) };
  if (result.compatibility !== undefined) row.compatibility = verbose ? result.compatibility : stripCompatEvidence(result.compatibility);
  if (result.settings !== undefined) row.settings = result.settings;
  return row;
}

/**
 * Every file's findings, flattened, each naming the file to open. A finding a
 * validator published without a `location` inherits its file's row path, so a
 * consumer never has to join a finding back to the row it came from.
 */
function auditFindings(results: readonly ValidationResult[], root: string): Finding[] {
  return toFindings(results.flatMap((result) => result.issues.map((issue) =>
    issue.location === undefined ? { ...issue, location: relativizePath(result.path, root) } : issue)));
}

/**
 * Assemble the report envelope from the per-file results.
 *
 * ONE builder for the directory lane, the `--user` lane and the corpus scan's
 * per-plugin document, so none of them can publish a status or a count the
 * others would not. `examined` is the files READ — a refused path is counted
 * in `data.counts.pathsUnreadable` and nowhere else — and the writer turns a
 * zero into the run's `RESOURCE_CHECK_BROKEN` finding.
 *
 * @param results - One result per audited file or refused path
 * @param context - The root, the compat lanes' output and the `--user` view
 * @returns The report, before the writer's run-integrity pass
 */
export function buildAuditDocument(results: readonly ValidationResult[], context: AuditDocumentContext): CompletedAuditReport {
  const { root, compatMap, verbose, hierarchical, durationMs } = context;
  const { examined, counts } = countFilesByStatus(results);
  return buildReport<AuditData>({
    examined,
    findings: auditFindings(results, root),
    data: {
      // Stated once, and the only absolute path in the document.
      root,
      provenance: null,
      counts,
      files: applyCompatMap([...results], compatMap, root).map((result) => fileRow(result, root, verbose)),
      hierarchical,
    },
    gate: AUDIT_GATE,
    durationMs,
  });
}

/**
 * Maps a CAPABILITY_* observation code to the family of pattern IDs whose
 * evidence supports that capability claim. Returns a predicate that matches
 * any evidence record belonging to the family.
 */
function evidencePredicateForCode(code: string): ((e: EvidenceRecord) => boolean) | null {
  switch (code) {
    case 'CAPABILITY_LOCAL_SHELL':
      return e => (
        e.patternId === 'FENCED_SHELL_BLOCK' ||
        e.patternId === 'ALLOWED_TOOLS_LOCAL_SHELL' ||
        e.patternId === 'PROSE_LOCAL_SHELL_TOOL_REFERENCE' ||
        e.patternId === 'HOOK_COMMAND_INVOKES_BINARY' ||
        e.patternId.startsWith('SCRIPT_FILE_')
      );
    case 'CAPABILITY_EXTERNAL_CLI':
      return e => e.patternId.startsWith('EXTERNAL_CLI_');
    case 'CAPABILITY_BROWSER_AUTH':
      return e => e.patternId.startsWith('BROWSER_AUTH_');
    default:
      return null;
  }
}

/** Format an evidence record as a single rendering line. */
function formatEvidenceLine(ev: EvidenceRecord): string {
  const loc = ev.location.line === undefined
    ? ev.location.file
    : `${ev.location.file}:${ev.location.line}`;
  return `    evidence: [${ev.patternId}] at ${loc} — ${ev.matchText}`;
}

/** Render the evidence supporting a single CAPABILITY_* issue. */
function renderIssueEvidence(
  issue: ValidationIssue,
  evidenceSources: EvidenceRecord[],
  logger: ReturnType<typeof createLogger>,
): void {
  const predicate = evidencePredicateForCode(issue.code);
  if (!predicate) return;
  const matched = evidenceSources.filter(predicate);
  if (matched.length === 0) return;
  logger.info(`  ${formatFindingLine(issue)}`);
  for (const ev of matched) {
    logger.info(formatEvidenceLine(ev));
  }
}

/**
 * The name a findings block is headed with — never the empty string.
 *
 * `issueLocation` answers "where is this, relative to the scan root", and for a
 * result that IS the scan root (auditing a plugin directory produces exactly
 * that) the honest relative path is `''`. Rendered straight into a heading, that
 * produced ` — 2 warnings:` — the operator was told a nameless something had two
 * warnings and then, because warnings collapse at default verbosity, shown
 * neither. Fall back in decreasing order of usefulness to the reader:
 *
 *  1. the relative path, whenever there is one (the common case, unchanged);
 *  2. the resource's own name from metadata already on the result — for a plugin
 *     or skill this is the most recognisable subject there is;
 *  3. the last path segment, i.e. the scanned directory's own name;
 *  4. `'.'`, the minimum honest way to say "the root you pointed me at".
 *
 * Every step reads data already in hand — no new I/O, and no re-deriving a path
 * the caller already resolved.
 */
function findingSubject(result: ValidationResult, root: string): string {
  const location = issueLocation(result.path, root);
  if (location !== '') return location;
  const name = result.metadata?.name;
  if (name !== undefined && name !== '') return name;
  // `basename` is empty for a filesystem root ('/' or 'C:\'), which is the only
  // case left that '.' has to cover.
  const directoryName = basename(result.path);
  return directoryName === '' ? '.' : directoryName;
}

/**
 * Render supporting evidence beneath each CAPABILITY_* issue when the
 * audit was invoked with --verbose. Evidence comes from the validation
 * result itself (per-file SKILL evidence) and from any attached
 * `compatibility.evidence` (plugin-level scanner output).
 */
function renderVerboseEvidence(
  results: Array<ValidationResult & { compatibility?: CompatibilityResult }>,
  root: string,
  logger: ReturnType<typeof createLogger>,
): void {
  for (const result of results) {
    const capabilityIssues = (result.issues ?? []).filter((i: ValidationIssue) =>
      i.code.startsWith('CAPABILITY_'),
    );
    if (capabilityIssues.length === 0) continue;

    const evidenceSources: EvidenceRecord[] = [
      ...(result.evidence ?? []),
      ...(result.compatibility?.evidence ?? []),
    ];
    if (evidenceSources.length === 0) continue;

    logger.info(`\n${findingSubject(result, root)} — supporting evidence:`);
    for (const issue of capabilityIssues) {
      renderIssueEvidence(issue, evidenceSources, logger);
    }
  }
}

/**
 * The verdict line over a run the writer refused (it derives and prints the
 * refusal itself, ABOVE this line), so "Audit successful: 0 file(s) passed" never
 * sits beside it (invariant 6 of `run-integrity.ts`). Both stderr lanes call it first.
 *
 * @returns Whether the run was refused, so the caller skips its verdict line
 */
function logRunIntegrity(
  written: AuditReport,
  logger: ReturnType<typeof createLogger>,
): boolean {
  if (!written.findings.some((finding) => finding.code === RUN_INTEGRITY_CODE)) return false;
  logger.error(`⚠️ Not a verdict: the refusal above is this audit's result (${written.examined} files audited)`);
  return true;
}

/**
 * The stderr line for the settings lane: how many conflicts it found and how
 * many paths it never compared, across every plugin in the document.
 *
 * 🚩 This read `f.compatibility?.settingsConflicts` — a field the renderer had
 * already moved out into the `settings:` block — so the count was 0 on every
 * run and the line never printed. It reads the rendered block now, the same
 * one the YAML carries, and it counts the unchecked half too: a run that
 * skipped a skill says so without `--debug`.
 */
function logSettingsTotals(
  files: ReadonlyArray<{ compatibility?: CompatibilityBlock; settings?: SettingsBlock }>,
  logger: ReturnType<typeof createLogger>,
): void {
  let conflicts = 0;
  let unchecked = 0;
  // The compat lane's own unchecked paths — a plugin the analyzer could only
  // partly read is in the document under `compatibility.unchecked`, and this is
  // the one line that keeps it from being silent on the human channel while the
  // settings lane says its half. `analyzed: false` has no list: it is the
  // plugin-wide failure, and the `reason` line already says so.
  let compatUnchecked = 0;
  for (const { compatibility, settings } of files) {
    conflicts += settings?.conflicts.length ?? 0;
    unchecked += settings?.unchecked?.length ?? 0;
    if (compatibility !== undefined && 'unchecked' in compatibility) compatUnchecked += compatibility.unchecked.length;
  }
  if (conflicts > 0) {
    logger.error(`⚠ ${conflicts} settings conflict(s) found — see 'settings' section in YAML output`);
  }
  if (unchecked > 0) {
    logger.error(`⚠ ${unchecked} path(s) the settings check could not compare — see 'settings.unchecked' in YAML output`);
  }
  if (compatUnchecked > 0) {
    logger.error(`⚠ ${compatUnchecked} path(s) the compatibility analysis could not read — see 'compatibility.unchecked' in YAML output`);
  }
}

/** What the summary line adds for paths the audit could not read, which no file count has. */
function unreadNote({ pathsUnreadable }: FileStatusCounts): string {
  return pathsUnreadable > 0 ? `, and ${pathsUnreadable} path(s) it could not read` : '';
}

/**
 * The human channel for the directory lane, read off the WRITTEN report — the
 * file counts, and the findings of the files that carry an actionable one. Which
 * line it is, the findings decide: an unreadable path is in no file count. The
 * exit code is not decided here: the caller ends on `exitCodeForReport`.
 */
function handleAuditResults(
  { results, written, data, root, verbose }: AuditOutcomeView,
  logger: ReturnType<typeof createLogger>,
): void {
  const {
    filesWithErrors: errorCount,
    filesWithWarnings: warningCount,
    filesPassed: successCount,
  } = data.counts;

  logSettingsTotals(data.files, logger);

  if (logRunIntegrity(written, logger)) {
    // Rendered above; there is no file verdict to print over zero files.
  } else if (results.some(hasErrors)) {
    logger.error(`Audit found ${errorCount} file(s) with errors${unreadNote(data.counts)}`);
    logFindingsForStatus(results, hasErrors, root, logger.error.bind(logger), verbose);
  } else if (results.some(hasOnlyWarnings)) {
    logger.info(`Audit passed with warnings: ${warningCount} file(s)${unreadNote(data.counts)}`);
    logFindingsForStatus(results, hasOnlyWarnings, root, logger.info.bind(logger), verbose);
  } else {
    // `ok` over info findings still means "nothing actionable", NOT "nothing
    // to see" — name them or the YAML and the stderr line disagree.
    const withFindings = countResultsWithFindings(results);
    logger.info(
      withFindings > 0
        ? `Audit successful: ${successCount} file(s) passed (${withFindings} with informational findings)`
        : `Audit successful: ${successCount} file(s) passed`,
    );
  }

  renderAuditFooter(results, logger);
}

/**
 * Render the skill-quality checklist footer when audit results contain
 * skill-level findings (warnings/errors on SKILL.md files) or when any of
 * the newer skill-quality codes fired.
 */
function renderAuditFooter(
  results: ValidationResult[],
  logger: ReturnType<typeof createLogger>,
): void {
  const emittedCodes = new Set<string>();
  let hasSkillFindings = false;

  for (const result of results) {
    const isSkill = result.type === RESOURCE_TYPE_AGENT_SKILL;
    for (const issue of result.issues) {
      emittedCodes.add(issue.code);
      if (isSkill && (issue.severity === 'error' || issue.severity === 'warning')) {
        hasSkillFindings = true;
      }
    }
  }

  renderSkillQualityFooter(logger, hasSkillFindings, emittedCodes);
}

/**
 * The stderr findings report for a set of audit results — the HUMAN channel.
 *
 * Deliberately NOT the YAML document. `vat audit` publishes a machine-readable
 * report on stdout that CI and tooling parse, and that document carries every
 * finding at every verbosity; this stream is read by a person, and on a 90-skill
 * corpus it printed 26,480 lines, 3,480 of them occurrences of a single
 * high-cardinality warning code. The two channels answer different questions, so
 * only this one collapses.
 *
 * Which findings render in full is not decided here — it is
 * {@link issuesToRenderAtVerbosity}, shared with the other findings-reporting
 * verbs so `vat audit`, `vat skills validate` and `vat skills build` cannot drift
 * onto three answers again. Errors always render; warnings and info collapse
 * unless `verbose`; allow-listed findings never render.
 *
 * The severity breakdown on each file's heading is load-bearing, not decoration.
 * For a warning-only file at default verbosity that heading is the ENTIRE report
 * for that file, so dropping the counts would turn the collapse into silence —
 * the failure direction `issue-rendering.ts` exists to prevent. The trailing
 * line names the collapsed total and both ways to see it, for the same reason.
 *
 * That trailing line points at "the report on stdout" and names no format, since
 * the same verb publishes YAML or JSON. It is only true of a verb whose document
 * lists every finding, so the sentence is shared rather than re-spelled (see
 * `formatCollapsedFindingsHint`). A verb that publishes counts alone must not
 * use it: there, it would send a CI consumer to a document that cannot answer
 * the question.
 *
 * Pure: takes results, returns lines. It reads `issues` and never rewrites it,
 * because `buildAuditAtPath` builds the YAML document from the very same array.
 *
 * @internal Exported for unit testing only — not part of the public CLI API.
 */
export function formatAuditFindingsLines(
  results: readonly ValidationResult[],
  root: string,
  verbose: boolean,
): string[] {
  const lines: string[] = [];
  let collapsed = 0;

  for (const result of results) {
    const rendered = issuesToRenderAtVerbosity(result.issues, verbose);
    // What --verbose WOULD show, minus what this verbosity shows. Derived from
    // the policy rather than re-stating it, so the count cannot contradict it.
    collapsed += countCollapsedFindings(result.issues, verbose);

    // The heading is unconditional and counts the WHOLE set — for a
    // warning-only file at default verbosity it IS the report. The trailing
    // colon is what varies: it introduces the blocks below, so a heading with
    // nothing beneath it does not print one. Same rule, same reason, as
    // `formatPostBuildIssueReport` in `skills/build.ts` — a colon promising a
    // list the current verbosity will not print is a promise the renderer
    // already knows it will break.
    const heading = `\n${findingSubject(result, root)} — ${formatSeverityBreakdown(countBySeverity(result.issues))}`;
    lines.push(rendered.length === 0 ? heading : `${heading}:`);
    for (const issue of rendered) {
      appendAll(lines, formatIssueLines(issue, '  '));
    }
  }

  const hint = formatCollapsedFindingsHint(collapsed);
  if (hint !== undefined) lines.push(hint);

  return lines;
}

/**
 * Write one status class's findings to stderr beneath the run banner.
 *
 * The banner counts FILES and the blocks below count FINDINGS; both are needed,
 * and `logFn` picks the channel the calling branch already established.
 */
function logFindingsForStatus(
  results: ValidationResult[],
  inBucket: (result: ValidationResult) => boolean,
  root: string,
  logFn: (message: string) => void,
  verbose: boolean,
): void {
  const selected = results.filter(inBucket);
  for (const line of formatAuditFindingsLines(selected, root, verbose)) {
    logFn(line);
  }
}

/**
 * The directories whose presence-side crawl already owns everything beneath them.
 *
 * `detectPackagedAgentInstructionFiles` matches at ANY depth, so whichever crawl
 * runs highest in the tree already reports every agent-instruction file beneath
 * it, nested skill directories included. Every crawl below it must stand down or
 * one file is reported once per ancestor. TWO kinds of owner: a plugin directory,
 * crawled by `validatePlugin`, and a skill directory whose own crawl
 * {@link crawlOwnsSubtree} confirms will run. First owner wins.
 *
 * Asked by where a directory is on disk, for a search follows no link; and a search speaks for nothing that `--exclude` names
 * by the path which the search has for it. A directory that is not in a target of the audit, by where it is on disk, is not the
 * audit's to search: a link to a skill elsewhere has the skill examined, and nothing beneath it.
 */
class SubtreeClaims {
  /** By the place of each: the searches from there. */
  private readonly roots = new Map<string, { readonly dir: string; readonly isPlugin: boolean }[]>();

  constructor(
    private readonly placeOf: (path: string) => string,
    private readonly isExcluded: (path: string) => boolean,
    private readonly targets: readonly string[],
  ) {}

  /** Whether `dir` is, on disk, in one of the targets the audit was given. */
  isInTargets(dir: string): boolean {
    const place = this.placeOf(dir);
    return this.targets.some((target) => !relativeEscapesRoot(safePath.relative(this.placeOf(target), place)));
  }

  /**
   * Whether `dir` was searched with one around it: for a plugin, with a plugin. A skill around it does not speak for it: the
   * config of the skill may rate as nothing what is found, and rates nothing of a plugin. Asked of each place around it.
   */
  isSearched(dir: string, by: 'any' | 'plugin'): boolean {
    const place = this.placeOf(dir);
    for (let at = place; ; at = safePath.resolve(at, '..')) {
      if ((this.roots.get(at) ?? []).some((root) => (by === 'any' || root.isPlugin) && !this.isExcluded(safePath.resolve(root.dir, safePath.relative(at, place))))) return true;
      if (safePath.resolve(at, '..') === at) return false;
    }
  }

  /** Say that `dir` was searched. */
  claim(dir: string, by: 'skill' | 'plugin'): void {
    const place = this.placeOf(dir);
    this.roots.set(place, [...(this.roots.get(place) ?? []), { dir, isPlugin: by === 'plugin' }]);
  }
}

/** {@link Manifests} of a directory the walk met: `undefined` for one the system will not look for, which is then in the run's record. */
async function manifestsMet(dir: string, scan: SubjectScan, saidAs = dir): Promise<Record<keyof Manifests, boolean | undefined>> {
  // Of the directory, unless the scan has said of the `.claude-plugin` itself that it is refused: then of that, by `saidAs`.
  const refused = scan.options.unread.has(safePath.resolve(dir, PLUGIN_MARKER)) ? safePath.resolve(saidAs, PLUGIN_MARKER) : saidAs;
  const isThere = (of: keyof Manifests): Promise<boolean | undefined> => orRecorded(refused, scan, () => promised(() => hasManifest(dir, of)));
  return { plugin: await isThere('plugin'), marketplace: await isThere('marketplace') };
}

/** Validate the marketplace at `dir`, and what it held, when the audit was told of it, as `at` says. */
async function validateToldMarketplace(dir: string, at: ToldPlace | undefined, locationRoot: string): Promise<ValidationResult> {
  const result = await validateMarketplace(dir, { locationRoot });
  const held = at?.is === 'told' ? at.held : undefined;
  // `validateMarketplace` read the manifest. A source that was refused is said by its own path: the walk says which directory keeps it.
  if (held !== undefined) appendIssues(result, [...detectorFindings(held, locationRoot), ...held.parseErrors.filter(({ path }) => path !== manifestOf(dir, 'marketplace')).map((row) => inventoryRowIssue(row, locationRoot))]);
  return result;
}

/**
 * Validate a directory holding `.claude-plugin/` as each thing its {@link Manifests} say it is. One that the system will
 * not look for costs itself alone. What else is wrong in the directory is said beside the last, and by itself where there is
 * none. One the audit was told of is asked for what it declares, too, and each skill it ships that the walk did not meet is
 * added to what is told.
 */
async function validatePluginDirectory(dir: string, scan: SubjectScan, walk: Walk): Promise<ValidationResult[]> {
  const { recursive, options, logger, locationRoot, told: { places }, claims } = scan;
  const { placeOf } = options.unread;
  const at = places.get(placeOf(dir));
  logger.debug(`Validating resource directory: ${dir}`);
  const marker = safePath.resolve(dir, PLUGIN_MARKER);
  const { plugin, marketplace } = await manifestsMet(dir, scan);
  const results: ValidationResult[] = [];
  if (marketplace === true) results.push(await validateToldMarketplace(dir, at, locationRoot));
  const validated = plugin === true ? await orRecorded(dir, scan, () => validatePlugin(dir, { locationRoot, searchTree: !claims.isSearched(dir, 'plugin') })) : undefined;
  if (validated !== undefined) {
    results.push(validated);
    // Only the validation of a plugin searches the directory: a marketplace, or a plugin that was refused, speaks for no file in it.
    claims.claim(dir, 'plugin');
  }
  if (plugin === false && marketplace === false) {
    // Git lists what was deleted, or what a sparse checkout leaves out: a `.claude-plugin/`, which is then none to complete, or all of the directory.
    if (followedKindSync(marker, dir) === 'directory') results.push(unknownFormat(dir, 'Directory has .claude-plugin subdirectory but no plugin.json or marketplace.json', locationRoot));
    else if (followedKindSync(dir, locationRoot) !== 'directory') return [];
  }
  const inv = await pluginInventoryAt(dir, options);
  const isTold = plugin === true && at?.is === 'told';
  // What is no plugin ships no skill, and --no-recursive does not reach one: a SKILL.md of it that is broken, and not refused, is not said.
  const isReached = ({ path, unreadable }: (typeof inv.parseErrors)[number]): boolean => unreadable === true || basename(path) !== 'SKILL.md';
  const found = plugin === false && !recursive ? inv.parseErrors.filter(isReached) : inv.parseErrors;
  // To audit last: of a plugin the audit was told of, each skill it ships that the walk did not meet; of another directory it
  // was told of, each broken SKILL.md that nothing else answers for.
  const unmetOf = (): string[] => {
    if (isTold) return inv.discovered.skills.map(({ files }) => safePath.resolve(files.skillMd)).filter((path) => !walk.isExcluded(path) && !walk.isMet(path));
    if (at?.is !== 'told' && at?.is !== 'refused') return [];
    return found.map(({ path }) => safePath.resolve(path)).filter((path) => basename(path) === 'SKILL.md' && !walk.isAnswered(path));
  };
  const unmet = unmetOf();
  // Its manifest, when it was validated or refused, and every skill that is audited have a validator of their own, which says
  // what is wrong with each.
  const isManifestSaid = plugin === undefined || validated !== undefined;
  const hasOwn = (path: string): boolean => {
    if (path === manifestOf(dir, 'plugin')) return isManifestSaid;
    return walk.isAnswered(path) || unmet.includes(path);
  };
  const issues = [...(isTold ? detectorFindings(inv, locationRoot) : []), ...inventoryIssues(found, locationRoot, hasOwn)];
  // Each is the audit's to do last, unless a walk has met it, or meets it first.
  for (const skillMd of unmet) {
    const place = placeOf(skillMd);
    if (!places.has(place)) places.set(place, { is: 'shipped', skillMd });
  }
  return [...results.slice(0, -1), ...withIssuesOf(dir, results.at(-1), issues)];
}

/** What the walk of one directory tells the validation of each thing it found, and of each it was told of there. */
interface Walk {
  /** The tracker of what git ignores there, or `null` when that decides nothing. */
  readonly gitTracker: GitTracker | null;
  readonly isExcluded: (path: string) => boolean;
  /** `<kind> <dir>` of each thing it found, and each it was told of there, by the path it has for the directory. */
  readonly met: Set<string>;
  /** The path the walk has for the directory at `path`, when it found a thing in it; where each is, is asked once. */
  readonly pathOf: (path: string) => string | undefined;
  /** Whether a SKILL.md is audited for itself, by whatever path it leads to. */
  readonly isMet: (skillMd: string) => boolean;
  /** Whether a path is a SKILL.md that has its own validation, or is meant to have none. */
  readonly isAnswered: (path: string) => boolean;
}

/** The {@link Walk} that found `population`. */
function walkOf({ subjects, isExcluded }: AuditScanPopulation, gitTracker: GitTracker | null, isIgnored: (path: string) => boolean, placeOf: (path: string) => string): Walk {
  const met = new Set(subjects.map(({ kind, dir }) => `${kind} ${dir}`));
  // By the place of each directory that holds one: the first that the walk found in it.
  let around: Map<string, string> | undefined;
  const pathOf = (path: string): string | undefined => {
    if (around === undefined) {
      around = new Map();
      for (const { dir } of subjects) for (let at = placeOf(dir); !around.has(at); at = safePath.resolve(at, '..')) around.set(at, dir);
    }
    const place = placeOf(path);
    const dir = around.get(place);
    return dir && safePath.resolve(dir, safePath.relative(placeOf(dir), place));
  };
  // Asked of the disk last: only a SKILL.md that is not where the walk met one may be one it met by another path.
  const isMet = (skillMd: string): boolean => [() => safePath.resolve(skillMd, '..'), () => pathOf(safePath.resolve(skillMd, '..'))].some((dirOf) => met.has(`skill ${dirOf() ?? ''}`));
  const isAnswered = (path: string): boolean => basename(path) === 'SKILL.md' && (isExcluded(path) || isIgnored(path) || isMet(path));
  return { gitTracker, isExcluded, met, pathOf, isMet, isAnswered };
}

/**
 * Cache of (projectRoot → registry for the *inventory* link walk).
 *
 * Deliberately separate from the validator's own registry memo: the validator's
 * registry crawls markdown AND HTML, while the inventory walk is markdown-only,
 * and sharing one would widen the link graph `files.linked` is computed from.
 */
const inventoryRegistryCache: Map<string, Promise<Awaited<ReturnType<typeof crawlSkillLinkRegistry>>>> = new Map();

/** Build (once per run, per root) the registry the plugin inventory link walk needs. */
function getOrCreateInventoryRegistry(
  projectRoot: string,
  unread: UnreadPaths,
): Promise<Awaited<ReturnType<typeof crawlSkillLinkRegistry>>> {
  const cached = inventoryRegistryCache.get(projectRoot);
  if (cached !== undefined) {
    return cached;
  }
  const pending = crawlSkillLinkRegistry(projectRoot).catch((error: unknown) => {
    if (!(error instanceof DirectoryListingRefusedError)) throw error;
    // The crawl is the run's, not a skill's: its refusal is said once, and each skill's own links by its validation.
    unread.refuse(error.refusal.directory, error);
    return new ResourceRegistry({ baseDir: projectRoot });
  });
  inventoryRegistryCache.set(projectRoot, pending);
  return pending;
}

/**
 * `extractClaudePluginInventory` for a plugin directory, handing it the shared
 * inventory registry so each skill it walks does not re-parse the corpus.
 *
 * A PROVIDER, not an awaited registry, and only when there is a project root — the same
 * two rules `vat inventory`'s `linkRegistryProviderFor` follows, for the same two reasons:
 *
 * 1. **Unresolved.** `extractClaudePluginInventory` files an unreadable path as a
 *    parseErrors[] row (a failing device throws), but only while the crawl runs inside
 *    `walkLinkedFiles`'s try/catch. Awaiting it here moved the crawl outside that catch,
 *    so one unreadable markdown file anywhere under the root aborted the WHOLE audit with
 *    `status: error` and exit code 2 instead of degrading three link walks. The extractor
 *    memoizes the provider and caches even a rejection, so the failed crawl is still
 *    attempted once, not once per skill.
 * 2. **Only a project root.** Reuse is gated on exact `registry.baseDir === projectRoot`
 *    equality against the root `walkLinkedFiles` derives per skill
 *    (`findProjectRoot(dirname(skillMd)) ?? dirname(skillMd)`). With no project root that
 *    per-skill fallback is each skill's OWN directory, so a registry rooted at the plugin
 *    matches nothing: it would be crawled, compared, discarded, and re-crawled per skill.
 *    No root, no provider.
 *
 * The third argument is unconditional where the second is not: a
 * {@link gitTrackerForProjectRoot} is asked per skill, about that skill's own root, and
 * answers `undefined` for a root it cannot serve — so there is no "no root, no source"
 * case to encode here.
 */
function pluginInventoryAt(dir: string, { purpose, unread }: AuditRunOptions): Promise<Awaited<ReturnType<typeof extractClaudePluginInventory>>> {
  const projectRoot = auditedProjectRoot(dir);
  return extractClaudePluginInventory(dir, {
    ...(projectRoot === null
      ? {}
      : { sharedRegistry: () => getOrCreateInventoryRegistry(projectRoot, unread) }),
    gitTrackerSource: gitTrackerForProjectRoot,
    purpose,
    skipUnexpected: true,
  });
}

/**
 * Reset all module-level audit caches. Must be called at the start of every
 * independent audit invocation so in-process callers (CLI entrypoint AND
 * integration tests that share a vitest worker) don't observe stale trackers,
 * governing configs, or skill-discovery maps from a prior run.
 */
export function resetAuditCaches(): void {
  resetGitTrackerCache();
  inventoryRegistryCache.clear();
  runSuiteProbe = undefined;
  resetProjectRootCaches();
  resetLoadedConfigCache();
  resetSkillDiscoveryCache();
}

/**
 * The tracker of the repository `path` is in, listing what git does not ignore; `null` when it is in
 * none, or when git ignores `path` itself (`dist/`, say): it was named, so what git ignores decides nothing.
 */
async function activeGitTracker(path: string): Promise<GitTracker | null> {
  const gitRoot = gitFindRoot(path);
  if (gitRoot === null) return null;
  const tracker = await getOrCreateGitTracker(gitRoot);
  return tracker.isIgnoredByActiveSet(path) ? null : tracker;
}

/**
 * Validate ONE subject the walk found. A refusal is its caller's to record, per SUBJECT and not just per
 * listing: under `~/.claude/plugins` a root-owned FILE is at least as likely as a root-owned directory.
 *
 * Ownership is decided in population order: a plugin directory claims its subtree; a skill claims its own only
 * when nothing above it already has AND its crawl actually runs
 * ({@link crawlOwnsSubtree}) — a repo-source skill's crawl is skipped, so
 * claiming its subtree would trade a double count for a missed finding.
 */
async function validateScanSubject(subject: AuditScanSubject, scan: SubjectScan, walk: Walk): Promise<ValidationResult[]> {
  const { options, logger, locationRoot } = scan;
  if (subject.kind === 'plugin') return validatePluginDirectory(subject.dir, scan, walk);
  if (subject.kind === 'registry') {
    logger.debug(`Validating registry: ${subject.path}`);
    return [await auditRegistry(subject.path, await followedKind(subject.path, locationRoot), locationRoot)];
  }
  logger.debug(`Validating Agent Skill: ${subject.path}`);
  return [await auditSkillIn(scan.claims, subject.path, options, logger, { gitTracker: walk.gitTracker, locationRoot })];
}

/** {@link auditSkill}, which searches the skill's directory when nothing in `claims` has, and claims it when it did. */
async function auditSkillIn(
  claims: SubtreeClaims,
  skillMd: string,
  options: AuditRunOptions,
  logger: ReturnType<typeof createLogger>,
  { gitTracker, locationRoot }: Omit<SkillPlace, 'crawlTree'>,
): Promise<ValidationResult> {
  const dir = safePath.resolve(skillMd, '..');
  const crawlTree = claims.isInTargets(dir) && !claims.isSearched(dir, 'any');
  const result = await auditSkill(skillMd, options, logger, { gitTracker, locationRoot, crawlTree });
  if (crawlTree && await crawlOwnsSubtree(skillMd, locationRoot)) claims.claim(dir, 'skill');
  return result;
}

/**
 * The remedy a refused listing names: the operator's own knob for dropping a
 * directory from the audit on purpose.
 */
function scanRefusalRemedy(): string {
  return 'To leave it out deliberately, exclude it with --exclude <pattern>.';
}

/**
 * Audit a directory, the one named or one below it: every plugin, skill and registry file the `crawl` lane
 * finds beneath it, plus one finding per directory the lane could not list, plus what the audit was {@link Told} of there and
 * the walk left out.
 *
 * The enumeration is `enumerateAuditPopulation`'s — this function owns no
 * walk of its own. What it decides is what the audit MAKES of the population:
 * validation per subject, subtree ownership across subjects (see
 * {@link validateScanSubject}), the nested-config breadcrumb, and the refusal
 * findings. A refused directory is a finding, not a thrown error: `vat audit`
 * is a bulk linter over trees it does not own, so the loss is scoped to the
 * subtree that refused.
 *
 * The project's `resources.exclude` is applied on the project-root basis its globs were written against, and is not merged
 * into `options.exclude`, whose patterns are relative to the directory the operator named. See resolveProjectExcludes.
 */
async function scanDirectory(dirPath: string, scan: SubjectScan): Promise<ValidationResult[]> {
  const { recursive, options, logger, told } = scan;
  // Warm the project root's walk-up cache from the scan root: every per-skill
  // walk-up below lands on a cached ancestor instead of re-walking to `/`.
  auditedProjectRoot(dirPath);

  // No tracker means no git root, or a scan root that is itself gitignored
  // (the operator's explicit intent wins); either way ignored files are in.
  const gitTracker = await activeGitTracker(dirPath);
  const respectGitignore = gitTracker !== null && !(options.includeArtifacts ?? false);
  const population = await enumerateAuditPopulation({
    scanDir: dirPath,
    recursive,
    respectGitignore,
    exclude: options.excluded,
    projectExcludes: resolveProjectExcludes(dirPath, logger),
  });

  // A one-time breadcrumb per nested `vibe-agent-toolkit.config.yaml` that is
  // NOT at the scan root. Configs do not compose across VAT projects; the
  // message reminds operators that only per-skill packaging rules from this
  // config still apply.
  for (const nestedConfigPath of population.nestedConfigs) {
    const rel = toForwardSlash(safePath.relative(dirPath, nestedConfigPath));
    logger.info(
      `Nested ${VAT_CONFIG_FILENAME} detected at ${rel} — configs do not compose across VAT projects. Per-skill packaging rules from this config still apply to skills declared in it.`,
    );
  }

  for (const refusal of population.refusals) {
    logger.debug(`Unreadable directory: ${refusal.directory}`);
    options.unread.refuse(refusal.directory, new DirectoryListingRefusedError(refusal, { root: dirPath, remedy: scanRefusalRemedy(), side: 'source' }));
  }

  // A SKILL.md that is a subject has its own validation, and one the project's excludes or git leave out has none: its plugin speaks of neither.
  const walk = walkOf(population, gitTracker, (path) => respectGitignore && gitTracker.isIgnored(path), options.unread.placeOf);
  const added = await tellOf(dirPath, scan, walk) ?? [];
  await forEachInOrder(told.listed.keys(), async (path) => {
    // One this walk did not meet is walked by itself, later.
    const met = walk.pathOf(path);
    if (met === undefined) return;
    const left = await tellOf(met, scan, walk, path);
    appendAll(added, left ?? []);
    // It is done when met by the very path it is listed by, or when its manifests are refused: that is said by this path already.
    // Else it stays listed: excluded by the path that met it, it is walked by its own; told of, what it holds is listed through it.
    const isLookedAt = met === path;
    const isRefused = left !== undefined && told.places.get(options.unread.placeOf(path))?.is === 'refused';
    if (isLookedAt || isRefused) told.listed.delete(path);
  });
  for (const { kind, dir } of added) walk.met.add(`${kind} ${dir}`);
  const subjects = inWalkOrder(dirPath, [...population.subjects, ...added]);
  const results: ValidationResult[] = [];
  // In order: the claims resolve each subtree against the subjects before it.
  await forEachInOrder(subjects, async (subject) => {
    const part = subject.kind === 'plugin' ? subject.dir : subject.path;
    // A skill a plugin ships is audited last, unless a walk met it first, by any path. A SKILL.md in git that is a link to a
    // directory has that directory for its place: what is told of it stays.
    if (subject.kind === 'skill') {
      const place = options.unread.placeOf(subject.path);
      if ((told.places.get(place)?.is ?? 'shipped') === 'shipped') told.places.set(place, { is: 'audited' });
    }
    appendAll(results, await orRecorded(part, scan, () => validateScanSubject(subject, scan, walk)) ?? []);
  });
  options.unread.recordUnfollowed(population.unfollowedLinks);
  return results;
}

/**
 * How many results carry at least one finding.
 *
 * Counted from the results, not from the rendered hierarchy. The hierarchy is a
 * PROJECTION of the results — in `--verbose` it contains every scanned skill,
 * findings or not, so counting its entries reported "N with issues" equal to the
 * number scanned. The predicate itself is the only thing that answers this.
 */
function countResultsWithFindings(results: readonly ValidationResult[]): number {
  return results.filter((r: ValidationResult) => r.issues.length > 0).length;
}

/**
 * How many FILES ended in each state — `data.counts`. A different denominator
 * from the envelope's `summary`, which counts FINDINGS, hence the `files`
 * prefix on every field. The files READ are the envelope's `examined`.
 */
interface FileStatusCounts {
  filesPassed: number;
  filesWithWarnings: number;
  filesWithErrors: number;
  /**
   * `files[]` rows that are a refused path, not a scanned file — one that
   * {@link isUnreadablePathResult}. Outside `examined` and the three status
   * counts above, so `examined` is the number of files the audit READ and
   * the identity is `files.length === examined + pathsUnreadable`.
   */
  pathsUnreadable: number;
}

/**
 * Count files by their worst actionable severity, and the files read.
 *
 * A refused path is NOT a scanned file, or `chmod 000` on the whole root would
 * pass the zero-files refusal. Kept out of every status count too.
 */
function countFilesByStatus(results: readonly ValidationResult[]): { examined: number; counts: FileStatusCounts } {
  const scanned = results.filter((r) => !isUnreadablePathResult(r));
  const withErrors = scanned.filter(hasErrors).length;
  const withWarnings = scanned.filter(hasOnlyWarnings).length;
  return {
    examined: scanned.length,
    counts: {
      filesPassed: scanned.length - withErrors - withWarnings,
      filesWithWarnings: withWarnings,
      filesWithErrors: withErrors,
      pathsUnreadable: results.length - scanned.length,
    },
  };
}

/**
 * The human channel for the `--user` lane, read off the WRITTEN report. The
 * exit code is not decided here: the caller ends on `exitCodeForReport`.
 */
function logHierarchicalSummary(
  { results, written, data }: AuditOutcomeView,
  logger: ReturnType<typeof createLogger>
): void {
  const { filesWithErrors, filesWithWarnings } = data.counts;
  const skillsWithIssues = countResultsWithFindings(results);
  const totalSkills = results.length;

  if (logRunIntegrity(written, logger)) {
    // Rendered above; there is no skill verdict to print over zero skills.
  } else if (results.some(hasErrors)) {
    logger.error(`Audit found ${filesWithErrors} skill(s) with errors${unreadNote(data.counts)} (${totalSkills} scanned, ${skillsWithIssues} with issues)`);
  } else if (results.some(hasOnlyWarnings)) {
    logger.info(`Audit passed with warnings: ${filesWithWarnings} skill(s)${unreadNote(data.counts)} (${totalSkills} scanned, ${skillsWithIssues} with issues)`);
  } else if (skillsWithIssues > 0) {
    // Nothing actionable is NOT "nothing to see". Saying only "N passed" over
    // a pile of info findings is how they stayed invisible.
    logger.info(`Audit successful: ${totalSkills} skill(s) passed (${skillsWithIssues} with informational findings)`);
  } else {
    logger.info(`Audit successful: ${totalSkills} skill(s) passed`);
  }

  renderAuditFooter(results, logger);
}
