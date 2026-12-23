/**
 * Resources validate command - strict validation with error reporting
 *
 * Publishes the `Report<T>` envelope (`validate-schema.ts`): every finding flat
 * with its `location` relative to `data.root`, `examined` = resources validated.
 * A run over zero resources is refused by the writer, from the registry's
 * declared denominator — never by a check at this site.
 */

import * as path from 'node:path';

import { conventionalSuiteProbe, packagedFileEntries, type SkillTextRun } from '@vibe-agent-toolkit/agent-skills';
import {
  DeferredArtifacts,
  isSchemaLoadError,
  loadSchema,
  notAdmittedCount,
  notAdmittedInScope,
  type CollectionStats,
  type DeferredSkillFiles,
  type CompiledSchema,
  type ProjectConfig,
  type SchemaLoadError,
} from '@vibe-agent-toolkit/resources';
import {
  buildReport,
  countBySeverity,
  resultStatus,
  toFindings,
  type Finding,
  type ValidationIssue,
} from '@vibe-agent-toolkit/schema';
import { fsFaultOf, safePath } from '@vibe-agent-toolkit/utils';
import type { GitTracker } from '@vibe-agent-toolkit/utils/git';
import { currentDirectory } from '@vibe-agent-toolkit/utils/io';

import type { DocumentFormat } from '../../report-schemas.js';
import { CommandRefusalError } from '../../utils/command-refusal.js';
import { endWithReport, findingsGoToStderr } from '../../utils/document-writer.js';
import { reportFindings } from '../../utils/issue-rendering.js';
import { createLogger, type Logger } from '../../utils/logger.js';
import { classifyInputFault, projectRootOrLoudCwd } from '../../utils/project-root-policy.js';
import {
  assertDeclaredCollection,
  loadResourcesWithConfig,
  type RunContext,
} from '../../utils/resource-loader.js';
import { collectDeclaredEvalSuites, mergeSkillPackagingConfig } from '../../utils/skill-packaging-config.js';
import { refusedPhase, runInOwnRun, type PhaseOutcome } from '../phase-utils.js';
import { discoverSkillsFromConfig, namedSkillsOrRefuse } from '../skills/skill-discovery.js';

import type { ResourcesValidateData, ResourcesValidateReport } from './validate-schema.js';

/** The verb, as its report and its run's lane (`RUN_MEMBER_BYTES`) name it. */
const VERB = 'resources validate';

/** `vat resources validate` offers no `--strict`: warnings never fail it. */
const GATE = { strict: false } as const;

/**
 * Load and compile the `--frontmatter-schema` file the operator named, with
 * every file its `$ref`s reach, through the one schema loader, in the mode the
 * run validates in (`strict` unless `--validation-mode` says otherwise).
 *
 * Each way it can fail is a refusal by code, decided HERE — the one site that
 * knows the file is the operator's input. See {@link schemaRefusal}.
 *
 * @param baseDir - The directory the flag's path resolves against: the working directory
 * @returns The compiled schema; undefined when the flag is not given
 */
function loadFlagSchema(options: Pick<ValidateOptions, 'frontmatterSchema' | 'validationMode'>, baseDir: string): CompiledSchema | undefined {
  if (!options.frontmatterSchema) return undefined;
  try {
    return loadSchema(options.frontmatterSchema, baseDir, { mode: options.validationMode ?? 'strict', strictSchema: false });
  } catch (error) {
    if (!isSchemaLoadError(error)) throw error;
    throw schemaRefusal(error);
  }
}

/**
 * The refusal a `--frontmatter-schema` that did not load or compile owes.
 *
 * The named file itself is the argument: naming no file, or a file that is
 * neither JSON nor YAML, is `USAGE_INVALID` (the flag names nothing usable); a
 * read the OS refuses is classified as the input fault it is. Anything else is
 * `INPUT_UNREADABLE`: the flag named something, and it is not a usable schema.
 * That covers a file that does not parse, a package Node cannot read, a network
 * path, a `$ref` in the closure that does not load, and a closure that loads
 * but does not compile (a ref to a fragment its file lacks, one `$id` in two
 * files, a malformed keyword, a file declaring another draft than the root's).
 */
function schemaRefusal(error: SchemaLoadError): unknown {
  const message = `--frontmatter-schema ${error.message}`;
  if (error.referrer === undefined) {
    if (error.reason === 'unresolved' || error.reason === 'unsupported') {
      return new CommandRefusalError('USAGE_INVALID', message, { cause: error });
    }
    if (error.reason === 'unreadable' && error.path !== undefined && fsFaultOf(error.cause) !== undefined) {
      return classifyInputFault(error.path, error.cause, { origin: 'argument', message });
    }
  }
  return new CommandRefusalError('INPUT_UNREADABLE', message, { cause: error });
}

/**
 * Log git tracker stats if available.
 */
function logGitTrackerStats(gitTracker: GitTracker | undefined, logger: Logger): void {
  if (gitTracker) {
    const gitStats = gitTracker.getStats();
    logger.debug(`Git tracker cache size: ${gitStats.cacheSize} files`);
  }
}

/** One resource this run validated: its absolute path and the collections it belongs to. */
export interface ValidatedResource {
  readonly filePath: string;
  readonly collections?: readonly string[] | undefined;
}

/** What {@link buildResourcesValidateReport} needs — the run's results, nothing it has to go and read. */
export interface ResourcesValidateInput {
  /** The project root: the ONE base every `location` and `path` is relative to. */
  readonly root: string;
  /** The resources in scope (the `--collection` ones when filtered). */
  readonly resources: readonly ValidatedResource[];
  /**
   * How many files in scope the crawl enumerated and did not admit (unreadable,
   * or parse refused): `examined` is these plus {@link resources}, as every
   * crawling verb counts them (`notAdmittedCount`).
   */
  readonly notAdmitted: number;
  /** The library's severity-resolved issues over those resources; `ignore` is dropped here. */
  readonly issues: readonly ValidationIssue[];
  /** The configured collections, narrowed to the `--collection` one when filtered. */
  readonly collectionStats: CollectionStats | undefined;
  /** `--verbose`: publish one `data.files` row per resource validated. */
  readonly verbose: boolean;
  readonly durationMs: number;
  /** Where the membership came from: the outcome of the population the load returned. */
  readonly population: ResourcesValidateData['population'];
}

/** A validated resource, with its path relative to the stated root. */
type LocatedResource = ValidatedResource & { readonly relativePath: string };

/** The findings located at each root-relative path. */
function findingsByLocation(findings: readonly Finding[]): Map<string, Finding[]> {
  const byLocation = new Map<string, Finding[]>();
  for (const finding of findings) {
    if (finding.location === undefined) continue;
    const located = byLocation.get(finding.location) ?? [];
    located.push(finding);
    byLocation.set(finding.location, located);
  }
  return byLocation;
}

/** Each configured collection, with the findings located in its files counted. */
function collectionsData(
  collectionStats: CollectionStats | undefined,
  resources: readonly LocatedResource[],
  byLocation: ReadonlyMap<string, readonly Finding[]>,
): ResourcesValidateData['collections'] {
  const collections: ResourcesValidateData['collections'] = {};
  for (const [id, stat] of Object.entries(collectionStats?.collections ?? {})) {
    const perFile = resources
      .filter((resource) => resource.collections?.includes(id) ?? false)
      .map((resource) => byLocation.get(resource.relativePath) ?? []);
    collections[id] = {
      ...stat,
      filesWithErrors: perFile.filter((findings) => findings.some((finding) => finding.severity === 'error')).length,
      summary: countBySeverity(perFile.flat()),
    };
  }
  return collections;
}

/**
 * Build the report. Pure: no file system, no clock, no `process.exit`.
 *
 * `status` and `summary` are derived by `buildReport` from the findings, so an
 * info-only run is `findings` with `summary.info` naming what was found — one
 * vocabulary with every other report verb. The run-integrity refusal for a run
 * over zero resources is NOT decided here; the writer adds it from the
 * registry's declared denominator.
 *
 * @param input - The run's results
 * @returns The report, before the writer's run-integrity pass
 */
export function buildResourcesValidateReport(input: ResourcesValidateInput): ResourcesValidateReport {
  const findings = toFindings(input.issues);
  const byLocation = findingsByLocation(findings);
  const resources: LocatedResource[] = input.resources.map((resource) => ({
    ...resource,
    relativePath: safePath.relative(input.root, resource.filePath),
  }));

  const data: ResourcesValidateData = {
    // Stated once, and the only absolute path in the document.
    root: input.root,
    collections: collectionsData(input.collectionStats, resources, byLocation),
    population: input.population,
  };
  if (input.verbose) {
    data.files = resources.map((resource) => {
      const located = byLocation.get(resource.relativePath) ?? [];
      return { path: resource.relativePath, status: resultStatus(located), summary: countBySeverity(located) };
    });
  }

  return buildReport({ examined: resources.length + input.notAdmitted, findings, data, gate: GATE, durationMs: input.durationMs });
}

export interface ValidateOptions {
  debug?: boolean;
  /** Show all scanned resources, including those without issues (per-issue detail). */
  verbose?: boolean;
  frontmatterSchema?: string; // Path to JSON Schema file
  validationMode?: 'strict' | 'permissive'; // Validation mode for schemas
  format?: DocumentFormat; // Output format: yaml (default), json or text
  collection?: string; // Filter by collection ID
  checkExternalUrls?: boolean; // NEW: Validate external URLs
  checkHtmlAnchors?: boolean; // Strictly validate HTML fragment anchors against element ids
  cache?: boolean; // Commander negates this when --no-cache is passed; absent = true (cache enabled)
  checkFrontmatterLinks?: boolean; // Commander negates this when --no-check-frontmatter-links is passed; absent = true
}

/**
 * Translate `--no-cache` into the `noCache` input `ResourceRegistry.validate()`
 * takes.
 *
 * Commander represents a `--no-x` boolean as the POSITIVE key `x` — defaulted to
 * `true`, set to `false` only when the negated flag is passed. It never emits a
 * `noX` key. This site used to read `options.noCache`, typed against an
 * interface that itself declared `noCache?: boolean`, so the compiler validated
 * a read of a key Commander cannot produce: `--no-cache` was a silent no-op and
 * the external-URL cache was never disabled. Declaring the key Commander really
 * emits is what makes the type an ally here rather than an accomplice.
 */
export function resolveNoCache(options: Pick<ValidateOptions, 'cache'>): boolean {
  return options.cache === false;
}

/**
 * Apply the --no-check-frontmatter-links CLI flag to the loaded config.
 *
 * Mutates the config object in place (the registry holds a reference to the
 * same object, so validate() will see the updated value).
 */
function applyNoCheckFrontmatterLinksFlag(config: ProjectConfig | undefined): void {
  if (!config?.resources?.collections) return;
  for (const collection of Object.values(config.resources.collections)) {
    if (collection.validation) {
      collection.validation.checkFrontmatterLinks = false;
    }
  }
}

/**
 * Compute the project's `DeferredArtifacts` model for `vat resources validate`,
 * reusing the SAME skill discovery (`discoverSkillsFromConfig`), config merge
 * (`mergeSkillPackagingConfig`) and test-input filter (`packagedFileEntries`) that
 * the skills lanes use — so no two lanes can disagree about a skill's effective
 * `files:` config, or about which of those entries the build will actually copy,
 * for the same link. Exported (rather than inlined in `validateCommand`) so any
 * other lane that needs the project's deferred model shares this derivation
 * instead of re-deriving it.
 *
 * Returns undefined when the project declares no skills at all, or when no skill
 * declares a `files:` mapping — in either case there is nothing to defer, so
 * callers should omit `deferredArtifacts` entirely rather than pass around an
 * empty model. The `files:` short-circuit also keeps skill discovery (a read and
 * a frontmatter parse per declared skill) off `vat resources validate` for the
 * majority of projects, which declare no `files:` at all.
 *
 * @param config - The project config
 * @param projectRoot - The project root the skills config is relative to
 * @param run - The run's population: each SKILL.md its store holds is served
 *   from it, and one the resources phase already read is not read, keyed and
 *   parsed again for discovery
 */
export async function computeDeferredArtifacts(
  config: ProjectConfig | undefined,
  projectRoot: string,
  run: SkillTextRun,
): Promise<DeferredArtifacts | undefined> {
  if (!config?.skills) {
    return undefined;
  }
  const declaresFiles =
    config.skills.defaults?.files !== undefined ||
    Object.values(config.skills.config ?? {}).some((skill) => skill?.files !== undefined);
  if (!declaresFiles) {
    return undefined;
  }

  // `'refuse'`: the `files:` dest check below is only as complete as this
  // list — a SKILL.md whose parse was refused included, since its `files:` are keyed
  // by a name it has none of. The throw lands in the command's catch → a refusal by its code, exit 2.
  const discovered = namedSkillsOrRefuse(await discoverSkillsFromConfig(config.skills, projectRoot, 'refuse', run), projectRoot);
  const { defaults, config: perSkillConfig } = config.skills;

  // Assembled ONCE for the whole run, then handed to every skill below. Rebuilding
  // it inside the map would walk the project's entire skills config per skill.
  const projectSkills = collectDeclaredEvalSuites(config.skills, discovered);

  // Assembled ONCE for the same reason, and it is the more expensive of the two.
  // `packagedFileEntries` probes the filesystem for a conventional eval suite under
  // the subject AND under every entry of `projectSkills`, so a probe built inside
  // the map costs O(S) per skill and O(S²) per run. Measured on a 103-skill adopter
  // before this hoist: 10,815 `existsSync` calls over 103 distinct paths — ~105× each,
  // and EXACTLY HALF of every filesystem call `vat resources validate` made.
  //
  // Run-scoped rather than module-scoped, deliberately: the probe's answer is a
  // snapshot of the filesystem, so a cache outliving the run would keep answering
  // for a tree that has since changed. One run already answers every skill from one
  // `projectSkills` snapshot, so holding it for the run's width is consistent.
  const suiteProbe = conventionalSuiteProbe();

  const skillFiles: DeferredSkillFiles[] = discovered.map((skill) => {
    const merged = mergeSkillPackagingConfig(
      defaults as Record<string, unknown> | undefined,
      perSkillConfig?.[skill.name] as Record<string, unknown> | undefined,
    );
    const skillDir = path.dirname(skill.sourcePath);
    return {
      // Only what the packager will really copy — an entry pointing into ANY
      // skill's declared test input (its own or a sibling's) is dropped at build
      // time, so its dest cannot defer a link here without contradicting the build.
      files: packagedFileEntries(merged, skillDir, projectRoot, projectSkills, suiteProbe),
      skillDir,
    };
  });

  return DeferredArtifacts.from(skillFiles, projectRoot);
}


/**
 * Validate resources and build the report, printing nothing.
 *
 * @throws Whatever refuses the run — a refusal by its code (`refusalCodeOf`)
 */
async function runValidation(
  pathArg: string | undefined,
  options: ValidateOptions,
  logger: Logger,
  startTime: number,
  run: RunContext,
): Promise<ResourcesValidateReport> {
  // The operator's schema first: a schema that cannot be used refuses the run
  // before anything is crawled.
  if (options.frontmatterSchema) logger.debug(`Loading frontmatter schema from: ${options.frontmatterSchema}`);
  const frontmatterSchemaObj = loadFlagSchema(options, currentDirectory());

  // Load resources with config support, as one phase of the run.
  const { registry, config, gitTracker, population, projectRoot } = await loadResourcesWithConfig(pathArg, run, 'admit', logger);
  assertDeclaredCollection(config, options.collection);

  // CLI flag: --no-check-frontmatter-links disables the check for every collection.
  // Commander represents the negated form as options.checkFrontmatterLinks === false.
  if (options.checkFrontmatterLinks === false) {
    applyNoCheckFrontmatterLinksFlag(config);
  }

  // Compute deferred build-artifact coverage from the SAME skill discovery +
  // config-merge `vat skills validate` uses, so a `files:`-declared link that
  // lane reports as LINK_DEFERRED_ARTIFACT (info) is never independently
  // reported here as LINK_BROKEN_FILE (error) — the headline bug this closes.
  const deferredArtifacts = await computeDeferredArtifacts(config, projectRoot, run.population);

  const validationResult = await registry.validate({
    ...(frontmatterSchemaObj ? { frontmatterSchema: frontmatterSchemaObj } : {}),
    checkExternalUrls: options.checkExternalUrls ?? false,
    checkHtmlAnchors: options.checkHtmlAnchors ?? false,
    noCache: resolveNoCache(options),
    // Thread the project's resources.validation config in. The CLI does NOT
    // resolve severity itself — ResourceRegistry.validate() runs the framework.
    validationConfig: config?.resources?.validation ?? {},
    ...(deferredArtifacts !== undefined && { deferredArtifacts }),
    // Data-schema validation, and its inert report, for the named collection only.
    ...(options.collection !== undefined && { dataSchemaCollection: options.collection }),
  });
  logGitTrackerStats(gitTracker, logger);

  // 🔑 `--collection` scopes the WHOLE report — findings, `examined`, and so
  // the exit code — to that collection's resources. The exit code derives from
  // the published document alone, so a report and its exit code never disagree.
  const resources = registry.getAllResources()
    .filter((resource) => options.collection === undefined || (resource.collections?.includes(options.collection) ?? false));
  const membership = options.collection === undefined ? undefined : registry.collectionMembership(options.collection);
  // `ValidationResult` is Zod-inferred and widens `code` to string; the issues
  // themselves are the `ValidationIssue`s every producer built.
  const issues = inCollectionScope(validationResult.issues as ValidationIssue[], {
    projectRoot,
    all: registry.getAllResources(),
    inScope: resources,
    membership,
  });

  return buildResourcesValidateReport({
    root: projectRoot,
    resources,
    // Every file enumerated and not admitted is examined too, scoped as its findings are.
    notAdmitted: notAdmittedCount(notAdmittedInScope(registry.getNotAdmitted(), membership)),
    issues,
    collectionStats: narrowCollectionStats(registry.getCollectionStats(), options.collection),
    verbose: options.verbose === true,
    durationMs: Date.now() - startTime,
    population: population.outcome.population,
  });
}

/**
 * The findings `--collection` keeps: those about the named collection, and
 * those about the run.
 *
 * - A finding with no location is about the run: kept.
 * - One located at a RESOURCE is kept when that resource is in the collection.
 * - One located at a path that never became a resource (a file the glob
 *   matched and could not read, a declined link, a MIME conflict) is kept when
 *   the collection holds that path, as the registry decides membership
 *   (`collectionMembership`: the claim decider for a file a `dataSchema`
 *   collection could claim, the collection's patterns otherwise), so every
 *   finding at an unreadable claimed file is kept alike.
 *
 * 🚨 Keeping only "findings at the collection's resources" published `ok`, exit
 * 0, over an unreadable file in the collection; keeping every non-resource
 * path failed `--collection X` on collection Y's unreadable file.
 *
 * @param issues - The library's issues over the whole run
 * @param scope - The root, every resource, the collection's resources, and its membership
 * @returns The issues in scope — all of them when no collection is named
 */
function inCollectionScope(
  issues: readonly ValidationIssue[],
  scope: {
    projectRoot: string;
    all: readonly { filePath: string }[];
    inScope: readonly { filePath: string }[];
    membership: ((absolutePath: string) => boolean) | undefined;
  },
): ValidationIssue[] {
  const { membership, projectRoot } = scope;
  if (membership === undefined) return [...issues];
  const relative = (resource: { filePath: string }): string => safePath.relative(projectRoot, resource.filePath);
  const resourcePaths = new Set(scope.all.map(relative));
  const inScope = new Set(scope.inScope.map(relative));
  return issues.filter((issue) => {
    if (issue.location === undefined) return true;
    if (resourcePaths.has(issue.location)) return inScope.has(issue.location);
    return membership(safePath.resolve(projectRoot, issue.location));
  });
}

/** Whether the human half goes on stderr — not under `--format text`, whose stdout already IS these lines. */
function saysOnStderr(options: ValidateOptions): boolean {
  return findingsGoToStderr(VERB, options.format ?? 'yaml');
}

function reportOnStderr(findings: readonly Finding[], options: ValidateOptions): void {
  if (!saysOnStderr(options)) return;
  reportFindings(findings, { verbose: options.verbose === true, write: createLogger().error });
}

/**
 * Validate resources, say the findings on stderr (see `reportOnStderr`), and hand back the report.
 *
 * The phase entry point for `vat validate` and `vat verify`, and the command's
 * own. The report is the one BEFORE the writer's run-integrity pass: inside an
 * orchestrator, `runPhase` applies the same pass to this phase's report, by the
 * declaration this verb gives its own writer. A
 * refusal is the envelope's error branch, its message already on stderr, and a
 * site-specific run-integrity finding is reported here with every other finding.
 *
 * @param pathArg - The path argument, narrowing the scan to that tree
 * @param options - The command's options
 * @param run - The run this phase is one of; its root is the project root
 */
export async function runResourcesValidatePhase(
  pathArg: string | undefined,
  options: ValidateOptions,
  run: RunContext,
): Promise<PhaseOutcome> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  const startTime = Date.now();

  try {
    const report = await runValidation(pathArg, options, logger, startTime, run);
    reportOnStderr(report.findings, options);
    return { report };
  } catch (error) {
    return refused(error);
  }
}

/** The phase's outcome when the run refused, under this verb's gate. */
function refused(error: unknown): PhaseOutcome {
  return refusedPhase(error, GATE);
}

export async function validateCommand(
  pathArg: string | undefined,
  options: ValidateOptions
): Promise<void> {
  // Resolve projectRoot at the CLI boundary (spec §5/§7 — loud-cwd policy): the run's root.
  const { report } = await runInOwnRun(
    VERB,
    () => projectRootOrLoudCwd(pathArg ?? currentDirectory(), createLogger(options.debug ? { debug: true } : {})),
    (run) => runResourcesValidatePhase(pathArg, options, run),
    GATE,
  );
  endWithReport(VERB, report, options.format ?? 'yaml');
}

/**
 * Narrow collection stats to the one requested collection — or to none when it
 * holds no resource (the registry's stats list only collections with members;
 * an undeclared name was refused before this runs).
 */
function narrowCollectionStats(
  collectionStats: CollectionStats | undefined,
  collection: string | undefined
): CollectionStats | undefined {
  if (!collection || !collectionStats) {
    return collectionStats;
  }
  const collectionStat = collectionStats.collections[collection];
  if (!collectionStat) {
    return undefined;
  }
  return {
    totalCollections: 1,
    resourcesInCollections: collectionStat.resourceCount,
    collections: { [collection]: collectionStat },
  };
}

export const __internal = { loadFlagSchema };
