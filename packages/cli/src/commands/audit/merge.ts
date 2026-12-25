/**
 * What an audit reports of all it found: the one step between the results of a run and its document, for `--user` and a
 * path alike. In order: what was not read is filed, what `--exclude` names goes, each finding gets its severity, and
 * what is said twice of one place is said once. The rows are counted after it.
 */
import { describeIssues, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import { partitionNotAdmitted } from '@vibe-agent-toolkit/resources';
import { compareSeverity, type IssueSeverity, resolveFindings, type SeverityConfig, type ValidationConfig, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';

import { loadConfig } from '../../utils/config-loader.js';

import { isWithin } from './distributed-tree.js';
import { isExcludedByMatcher, type ScanLogger, userExcludeMatch } from './scan-population.js';
import { isUnreadablePathResult, pathOf, placesOf, placesUnder, type UnreadPaths } from './unread.js';

/** What the operator left out with `--exclude`, and the directories its patterns are relative to: what they had scanned. */
export interface Excluded {
  readonly isExcluded: (path: string) => boolean;
  readonly bases: readonly string[];
}

/** What decides the report of a run. */
interface AuditMerge {
  readonly unread: UnreadPaths;
  readonly exclude: Excluded;
  readonly validation: AuditedValidation;
  readonly projectRoot: string;
}

/** The results a run reports, of the `results` it found and the paths it could not read. */
export function mergeResults(results: readonly ValidationResult[], { unread, exclude, validation, projectRoot }: AuditMerge): ValidationResult[] {
  const { locationRoot } = unread;
  const kept = withoutExcluded(unread.filedWith(results, exclude.isExcluded), exclude, locationRoot);
  return withoutRepeats(rated(kept, validation, { locationRoot, projectRoot }), locationRoot);
}

/** `result` with those of its issues that `isKept`; `null` for a refused path's row with none left, which has nothing to say. */
function keeping(result: ValidationResult, isKept: (issue: ValidationIssue) => boolean): ValidationResult | null {
  const issues = result.issues.filter((issue) => isKept(issue));
  if (issues.length === result.issues.length) return result;
  return issues.length === 0 && isUnreadablePathResult(result) ? null : withIssues(result, issues);
}

const withIssues = (result: ValidationResult, issues: ValidationIssue[]): ValidationResult =>
  ({ ...result, ...describeIssues(issues, result.type), issues });

const PLUGIN: ValidationResult['type'] = 'claude-plugin';

const isRefusal = ({ code }: ValidationIssue): boolean => code === 'SCAN_PATH_UNREADABLE';

/**
 * Whether the operator left a path out with `--exclude`: they asked not to hear of it, whichever step met it. Only the operator's own patterns count. A project's
 * `resources.exclude` says nothing about what its skills ship, so a `files:` pattern over an
 * excluded `dist/` still reports what it could not read.
 *
 * A path can be outside what is scanned. A pattern of the operator's matches it as it is spelled from
 * the scanned directory (`../dist/**`), or from the nearest directory that holds both (`dist/**`):
 * never by a directory the scan is itself in, which would match everything outside.
 */
export function excludedBy(patterns: readonly string[], bases: readonly string[], locationRoot: string): Excluded {
  if (patterns.length === 0) return { isExcluded: () => false, bases };
  const isMatch = userExcludeMatch(patterns);
  const isInsideExcluded = (path: string): boolean => bases.some((base) => isExcludedByMatcher({ isMatch, base }, base, path));
  const isOutsideExcluded = (path: string): boolean => bases.some((base) => {
    const shared = nearestHolding(base, path);
    return isExcludedByMatcher({ isMatch, base }, shared, path) || isExcludedByMatcher({ isMatch, base: shared }, shared, path);
  });
  return { isExcluded: (path) => relativeEscapesRoot(safePath.relative(locationRoot, path)) ? isOutsideExcluded(path) : isInsideExcluded(path), bases };
}

/**
 * `results` minus what was left out: each row of such a path, so that it is not counted as examined, and in the other
 * rows each finding that is filed there, or that says a link there could not be used.
 *
 * The manifest or the SKILL.md of the very directory the operator named is what they asked about, so what is wrong in it is
 * said even so. That it was refused is not.
 */
function withoutExcluded(results: readonly ValidationResult[], { isExcluded, bases }: Excluded, locationRoot: string): ValidationResult[] {
  const keptOf = (result: ValidationResult): ValidationResult | null => {
    const isOfDirectory = result.type === PLUGIN || result.type === 'marketplace';
    const isNamed = bases.includes(isOfDirectory ? result.path : safePath.resolve(result.path, '..'));
    if (!isNamed && isExcluded(result.path)) return null;
    const manifest = isOfDirectory ? safePath.join(result.path, '.claude-plugin') : result.path;
    return keeping(result, (issue) => {
      const [path, target] = placesOf(result, issue, locationRoot);
      if (target !== undefined && isExcluded(target)) return false;
      return path === undefined || !isExcluded(path) || (isNamed && !isRefusal(issue) && isWithin(manifest, path));
    });
  };
  return results.map((result) => keptOf(result)).filter((result) => result !== null);
}

/** The directory nearest to `directory`, itself or one above it, that `path` is in; the topmost when none is (another drive). */
function nearestHolding(directory: string, path: string): string {
  const above = safePath.resolve(directory, '..');
  return above === directory || !relativeEscapesRoot(safePath.relative(directory, path)) ? directory : nearestHolding(above, path);
}

/** The parts of a project config that decide how a finding is reported. */
interface AuditedValidation {
  readonly resources: ValidationConfig;
  readonly skillDefaults: ValidationConfig;
  /** The skill's own block, by its name. */
  readonly ofSkill: (name: string) => ValidationConfig;
}

/**
 * The caller's `validation:` in place of every one the audited project's config holds, or the
 * config's own when the caller sets none.
 *
 * Reading the config is guarded: the scan has ALREADY run and collected every
 * finding by now, and throwing would discard them to report a problem with a file
 * that only decides which findings to *hide*. No config means default severities,
 * which can only show more than the adopter asked for. It is said at `warn`, not
 * `debug`: every override they wrote is then inert.
 */
export function auditedValidation(
  configRoot: string,
  validation: ValidationConfig | undefined,
  logger: ScanLogger,
): AuditedValidation {
  if (validation !== undefined) return { resources: validation, skillDefaults: validation, ofSkill: () => ({}) };
  let config: ReturnType<typeof loadConfig>;
  try {
    config = loadConfig(configRoot, 'source');
  } catch (err) {
    logger.warn(`Config could not be read; severity overrides are not applied: ${String(err)}`);
  }
  return {
    resources: config?.resources?.validation ?? {},
    skillDefaults: config?.skills?.defaults?.validation ?? {},
    ofSkill: (name) => config?.skills?.config?.[name]?.validation ?? {},
  };
}

/**
 * Apply severity resolution to validation results.
 *
 * Audit shows everything: it applies `validation.severity` to decide what to
 * show and at what severity, but deliberately ignores `validation.allow`.
 *
 * **Both directions, via the one shared resolver**: `error`, `warning` and
 * `info` promote or demote exactly as `ignore` drops.
 *
 * Status and counts are re-derived from the resolved severities by
 * {@link withIssues}, so a promotion moves the reported STATUS — which
 * describes the findings — and never the exit code, which describes whether the
 * run completed. The two are different questions and audit publishes both; see
 * `handleAuditResults` and the `Output` section of this command's help.
 * `vat verify` derives its exit code from severity because it is a gate; this
 * command is a report.
 *
 * THREE scopes, least specific first:
 *  - `resources.validation.severity` — the PROJECT-WIDE map `vat resources
 *    validate` already honours, applied FIRST — a `skills` scope naming the
 *    same code is the more specific statement and wins.
 *  - `skills.defaults.validation.severity` — the PROJECT-WIDE map, applied to
 *    every result this run produced, including `claude-plugin` and `marketplace`
 *    ones (a plugin-tree finding has no per-skill key that could name it).
 *  - `skills.config.<name>.validation.severity` — layered on top, and only for a
 *    result that names a skill, since that key is keyed by skill name.
 *
 * KNOWN, DELIBERATELY NOT FIXED — per-skill scope cannot reach a finding nested
 * inside a plugin tree, even when that finding IS attributable to a skill.
 * `vat audit <plugin dir>` reports two findings: the plugin root's `CLAUDE.md`
 * (attributable to no skill, which is the case the project-wide scope above was
 * added for) and an `AGENTS.md` nested inside one of the plugin's OWN skills,
 * which is attributable. Measured: neither moves under
 * `skills.config.<that skill>` nor under `skills.config.<the plugin's name>`;
 * only the project-wide `skills.defaults` moves them. The mechanism is the line
 * below — a `claude-plugin` result is no `agent-skill`, so `skillName`
 * is `undefined` and the per-skill map is never consulted, no matter which name
 * the adopter writes.
 *
 * The consequence worth stating plainly: an adopter with ONE intentional
 * agent-instruction file in ONE plugin has to silence the code project-wide in
 * this lane, losing the detector everywhere else. The marketplace lane has the
 * same project-wide-only limitation for a different reason, recorded there: both
 * marketplace config schemas are `.strict()` with no `validation` key at all.
 *
 * @param results - Raw validation results from skill/plugin validators
 * @param validation - What {@link auditedValidation} answered for the audited project
 * @returns New results array with ignored codes removed from issues
 */
function rated(
  results: ValidationResult[],
  validation: AuditedValidation,
  roots: { readonly locationRoot: string; readonly projectRoot: string },
): ValidationResult[] {
  // The one exception to "audit applies no allow list": a file the scan
  // enumerated and could not read or parse is resolved through the project's
  // `resources.validation` — its allow list AND its severity, and no other
  // config's — as in every other verb (`not-admitted.ts`).
  const resourceValidation = validation.resources;
  const projectSeverity: NonNullable<SeverityConfig['severity']> =
    { ...resourceValidation.severity, ...validation.skillDefaults.severity };

  // A refused path's row exists only to carry its finding: with that one ignored it goes, for a row with none left would
  // say that a path which was never read had passed.
  return results.flatMap((result) => {
    const skillName = result.type === 'agent-skill' ? result.metadata?.name : undefined;
    const perSkillSeverity = skillName === undefined ? {} : validation.ofSkill(skillName).severity;

    // Merge, least specific first: resources → skills.defaults → skills.config.<name>
    const effectiveSeverity: NonNullable<SeverityConfig['severity']> =
      { ...projectSeverity, ...perSkillSeverity };

    if (Object.keys(effectiveSeverity).length === 0 && resourceValidation.allow === undefined) {
      return [result];
    }

    // In place, one at a time: the comparison below is by index.
    const resolvedIssues = result.issues.flatMap((issue) => {
      const { rest, notAdmitted } = partitionNotAdmitted([issue], resourceValidation, roots);
      return [...resolveFindings(rest, { severity: effectiveSeverity }), ...notAdmitted];
    });

    // Short-circuit only when NOTHING moved. Comparing lengths alone was the old
    // test, and it is blind to the promote direction by construction: a resolved
    // `error` keeps the array exactly as long as it was, so an early return on
    // equal lengths discarded every re-severitied issue and reported the raw
    // ones. The severities have to be compared too.
    const unchanged =
      resolvedIssues.length === result.issues.length &&
      resolvedIssues.every((issue, index) => issue.severity === result.issues[index]?.severity);

    if (unchanged) {
      return [result];
    }

    return resolvedIssues.length === 0 && isUnreadablePathResult(result) ? [] : [withIssues(result, resolvedIssues)];
  });
}


/**
 * One finding for one thing said twice.
 *
 * A plugin's own checks search all of its directory, so what is wrong in a plugin inside it is found for both: the
 * nearest plugin that holds a place speaks of it.
 *
 * A refused path is said once in each result, and once where no result is about it. Two skills that need one directory
 * are both short of it, each at its own severity, so no result loses its finding to another. What goes is the repeat
 * within one result, where the first wins, and the path's own row when any result already names the path at least as
 * severely: a skill that rates the refusal lower than the project speaks for itself alone. The row goes and not the
 * other, which says whose check was cut short.
 *
 * Last, once `--exclude` and the severities have taken out what they take out: a finding is dropped only for one that
 * is still in the report.
 */
function withoutRepeats(results: ValidationResult[], locationRoot: string): ValidationResult[] {
  const placeOf = placesUnder(locationRoot);
  const placeOfIssue = (result: ValidationResult, issue: ValidationIssue): string | undefined => {
    const path = pathOf(result, issue, locationRoot);
    return path === undefined ? undefined : placeOf(path);
  };
  const plugins = results.filter(({ type }) => type === PLUGIN);
  const isSaidByInner = (outer: ValidationResult, issue: ValidationIssue): boolean => {
    const place = placeOfIssue(outer, issue);
    return place !== undefined && plugins.some((inner) => inner.path !== outer.path && isWithin(outer.path, inner.path)
      && inner.issues.some((other) => other.code === issue.code && placeOfIssue(inner, other) === place));
  };
  const filed: FiledSeverities = new Map();
  const hosted = results.map((result) => {
    if (isUnreadablePathResult(result)) return result;
    const inThisResult: FiledSeverities = new Map();
    return keeping(result, (issue) => {
      if (result.type === PLUGIN && isSaidByInner(result, issue)) return false;
      if (!isRefusal(issue)) return true;
      const place = placeOfIssue(result, issue);
      if (isFiled(inThisResult, place, issue.severity)) return false;
      isFiled(filed, place, issue.severity);
      return true;
    }) ?? result;
  });
  return hosted.flatMap((result) =>
    isUnreadablePathResult(result) ? keeping(result, (issue) => !isFiled(filed, placeOfIssue(result, issue), issue.severity)) ?? [] : [result]);
}

/** The severity a refusal was filed at, by its place. */
type FiledSeverities = Map<string, IssueSeverity>;

/**
 * Whether `filed` holds `place` at `severity` or a worse one; it does from now on. A refusal with no place is never
 * filed: nothing says of what.
 */
function isFiled(filed: FiledSeverities, place: string | undefined, severity: IssueSeverity): boolean {
  if (place === undefined) return false;
  if (compareSeverity(filed.get(place) ?? 'ignore', severity) <= 0) return true;
  filed.set(place, severity);
  return false;
}
