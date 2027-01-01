/**
 * Package a skill for distribution
 *
 * Creates distributable artifacts (directory, ZIP, npm) from a SKILL.md file
 */

import { basename, dirname } from 'node:path';

import {
  describeIssues,
  isSkillPackagingInputError,
  linkedDocumentIssues,
  packageSkill,
  SKILL_PACKAGE_CHECKS_FAILED_CODE,
  skillFileIssues,
  validateSkill,
  ZipSizeLimitError,
  type PackageSkillOptions,
  type PackagingTarget,
  type RunSkillRegistries,
  type SkillPackageChecksFailedError,
  type ValidationResult,
} from '@vibe-agent-toolkit/agent-skills';
import type { ParseResult } from '@vibe-agent-toolkit/resources';
import { buildReport, toFindings, type Gate, type Report, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { everywhere, issueLocation, isVatError, safePath, toForwardSlash, withFsFault, appendAll } from '@vibe-agent-toolkit/utils';
import { currentDirectory, findProjectRoot, followedStatSync, requireFollowedStatSync } from '@vibe-agent-toolkit/utils/io';
import { Command } from 'commander';

import { CommandRefusalError, errorMessageOf, refusalCodeOf } from '../../utils/command-refusal.js';
import { endWithRefusal, endWithReport, leftoverIssuesOf, leftoverIssuesOfWarnings, NOTHING_FINISHED } from '../../utils/document-writer.js';
import { collectPostBuildIssues, formatIssueLines, formatIssueSetHeading } from '../../utils/issue-rendering.js';
import { createLogger } from '../../utils/logger.js';
import { requireInputPath, requireProjectRoot } from '../../utils/project-root-policy.js';
import { NO_HOME_SETTLED_LISTENER, withRunContext, type RunContext } from '../../utils/resource-loader.js';
import { runSkillRegistries } from '../../utils/skill-registries.js';
import { resolveSkillPath } from '../skill/review.js';

import { packagingFailedIssue } from './build.js';
import type { SkillsPackageData } from './package-schema.js';
import { skillDocumentOrRefused } from './skill-discovery.js';

/** The verb, as its report and its run's lane (`RUN_MEMBER_BYTES`) name it. */
const VERB = 'skills package';

/** Default packaging target */
const DEFAULT_TARGET: PackagingTarget = 'claude-code';
/** Valid packaging targets */
const VALID_TARGETS: readonly PackagingTarget[] = ['claude-code', 'claude-web'];
/** One format `packageSkill` can produce. */
type PackageFormat = NonNullable<PackageSkillOptions['formats']>[number];
/** Every `--formats` value, in the order the help text lists them. */
const VALID_FORMATS: readonly PackageFormat[] = ['directory', 'zip', 'npm', 'marketplace'];
/** The formats produced when `--formats` is not given. */
const DEFAULT_FORMATS: readonly PackageFormat[] = ['directory', 'zip'];

export interface SkillsPackageCommandOptions {
  output: string;
  formats?: string;
  rewriteLinks?: boolean; // Commander negates this when --no-rewrite-links is passed; absent = true
  basePath?: string; // Commander camelCases -b, --base-path <path>; never a 'base-path' key
  dryRun?: boolean;
  debug?: boolean;
  target?: string;
  force?: boolean;
}

/**
 * Whether packaging should rewrite relative links in copied files.
 *
 * Commander represents a `--no-x` boolean as the POSITIVE key `x` — defaulted to
 * `true`, set to `false` only when the negated flag is passed; it never emits a
 * `no-x` (or `noX`) key. This site used to read `options['no-rewrite-links']`,
 * typed against an interface that declared that literal kebab key, so the
 * compiler validated a read that could only ever be `undefined`:
 * `--no-rewrite-links` was a silent no-op and links were always rewritten.
 */
export function resolveRewriteLinks(
  options: Pick<SkillsPackageCommandOptions, 'rewriteLinks'>
): boolean {
  return options.rewriteLinks !== false;
}

/**
 * The base directory relative links resolve against, defaulting to the SKILL.md
 * directory when `--base-path` is not given.
 *
 * Same class of defect as above, in its value-carrying form: Commander camelCases
 * `-b, --base-path <path>` to `basePath`, so the old `options['base-path']` reads
 * were always `undefined` and the flag was ignored — the base always fell back to
 * `dirname(skillPath)`.
 */
export function resolveBasePath(
  options: Pick<SkillsPackageCommandOptions, 'basePath'>,
  skillPath: string
): string {
  return options.basePath ?? dirname(skillPath);
}

export function createPackageCommand(): Command {
  const command = new Command('package');

  command
    .description('Package a skill for distribution (creates directory + ZIP artifacts)')
    .argument('<skill-path>', 'Path to the SKILL.md file (or the skill directory holding it)')
    .requiredOption('-o, --output <path>', 'Output directory for packaged skill')
    .option(
      '-f, --formats <formats>',
      `Package formats (comma-separated: ${VALID_FORMATS.join(',')}; an unknown name is refused)`,
      DEFAULT_FORMATS.join(',')
    )
    .option('--no-rewrite-links', 'Skip rewriting relative links in copied files')
    .option('-b, --base-path <path>', 'Base path for resolving relative links (default: dirname of SKILL.md)')
    .option('--dry-run', 'Preview packaging without creating files: the real run stopped before its first write, so what it would refuse before writing is refused here too')
    .option('--force', 'Replace a previous package: --output and a <output>.zip / <name>.marketplace.json file beside it are replaced as one (a directory standing where an archive goes is refused, never removed); without it, an --output that holds anything is refused')
    .option('--debug', 'Enable debug logging')
    .option(
      '--target <target>',
      'Packaging target: claude-code (default, resources/ dir) or claude-web (references/, scripts/, assets/ dirs for Claude.ai upload)',
      DEFAULT_TARGET
    )
    .action(packageCommand)
    .addHelpText(
      'after',
      `
Description:
  Packages a SKILL.md file and all linked resources into distributable
  formats. Recursively collects all markdown files linked from SKILL.md,
  rewrites links to maintain correctness after relocation, and creates
  artifacts for distribution.

  Default formats: directory (ready-to-use) + ZIP (single file)

  REQUIRED: --output flag must specify where to create the package

  The package is written whole beside --output and swapped in: the directory
  and the archives the formats write beside it land together, or nothing
  changes — a failure partway, or a package its own post-build checks fail,
  leaves a previous package exactly as it was.

  VAT never deletes what it did not produce. An --output that already holds
  anything — a non-empty directory, a file, or (with the zip / marketplace
  formats) the <output>.zip or <name>.marketplace.json beside it — is refused
  (USAGE_INVALID) and left exactly as it was, unless --force says it is a
  previous package to replace; --force never replaces a directory standing in
  an archive's place (USAGE_INVALID). --dry-run decides by the same plan and
  prints it ([dry-run] create|replace <what> <path>). An empty directory is
  replaced as-is. An --output that is, or contains, the SKILL.md or a file it
  bundles is refused (USAGE_INVALID) even with --force: VAT never writes over
  what it reads.

Output:
  YAML report on stdout (schema: packages/cli/schemas/skills-package.json):
  status ok|findings|error, examined (1 skill), findings[] (every validation
  finding, plus SKILL_PACKAGE_TOO_LARGE for a claude-web ZIP over 8 MB or
  SKILL_PACKAGING_FAILED when packaging refused the skill's content), and
  data: skill, version, outputPath (relative to the working directory; null
  when no package was produced), dryRun. Progress goes to stderr.

Exit Codes:
  0 - Packaged (or previewed with --dry-run); warnings and info do not block
  1 - An error-severity finding (nothing is packaged): the skill failed
      validation, the package failed its own post-build checks (their
      findings), packaging refused the skill's content
      (SKILL_PACKAGING_FAILED), or its claude-web ZIP exceeds 8 MB
      (SKILL_PACKAGE_TOO_LARGE)
  2 - The run could not start or finish; error.code says why: USAGE_INVALID
      (a <skill-path> naming nothing, an invalid --target, an unknown or
      empty --formats value, no project root,
      an --output already holding something and no --force, or an --output
      holding the skill's own source), INPUT_UNREADABLE
      (a <skill-path> the OS will not stat or read, or a directory in the
      project the OS will not list -- the crawl names it, dry run or real;
      this verb takes no git snapshot), RUN_INCOMPLETE (an output the OS will not let the build
      write or examine: a full disk, a read-only or unwritable output
      directory, an --output under a directory the OS will not let VAT
      examine, a file in the way, a ZIP, npm package.json or marketplace
      manifest that could not be written -- nothing of the package lands),
      or INTERNAL_ERROR (an
      unexpected failure). A previous package the swap replaced that the OS
      will not remove is a TREE_CLEANUP_INCOMPLETE warning naming it (exit 0)

Requirements:
  projectRoot: required (errors if no vibe-agent-toolkit.config.yaml or .git/ ancestor)
  config:      required file with skills.* fields populated

  See docs/concepts/roots-and-config.md for terminology.

Examples:
  $ vat skills package SKILL.md -o dist/my-skill
  $ vat skills package SKILL.md -o dist/my-skill --force   # replace the previous package
  $ vat skills package SKILL.md -o /tmp/skill --dry-run
  $ vat skills package SKILL.md -o dist/my-skill -f zip,npm
`
    );

  return command;
}

/** `vat skills package` has no `--strict`: warnings never fail it. */
const PACKAGE_GATE: Gate = { strict: false };

/** The result for a skill that is refused before anything found in it is said. */
function refusedResult(skillPath: string, issues: ValidationIssue[]): ValidationResult {
  return { path: skillPath, type: 'agent-skill', issues, ...describeIssues(issues, 'agent-skill') };
}

/**
 * Validate the skill and render every finding to stderr.
 *
 * `locationRoot` is passed, not left to the validator's default, so every
 * finding and the ZIP-ceiling finding {@link buildSkillsPackageReport} adds
 * are located against the SAME root.
 */
async function validateForPackage(
  skillPath: string,
  basePath: string,
  locationRoot: string,
  logger: ReturnType<typeof createLogger>,
  run: RunContext,
): Promise<ValidationResult> {
  logger.info(`\n🔍 Validating skill...`);
  // Before the skill is parsed: a parse error quotes the text, and that of a file that may not ship is not to be shown.
  const issues = skillFileIssues(skillPath, runSkillRegistries(run), locationRoot);
  // `{}`: this verb reads no project config (nor does `packageSkill` below). The gate
  // reads only the skill: a read the OS refuses is the input's, of its content. Through the
  // package's run, so the packager below is served the reads this gate made.
  const validationResult: ValidationResult = issues.length > 0 ? refusedResult(skillPath, issues) : await withFsFault(
    { side: 'source', origin: 'content', action: `validate the skill at ${skillPath}` },
    () => validateSkill({
      skillPath,
      run: run.population,
      rootDir: basePath,
      locationRoot,
      validation: {},
      resourcesValidation: {},
      side: 'source',
      unreadable: 'refuse',
    }),
  );

  // What was found in a document quotes it, so where one may not ship, only that is said.
  const refused = linkedDocumentIssues(skillPath, (validationResult.linkedFiles ?? []).map(({ path }) => path), locationRoot);
  const shown: ValidationResult = refused.length > 0 ? refusedResult(skillPath, refused) : validationResult;

  for (const line of formatSkillValidationLines(shown)) {
    logger.info(line);
  }
  return shown;
}

/**
 * The claude.ai ZIP ceiling, as a finding about the skill. Always `error` and
 * not overridable (`NonOverridableCode`): this verb reads no project config,
 * so a `validation.severity` key for it would parse and do nothing.
 */
function packageTooLargeIssue(message: string, location: string): ValidationIssue {
  return {
    severity: 'error',
    code: 'SKILL_PACKAGE_TOO_LARGE',
    message,
    location,
    fix: 'Link fewer or smaller resources from the skill, or package with --target claude-code, which has no upload ceiling.',
  };
}

/** What one `skills package` run produced, for {@link buildSkillsPackageReport}. */
interface SkillsPackageReportInput {
  /** The validation the gate ran — its findings are the report's. */
  validation: ValidationResult;
  data: SkillsPackageData;
  /**
   * The packager refused the skill: a claude-web ZIP over 8 MB
   * (`SKILL_PACKAGE_TOO_LARGE`) or the skill's own content
   * (`SKILL_PACKAGING_FAILED`) — its message, and the skill's `SKILL.md` location.
   */
  refused?: { code: 'SKILL_PACKAGE_TOO_LARGE' | 'SKILL_PACKAGING_FAILED'; message: string; location: string; thrown: unknown } | undefined;
  /**
   * What the package run itself found: the post-build checks a package failed (it then did not
   * land), and what its plan made and could not remove — a previous package parked by the swap,
   * a staged tree a refused run discarded — each the warning naming it. Required: a lane that
   * forgot them would publish a clean report over a failure or a leftover.
   */
  runFindings: readonly ValidationIssue[];
}

/** The finding a packaging refusal publishes. */
function refusedIssue(refused: NonNullable<SkillsPackageReportInput['refused']>): ValidationIssue {
  return refused.code === 'SKILL_PACKAGE_TOO_LARGE'
    ? packageTooLargeIssue(refused.message, refused.location)
    : packagingFailedIssue(refused.message, refused.location, 're-run vat skills package', refused.thrown);
}

const isLeftUnread = ({ code }: ValidationIssue): boolean => code === 'DOCUMENT_WITHHELD';

/**
 * THE document of one run. `examined` is the one skill; every validation
 * finding is published whatever its severity, so the status is the literal
 * `ok`/`findings` and the exit code derives from the counts — warnings never
 * block (no `--strict`), an error does.
 */
export function buildSkillsPackageReport(input: SkillsPackageReportInput): Report<SkillsPackageData> {
  const isNamed = new Set(input.validation.issues.filter(isLeftUnread).map(({ location }) => location));
  const issues = [
    ...input.validation.issues,
    ...(input.refused === undefined ? [] : [refusedIssue(input.refused)]),
    // The gate and the packager each name a document left unread: once a report.
    ...input.runFindings.filter((issue) => !isLeftUnread(issue) || !isNamed.has(issue.location)),
  ];
  return buildReport({ examined: 1, findings: toFindings(issues), data: input.data, gate: PACKAGE_GATE });
}

/**
 * Render the validation report: a headline that names what was found, then every
 * issue labelled with its own severity.
 *
 * Two silent drops used to live here. The renderer filtered to `error` and
 * `warning` only, so every `info` finding vanished; and the caller only invoked
 * it for an error result, so a warning-severity result printed a bare
 * `✅ Validation passed` — exactly the case that got swallowed.
 */
export function formatSkillValidationLines(validationResult: ValidationResult): string[] {
  const { issues, summary } = validationResult;
  if (issues.length === 0) {
    return ['✅ Validation passed — no findings'];
  }

  let headline: string;
  if (summary.errors > 0) {
    headline = `\n❌ Skill validation failed — ${formatIssueSetHeading(issues)}`;
  } else {
    const glyph = summary.warnings > 0 ? '⚠️ ' : 'ℹ️ ';
    headline = `\n${glyph} Validation passed with findings — ${formatIssueSetHeading(issues)}`;
  }

  const lines = [headline, `   Summary: ${validationResult.description}\n`];
  for (const issue of issues) {
    appendAll(lines, formatIssueLines(issue, '  '));
  }
  lines.push('');
  return lines;
}

/**
 * The name a refused package's report gives the skill: its frontmatter `name`
 * when truthy, else the first line whose trimmed text starts `# `, else
 * `unknown`. The report's own rule, kept apart from the skills lane's naming
 * (`skillNameOf`), which keys a skill rather than reports it.
 */
function extractSkillName(parseResult: ParseResult): string {
  if (parseResult.frontmatter?.['name']) {
    return parseResult.frontmatter['name'] as string;
  }

  // Try to extract H1
  const lines = parseResult.content.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed.startsWith('# ')) {
      return trimmed.slice(2).trim();
    }
  }

  return 'unknown';
}

/**
 * Calculate estimated ZIP size for files
 */
function calculateZipSize(skillPath: string, linkedFiles: string[], within: string): number {
  let totalSize = 0;
  // The skill the operator named: its own `within`.
  totalSize += requireFollowedStatSync(skillPath, skillPath).size;

  for (const file of linkedFiles) {
    // Read beneath the base links resolve against: a file that resolves to nothing weighs nothing.
    const stats = followedStatSync(file, within);
    if (stats !== undefined) {
      totalSize += stats.size;
    }
  }

  // Rough estimate: 60% compression for markdown
  return Math.round((totalSize * 0.6) / 1024);
}

/** A path as the report publishes it: relative to the working directory, forward slashes. */
function reportPath(path: string): string {
  return toForwardSlash(safePath.relative(currentDirectory(), safePath.resolve(path)));
}

/** The frontmatter `version` as the report publishes it: a string, or `null` when none is declared. */
function frontmatterVersion(parseResult: ParseResult): string | null {
  const version = parseResult.frontmatter?.['version'];
  return typeof version === 'string' || typeof version === 'number' ? String(version) : null;
}

/**
 * The `--formats` value, or the invocation's mistake. An unknown name used to
 * be dropped by the packager, so `--formats zpi` wrote only the directory and
 * exited 0.
 */
function resolvePackageFormats(rawFormats: string | undefined): PackageFormat[] {
  if (rawFormats === undefined) return [...DEFAULT_FORMATS];
  const requested = rawFormats.split(',').map((format) => format.trim()).filter((format) => format !== '');
  const unknown = requested.filter((format) => !(VALID_FORMATS as readonly string[]).includes(format));
  if (requested.length === 0 || unknown.length > 0) {
    const quoted = unknown.map((format) => JSON.stringify(format)).join(', ');
    const named = unknown.length > 0 ? `Unknown --formats value(s): ${quoted}` : '--formats names no format';
    throw new CommandRefusalError('USAGE_INVALID', `${named}. Valid formats are: ${VALID_FORMATS.join(', ')}`);
  }
  return requested as PackageFormat[];
}

/** Test seam: the report's pure field derivations, and the `--formats` resolver. */
export const __internal = { extractSkillName, failedChecksReport, frontmatterVersion, reportPath, resolvePackageFormats, resolveTarget };

/**
 * Preview the package: the packager's own dry run (`dryRun: true`), so the
 * project crawl, the link walk and the output check that can refuse the real run
 * refuse the preview the same way — and the file list is the one the real run
 * would copy. Runs after the validation gate passed.
 */
async function previewPackage(
  skillPath: string,
  options: SkillsPackageCommandOptions,
  packageOptions: PackageSkillOptions,
  logger: ReturnType<typeof createLogger>
): Promise<SkillsPackageData> {
  logger.info(`🔍 Dry-run: Analyzing skill packaging...`);
  logger.info(`   Source: ${skillPath}`);
  logger.info(`   Output: ${options.output}`);

  const plan = await packageSkill(skillPath, { ...packageOptions, dryRun: true });
  logger.info(`   Skill: ${plan.skill.name}`);
  // The output's plan, as the real run would carry it out: one line per change.
  for (const line of plan.plannedChanges ?? []) {
    logger.info(`   [dry-run] ${line}`);
  }

  logger.info(`\n📁 Files to be packaged:`);
  logger.info(`   - SKILL.md (root)`);
  for (const file of plan.files.dependencies) {
    logger.info(`   - ${toForwardSlash(file)}`);
  }
  logger.info(`\n   Total: ${plan.files.dependencies.length + 1} files`);

  const formats = packageOptions.formats ?? [];
  logger.info(`\n📦 Formats to create:`);
  for (const format of formats) {
    logger.info(`   - ${format}`);
  }

  if (formats.includes('zip')) {
    const estimatedZipSize = calculateZipSize(skillPath, (plan.plannedSources ?? []).filter((file) => file !== skillPath), resolveBasePath(options, skillPath));
    logger.info(`\n📊 Estimated ZIP size: ~${estimatedZipSize}KB`);
  }

  logger.info(`\n✅ Dry-run complete (no files created)`);
  logger.info(`   Run without --dry-run to create the package`);
  return { skill: plan.skill.name, version: plan.skill.version ?? null, outputPath: reportPath(options.output), dryRun: true };
}

/**
 * Which finding a `packageSkill` throw is, or `undefined` for a defect. Only
 * the packager's CODED refusals are findings about the skill — the claude.ai
 * ZIP ceiling, and its refusal of the skill's own content; an uncoded throw is
 * VAT's, and reaches the command's `INTERNAL_ERROR`.
 */
export function packagingRefusalCode(error: unknown): 'SKILL_PACKAGE_TOO_LARGE' | 'SKILL_PACKAGING_FAILED' | undefined {
  if (error instanceof ZipSizeLimitError) return 'SKILL_PACKAGE_TOO_LARGE';
  return isSkillPackagingInputError(error) ? 'SKILL_PACKAGING_FAILED' : undefined;
}

/** The `--target` value, or the invocation's mistake. */
function resolveTarget(rawTarget: string): PackagingTarget {
  if (!VALID_TARGETS.includes(rawTarget as PackagingTarget)) {
    throw new CommandRefusalError(
      'USAGE_INVALID',
      `Invalid --target value: "${rawTarget}". Valid targets are: ${VALID_TARGETS.join(', ')}`,
    );
  }
  return rawTarget as PackagingTarget;
}

/**
 * Package the skill — or, with `--dry-run`, preview it through the same packager
 * call. A claude-web ZIP over the 8 MB claude.ai ceiling, and the packager
 * refusing the skill's own content, are FINDINGS about the skill, not failures of
 * the run; every other throw reaches the command's refusal.
 */
async function packageAndReport(
  skillPath: string,
  options: SkillsPackageCommandOptions,
  packaging: { readonly target: PackagingTarget; readonly formats: readonly PackageFormat[]; readonly registries: RunSkillRegistries },
  validation: ValidationResult,
  locationRoot: string,
  logger: ReturnType<typeof createLogger>
): Promise<Report<SkillsPackageData>> {
  const packageOptions: PackageSkillOptions = {
    formats: [...packaging.formats],
    rewriteLinks: resolveRewriteLinks(options),
    outputPath: options.output,
    target: packaging.target,
    registries: packaging.registries,
    ...(options.force === true && { replaceExistingOutput: true }),
  };
  // Only set when explicitly supplied — packageSkill() owns the fallback for
  // this field, so an unconditional resolveBasePath() here would change it.
  if (options.basePath) {
    packageOptions.basePath = options.basePath;
  }

  try {
    if (options.dryRun === true) {
      return buildSkillsPackageReport({ validation, data: await previewPackage(skillPath, options, packageOptions, logger), runFindings: [] });
    }
    const result = await packageSkill(skillPath, packageOptions);
    const leftovers = leftoverIssuesOfWarnings(result.residue);
    logger.info(`✅ Packaged skill: ${result.skill.name}`);
    logger.info(`   Output: ${result.outputPath}`);
    if (result.artifacts?.['zip']) {
      logger.info(`   ZIP: ${basename(result.artifacts['zip'])}`);
    }
    return buildSkillsPackageReport({
      validation,
      data: { skill: result.skill.name, version: result.skill.version ?? null, outputPath: reportPath(result.outputPath), dryRun: false },
      // The packager would rewrite an HTML page, which the gate follows no link into: it names one the gate did not.
      runFindings: [...collectPostBuildIssues(result).filter(isLeftUnread), ...leftovers],
    });
  } catch (error) {
    if (isVatError(error, SKILL_PACKAGE_CHECKS_FAILED_CODE)) return failedChecksReport(error as SkillPackageChecksFailedError, validation, logger);
    const code = packagingRefusalCode(error);
    if (code === undefined) throw error;
    const message = errorMessageOf(error);
    logger.error(`Package failed: ${message}`);
    // A SKILL.md the parse worker refuses (the refusal itself, usually) reports as unnamed.
    const read = await skillDocumentOrRefused(skillPath, { dispatcher: undefined });
    return buildSkillsPackageReport({
      validation,
      // The package is one plan: a refused one — a too-large ZIP included — landed nothing.
      data: {
        skill: read.kind === 'refused' ? 'unknown' : extractSkillName(read.document),
        version: read.kind === 'refused' ? null : frontmatterVersion(read.document),
        outputPath: null,
        dryRun: options.dryRun === true,
      },
      refused: { code, message, location: issueLocation(skillPath, locationRoot), thrown: error },
      runFindings: leftoverIssuesOf(error),
    });
  }
}

/**
 * A package its own post-build checks failed: it did not land (the previous output is as it was),
 * and this lane publishes the checks' own findings — exit 1, `outputPath: null` — with what the
 * discard could not remove.
 */
function failedChecksReport(
  error: SkillPackageChecksFailedError,
  validation: ValidationResult,
  logger: ReturnType<typeof createLogger>,
): Report<SkillsPackageData> {
  const { result } = error;
  const postBuild = collectPostBuildIssues(result);
  logger.error(`Package failed its post-build checks: nothing was written to ${result.outputPath}`);
  for (const issue of postBuild) {
    for (const line of formatIssueLines(issue, '  ')) logger.error(line);
  }
  return buildSkillsPackageReport({
    validation,
    data: { skill: result.skill.name, version: result.skill.version ?? null, outputPath: null, dryRun: false },
    runFindings: [...postBuild, ...leftoverIssuesOf(error)],
  });
}

/**
 * The SKILL.md the argument names, or the invocation's refusal — the same
 * policy `vat skill review` applies to its path: a path naming nothing is
 * `USAGE_INVALID`, one the OS will not stat is `INPUT_UNREADABLE`. Decided here,
 * before the validator, whose own existence probe cannot tell the two apart, by a
 * `stat` that reads nothing: a file the OS stats but will not READ is refused by
 * the gate's coded read, the run's one read of it.
 */
function resolvePackageSource(skillPath: string): string {
  const skillFile = resolveSkillPath(skillPath);
  requireInputPath(skillFile, skillFile, { origin: 'argument', message: `Path does not exist: ${skillFile}` }, everywhere('source'));
  return skillFile;
}

/** One run, as the report it publishes: the gate's failure, a dry run's preview, or the package. */
function runPackage(
  skillPathArg: string,
  options: SkillsPackageCommandOptions,
  logger: ReturnType<typeof createLogger>
): Promise<Report<SkillsPackageData>> {
  const skillPath = resolvePackageSource(skillPathArg);
  // Spec §7: `vat skills package` requires a projectRoot — fails fast at
  // the CLI boundary if no config or git ancestor exists.
  const projectRoot = requireProjectRoot(currentDirectory(), 'vat skills package');

  logger.info(`📦 Packaging skill: ${skillPathArg}`);
  const target = resolveTarget(options.target ?? DEFAULT_TARGET);
  const formats = resolvePackageFormats(options.formats);

  // One run for the package, rooted at the project root this command required, opened before the
  // gate so the gate and the packager read each file once between them. What the package writes
  // is planned inside `packageSkill`, whose crawls pass it.
  return withRunContext({ verb: VERB, projectionStore: 'on-demand', root: projectRoot, tree: 'writes', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, async (run) => {
    // VALIDATE FIRST - shift left to catch errors early.
    const skillDir = dirname(skillPath);
    const locationRoot = findProjectRoot(skillDir) ?? skillDir;
    const validation = await validateForPackage(skillPath, resolveBasePath(options, skillPath), locationRoot, logger, run);
    logger.info('');

    if (validation.summary.errors > 0) {
      // The gate stopped it: nothing was packaged, and the document says so.
      const skill = validation.metadata?.name ?? basename(skillDir);
      return buildSkillsPackageReport({ validation, data: { skill, version: null, outputPath: null, dryRun: options.dryRun === true }, runFindings: [] });
    }
    return packageAndReport(skillPath, options, { target, formats, registries: runSkillRegistries(run) }, validation, locationRoot, logger);
  });
}

async function packageCommand(
  skillPath: string,
  options: SkillsPackageCommandOptions
): Promise<void> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  let report: Report<SkillsPackageData>;
  try {
    report = await runPackage(skillPath, options, logger);
  } catch (error) {
    endWithRefusal(VERB, refusalCodeOf(error), error, 'yaml', PACKAGE_GATE, NOTHING_FINISHED);
  }
  endWithReport(VERB, report, 'yaml');
}
