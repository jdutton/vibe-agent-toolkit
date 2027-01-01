/**
 * `vat skill review <path>` — single-skill deep review
 *
 * Combines automated validation (via validateSkillForPackaging) with the
 * manual skill-quality checklist. Output is organized by checklist section:
 * each section shows automated findings that landed in it alongside the
 * judgment-call items a reviewer should walk through.
 *
 * This is a thin presentation layer. No new validation logic lives here —
 * the automated portion is the same code path used by `vat skills validate`.
 */

import { dirname } from 'node:path';

import {
  resolveAnchorRoot,
  validateSkillForPackaging,
  type PackagingValidationResult,
} from '@vibe-agent-toolkit/agent-skills';
import type { Target } from '@vibe-agent-toolkit/claude-marketplace';
import {
  buildReport,
  compareSeverity,
  countBySeverity,
  toFindings,
  withDurationMs,
  type Gate,
  type SeverityCounts,
  type ValidationConfig,
  type ValidationIssue,
} from '@vibe-agent-toolkit/schema';
import { everywhere, safePath } from '@vibe-agent-toolkit/utils';
import { currentDirectory } from '@vibe-agent-toolkit/utils/io';
import { Command } from 'commander';

import { resolveProjectDeclaredEvalSuites, resolveProjectResourcesValidation, resolveSkillPackagingConfig, withValidation } from '../../skill-resolution/packaging-config.js';
import { CommandRefusalError, refusalCodeOf } from '../../utils/command-refusal.js';
import { endWithRefusal, endWithReport, NOTHING_FINISHED } from '../../utils/document-writer.js';
import { formatIssueLines } from '../../utils/issue-rendering.js';
import { createLogger, type Logger } from '../../utils/logger.js';
import { projectRootOrNull, requireInputPath } from '../../utils/project-root-policy.js';
import { NO_HOME_SETTLED_LISTENER, withRunContext } from '../../utils/resource-loader.js';
import { renderSkillQualityFooter } from '../../utils/skill-quality-footer.js';
import { runSkillRegistries } from '../../utils/skill-registries.js';
import { applyConfigVerdicts } from '../../utils/verdict-helpers.js';

import {
  CHECKLIST_SECTIONS,
  MANUAL_CHECKLIST_ITEMS,
  sectionForCode,
  type ChecklistSection,
} from './review-checklist.js';
import type { SkillReviewData, SkillReviewReport } from './review-schema.js';

/** The verb, as its report and its run's lane (`RUN_MEMBER_BYTES`) name it. */
const VERB = 'skill review';

export interface SkillReviewCommandOptions {
  yaml?: boolean;
  /** Treat warnings as failing: end on `FINDINGS` when any warning is present. */
  strict?: boolean;
  debug?: boolean;
}


/**
 * Resolve the caller's argument to the absolute path of a skill markdown file.
 *
 * Accepts:
 * - a path to a SKILL.md file directly
 * - a path to any single-file skill (.md)
 * - a directory that contains SKILL.md at its root
 *
 * Refuses other inputs (missing path, non-.md file, directory without
 * SKILL.md) as `USAGE_INVALID`: each is the invocation naming nothing
 * reviewable. Frontmatter validity is not checked here — the downstream
 * packaging validator handles that.
 */
export function resolveSkillPath(pathArg: string): string {
  const absolute = safePath.resolve(pathArg);

  // Absent is the invocation's mistake; an `EACCES` parent is the input's refusal.
  // The operator's own argument: its own `within`.
  const stat = requireInputPath(absolute, absolute, { origin: 'argument', message: `Path does not exist: ${absolute}` }, everywhere('source'));

  if (stat.isFile()) {
    if (!absolute.endsWith('.md')) {
      throw new CommandRefusalError('USAGE_INVALID', `Expected a markdown file (.md) or a skill directory. Got: ${pathArg}`);
    }
    return absolute;
  }

  if (stat.isDirectory()) {
    const candidate = safePath.join(absolute, 'SKILL.md');
    // `stat`, not `existsSync`: a directory the OS will not read answers
    // `existsSync` false too, and that is not "no SKILL.md" — the user's own
    // directory refused the read, so it is INPUT_UNREADABLE.
    requireInputPath(candidate, absolute, {
      origin: 'argument',
      message: `No SKILL.md found in directory: ${pathArg}. Point at the skill directory (containing SKILL.md) or the SKILL.md file directly.`,
    }, everywhere('source'));
    return candidate;
  }

  throw new CommandRefusalError('USAGE_INVALID', `Path is neither a file nor a directory: ${pathArg}`);
}

/**
 * Group all emitted issues by checklist section. Severity ordering inside a
 * section is: error > warning > info so the most severe finding is rendered
 * first.
 */
function groupIssuesBySection(
  issues: readonly ValidationIssue[],
): Map<ChecklistSection, ValidationIssue[]> {
  const grouped = new Map<ChecklistSection, ValidationIssue[]>();
  for (const section of CHECKLIST_SECTIONS) {
    grouped.set(section, []);
  }
  for (const issue of issues) {
    const section = sectionForCode(issue.code);
    grouped.get(section)?.push(issue);
  }

  for (const list of grouped.values()) {
    list.sort((a, b) => compareSeverity(a.severity, b.severity));
  }
  return grouped;
}

/**
 * Render the human-readable review report to stderr (logger). Structured
 * output goes to stdout via {@link buildReviewReport}.
 */
function renderHumanReport(
  result: PackagingValidationResult,
  skillPath: string,
  grouped: Map<ChecklistSection, ValidationIssue[]>,
  logger: Logger,
): void {
  // One collapse, from schema: `allErrors` carries info issues despite the
  // name, and there is no `activeInfo` bucket to read them from.
  const counts = countBySeverity(result.allErrors);

  logger.info('');
  logger.info(`Reviewing skill: ${result.skillName}`);
  logger.info(`Source: ${skillPath}`);
  logger.info(
    `Summary: ${counts.errors} error(s), ${counts.warnings} warning(s), ${counts.info} info`,
  );
  logger.info(
    `Metadata: ${result.metadata.skillLines} SKILL.md lines, ${result.metadata.totalLines} total lines across ${result.metadata.fileCount} file(s)`,
  );

  logger.info('');
  logger.info('Automated findings (grouped by checklist section):');

  let hasAny = false;
  for (const section of CHECKLIST_SECTIONS) {
    const issues = grouped.get(section) ?? [];
    if (issues.length === 0) continue;
    hasAny = true;
    logger.info(`\n  ${section} (${issues.length}):`);
    for (const issue of issues) {
      renderIssue(issue, logger);
    }
  }
  if (!hasAny) {
    logger.info('  (none — every automated check passed)');
  }

  logger.info('');
  logger.info('Manual review checklist (judgment calls — walk through these):');
  for (const section of CHECKLIST_SECTIONS) {
    const items = MANUAL_CHECKLIST_ITEMS[section];
    if (items.length === 0) continue;
    logger.info(`\n  ${section}:`);
    for (const item of items) {
      logger.info(`    [ ] ${item}`);
    }
  }
}

/** Render a single validation issue in the human report. */
function renderIssue(issue: ValidationIssue, logger: Logger): void {
  for (const line of formatIssueLines(issue, '    ')) logger.info(line);
}

/**
 * The machine-readable review, for `--yaml` (e.g. CI consumption).
 *
 * `examined` is 1: a review looks at ONE skill, and the denominator says so
 * rather than leaving a reader to infer it from `skill`. Pure, so the shape is
 * unit-testable without a validator run.
 *
 * @param result - The validator's result
 * @param skillPath - The path the caller named
 * @param grouped - The findings by checklist section
 * @param gate - The gate the review is judged by (`--strict`)
 * @returns The report
 */
export function buildReviewReport(
  result: PackagingValidationResult,
  skillPath: string,
  grouped: ReadonlyMap<ChecklistSection, readonly ValidationIssue[]>,
  gate: Gate,
): SkillReviewReport {
  const findings = CHECKLIST_SECTIONS.flatMap((section) => toFindings(grouped.get(section) ?? []));
  const sections = CHECKLIST_SECTIONS.map((section) => ({
    section,
    codes: toFindings(grouped.get(section) ?? []).map((issue) => issue.code),
    manual: [...MANUAL_CHECKLIST_ITEMS[section]],
  }));
  return buildReport<SkillReviewData>({
    gate,
    examined: 1,
    findings,
    data: {
      skill: result.skillName,
      source: skillPath,
      metadata: {
        ...result.metadata,
        excludedReferences: result.metadata.excludedReferences.map((detail) => ({
          path: detail.path,
          reason: detail.reason,
          ...(detail.matchedPattern === undefined ? {} : { matchedPattern: detail.matchedPattern }),
        })),
      },
      sections,
    },
  });
}

/**
 * Footer: share the checklist link when any skill-level finding fires. Whether
 * one did is read from the report's own `summary` — an error or a warning —
 * so the footer and the written document cannot disagree.
 */
function renderFooter(result: PackagingValidationResult, summary: SeverityCounts, logger: Logger): void {
  const emittedCodes = new Set<string>();
  for (const issue of result.allErrors) {
    emittedCodes.add(issue.code);
  }
  renderSkillQualityFooter(logger, summary.errors + summary.warnings > 0, emittedCodes);
}

/** How {@link reviewSkill} judges and renders. */
interface SkillReviewOptions {
  readonly gate: Gate;
  /** Whether to render the human report as well as the footer. */
  readonly human: boolean;
  /** The `validation:` the caller sets in place of every one the project's config holds, or `undefined` for none. */
  readonly validation: ValidationConfig | undefined;
}

/** Review one skill (a file, or a directory holding SKILL.md), rendering through `logger`; every refusal is thrown. */
export async function reviewSkill(pathArg: string, options: SkillReviewOptions, logger: Logger): Promise<SkillReviewReport> {
  const { gate, human, validation } = options;
  const startTime = Date.now();
  // Spec §7: `vat skill review` uses `tolerate null` (single-skill review
  // operates with or without a governing project). Per-skill config now flows
  // through the shared resolveSkillPackagingConfig walk-up (the same one audit
  // uses), so review, audit, and skill test stay in lockstep.
  const projectRoot = projectRootOrNull(currentDirectory());

  const skillPath = resolveSkillPath(pathArg);
  logger.debug(`Reviewing SKILL.md at: ${skillPath}`);

  // `'refuse'` on both: a review that cannot tell whether this skill is
  // declared, or which suites are the project's, would report against the
  // wrong rules at exit 0. The throw becomes the caller's refusal
  // (`CONFIG_INVALID` for a broken config, `INPUT_UNREADABLE` for a refused
  // listing), exit 2.
  const packagingConfig = withValidation((await resolveSkillPackagingConfig(skillPath, 'refuse', undefined)) ?? {}, validation);
  // Project-wide test input: a review of skill A must not count skill B's eval
  // suite as content A ships. Memoized per config root; `[]` in wild mode.
  const projectSkills = await resolveProjectDeclaredEvalSuites(skillPath, 'refuse', undefined);
  // One run for the review, rooted at the project when there is one and at the
  // skill's own directory when there is none.
  const result = await withRunContext({ verb: VERB, projectionStore: 'on-demand', root: projectRoot ?? dirname(skillPath), tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, (run) =>
    validateSkillForPackaging(skillPath, validation ?? resolveProjectResourcesValidation(skillPath), packagingConfig, 'source', {
      projectSkills,
      registries: runSkillRegistries(run),
      // Same ruling as the discovery above: a review is acted on whole, so a
      // directory the registry crawl cannot list refuses it by name.
      unreadable: 'refuse',
      // A review only reads the project.
      outputs: [],
      skillFile: 'not-judged',
      checkUnreferencedFiles: false,
    }),
  );
  // The anchor root for a single-skill review is the skill's own project
  // boundary — the same base the packaging validator anchored its issues
  // against, so one report speaks one coordinate system.
  applyConfigVerdicts(
    result,
    packagingConfig.targets as readonly Target[] | undefined,
    skillPath,
    resolveAnchorRoot(undefined, dirname(skillPath)),
  );

  const grouped = groupIssuesBySection(result.allErrors);

  const report = withDurationMs(buildReviewReport(result, skillPath, grouped, gate), Date.now() - startTime);
  if (human) renderHumanReport(result, skillPath, grouped, logger);
  renderFooter(result, report.summary, logger);
  return report;
}

export async function reviewCommand(
  pathArg: string | undefined,
  options: SkillReviewCommandOptions,
): Promise<void> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  const format = options.yaml === true ? 'yaml' : 'text';
  const gate: Gate = { strict: options.strict === true };

  try {
    if (pathArg === undefined || pathArg === '') {
      throw new CommandRefusalError('USAGE_INVALID', 'Missing required argument: <path> (path to SKILL.md or a skill directory)');
    }

    const report = await reviewSkill(pathArg, { gate, human: options.yaml !== true, validation: undefined }, logger);

    // The code derives from the written document. Errors fail; warnings fail
    // only under `--strict`, which the report records as its `gate` — this
    // used to exit 1 on a warning while every sibling exited 1 on errors only.
    // Without `--yaml` the human report is on stderr and stdout carries nothing.
    endWithReport(VERB, report, format);
  } catch (error) {
    endWithRefusal(VERB, refusalCodeOf(error), error, format, gate, NOTHING_FINISHED);
  }
}

export function createSkillReviewCommand(): Command {
  const command = new Command('review');

  command
    .description('Deep-review a single skill: automated findings plus a manual rubric walkthrough')
    .argument('<path>', 'Path to a SKILL.md file, a single-file skill (.md), or a skill directory containing SKILL.md')
    .option('--yaml', 'Emit machine-readable YAML on stdout (for CI consumption)')
    .option('--strict', 'Exit 1 on warnings as well as errors')
    .option('--debug', 'Enable debug logging')
    .action(reviewCommand)
    .addHelpText(
      'after',
      `
Description:
  Runs the same validation as 'vat skills validate' against a single skill,
  then groups the findings by the section of the skill-quality checklist
  they belong to, and prints the judgment-call items from that checklist
  as a walk-through rubric for a reviewer to complete.

  Path: a SKILL.md file, any single-file skill (.md), or a directory containing SKILL.md at its root.
  Config: when run inside a VAT project, the matching skills.config entry is
  used automatically (same packaging options as 'vat skills build/validate').

  Output:
    Default: human-readable report to stderr (automated findings grouped by
             checklist section, then the manual walkthrough).
    --yaml:  the report envelope as YAML on stdout — status (ok | findings),
             examined (always 1), findings, summary {errors, warnings, info},
             and data.sections: every checklist section with the codes of
             the findings that landed in it and its manual items. The exit
             code is derived from the same document: exit 1 iff
             summary.errors > 0, or summary.warnings > 0 under --strict.

Exit Codes:
  0 - No error-severity finding (warnings and info are in the report; --strict promotes warnings)
  1 - At least one error present, or any warning under --strict
  2 - The command could not do its job; with --yaml, \`error.code\` says which:
      USAGE_INVALID (a path naming no skill), CONFIG_INVALID (a config that does
      not parse), INPUT_UNREADABLE (a directory the OS would not read),
      INTERNAL_ERROR (a VAT defect)

Requirements:
  projectRoot: optional (tolerates absence)
  config:      optional (uses defaults if absent)

  See docs/concepts/roots-and-config.md for terminology.

Example:
  $ vat skill review packages/my-skills/src/skills/ado/SKILL.md
`,
    );

  return command;
}
