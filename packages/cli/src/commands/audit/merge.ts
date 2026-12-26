/**
 * What an audit reports of all it found: the one step between the results of a run and its document, for `--user` and a
 * path alike. In order: what `--exclude` names goes, each finding gets its severity, a refusal that is already said goes,
 * and of identical findings one stays. The rows are counted after it.
 *
 * One finding stands for another in one case: a `SCAN_PATH_UNREADABLE` of the run's own, or a second one of one result, is
 * left out when a skill or plugin, or that result, has one of the same path that is at least as severe.
 */
import { describeIssues, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import { partitionNotAdmitted, resolveLocalHref } from '@vibe-agent-toolkit/resources';
import { compareSeverity, resolveFindings, type ValidationConfig, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';

import { loadConfig } from '../../utils/config-loader.js';

import { isWithin } from './distributed-tree.js';
import type { Excluded, ScanLogger } from './scan-population.js';
import { isUnreadablePathResult, REFUSED, type UnreadPaths } from './unread.js';

const SKILL = 'agent-skill';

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
  const kept = withoutExcluded(results, exclude, locationRoot);
  const said = rated([...withoutExcluded(unread.rowsBeside(kept), exclude, locationRoot), ...kept], validation, { locationRoot, projectRoot });
  return withoutIdentical(withoutAnswered(said, unread), unread);
}

/** For each key that `keyOf` gives a finding of `results`: the first of the most severe that have it. */
function foremost(results: readonly ValidationResult[], keyOf: (issue: ValidationIssue, of: ValidationResult) => string | undefined): Map<string | undefined, ValidationIssue> {
  const found = new Map<string | undefined, ValidationIssue>();
  for (const result of results) for (const issue of result.issues) {
    const key = keyOf(issue, result);
    const held = found.get(key);
    if (held === undefined || compareSeverity(issue.severity, held.severity) < 0) found.set(key, issue);
  }
  return found;
}

/** `results` by the one rule by which a finding stands for another, as it is at the top of this file. */
function withoutAnswered(results: readonly ValidationResult[], { locationRoot, isWhole }: UnreadPaths): ValidationResult[] {
  // The path that was refused, as it is spelled; none for a finding that does not say which it is.
  const refusedPath = (issue: ValidationIssue): string | undefined => (issue.code === REFUSED ? pathsOf(issue, locationRoot)[0] : undefined);
  const told = foremost(results.filter(({ type }) => type === SKILL || type === 'claude-plugin'), refusedPath);
  return results.flatMap((result) => {
    const isRow = isUnreadablePathResult(result);
    if (isRow && !isWhole(result.path)) return [result];
    const said = isRow ? told : foremost([result], refusedPath);
    return withIssues(result, result.issues.filter((issue) => {
      const path = refusedPath(issue);
      const answer = path === undefined ? undefined : said.get(path);
      return answer === undefined || answer === issue || compareSeverity(issue.severity, answer.severity) < 0;
    }));
  });
}

/** `result` with `issues` for its findings; none for a refused path's row with none left, which would say that a path never read had passed. */
function withIssues(result: ValidationResult, issues: readonly ValidationIssue[]): ValidationResult[] {
  if (issues.length === result.issues.length && issues.every((issue, index) => issue === result.issues[index])) return [result];
  return issues.length === 0 && isUnreadablePathResult(result) ? [] : [{ ...result, ...describeIssues(issues, result.type), issues: [...issues] }];
}

const OF_ONE_FILE: ReadonlySet<ValidationResult['type']> = new Set([SKILL, 'registry']);

/** Where a finding is filed, and what it says a link there leads to and could not be read. */
function pathsOf({ code, location, link }: ValidationIssue, locationRoot: string): string[] {
  // A refused path outside the root has no location: its link is relative to the root.
  if (location === undefined) return code === REFUSED && link !== undefined ? [safePath.resolve(locationRoot, link)] : [];
  const filedAt = safePath.resolve(locationRoot, location);
  const target = code === 'LINK_TARGET_UNREADABLE' && link !== undefined ? resolveLocalHref(link, filedAt) : undefined;
  return target?.kind === 'resolved' ? [filedAt, target.resolvedPath] : [filedAt];
}

/**
 * `results` minus what was left out: each row of such a path, so that it is not counted as examined, and in the other
 * rows each finding that is filed there, or that says a link there could not be used.
 *
 * What is wrong in the manifest of the very directory the operator named, or in the SKILL.md beside or in place of one, is what
 * they asked about, so it is said even so. That it was refused is not.
 */
function withoutExcluded(results: readonly ValidationResult[], { isExcluded, bases }: Excluded, locationRoot: string): ValidationResult[] {
  return results.flatMap((result) => {
    const isOfFile = OF_ONE_FILE.has(result.type);
    const isNamed = bases.includes(isOfFile ? safePath.resolve(result.path, '..') : result.path);
    if (!isNamed && isExcluded(result.path)) return [];
    const manifest = isOfFile ? result.path : safePath.join(result.path, '.claude-plugin');
    return withIssues(result, result.issues.filter((issue) => pathsOf(issue, locationRoot).every((path) =>
      !isExcluded(path) || (isNamed && issue.code !== REFUSED && isWithin(manifest, path)))));
  });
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
  results: readonly ValidationResult[],
  validation: AuditedValidation,
  roots: { readonly locationRoot: string; readonly projectRoot: string },
): ValidationResult[] {
  // The one exception to "audit applies no allow list": a file the scan
  // enumerated and could not read or parse is resolved through the project's
  // `resources.validation` — its allow list AND its severity, and no other
  // config's — as in every other verb (`not-admitted.ts`).
  const resourceValidation = validation.resources;

  return results.flatMap((result) => {
    const skillName = result.type === SKILL ? result.metadata?.name : undefined;
    const perSkillSeverity = skillName === undefined ? {} : validation.ofSkill(skillName).severity;
    // Merged, least specific first: resources → skills.defaults → skills.config.<name>
    const severity = { ...resourceValidation.severity, ...validation.skillDefaults.severity, ...perSkillSeverity };
    // A project that says nothing leaves each finding as the config of its own skill rated it.
    if (Object.keys(severity).length === 0 && resourceValidation.allow === undefined) return [result];
    // One at a time: each finding keeps its turn in the report.
    return withIssues(result, result.issues.flatMap((found) => {
      const { rest, notAdmitted } = partitionNotAdmitted([found], resourceValidation, roots);
      return [...resolveFindings(rest, { severity }), ...notAdmitted].map((issue) => (issue.severity === found.severity ? found : issue));
    }));
  });
}

/**
 * `results` with each finding said once: of those that have the same code, of the same subject, at the same place on
 * disk, in the same words, the most severe stays. A second row of one subject goes when it has none left.
 *
 * Last, once `--exclude` and the severities have taken out what they take out: a finding goes only for one that is still
 * in the report.
 */
function withoutIdentical(results: readonly ValidationResult[], { locationRoot, placeOf, isBarred }: UnreadPaths): ValidationResult[] {
  const subjectOf = ({ type, path }: ValidationResult): string => `${type} ${placeOf(path)}`;
  // What is refused is refused by any path to it, which its finding names; of a subject that was itself refused, the rest
  // of the words are which step met it. A link that is not followed is another, wherever it leads.
  const messageOf = ({ code, message, location }: ValidationIssue, result: ValidationResult): string => {
    if (isUnreadablePathResult(result)) return isBarred(result.path) ? '' : message;
    return code !== REFUSED || location === undefined ? message : message.replaceAll(location, () => '');
  };
  const wordsOf = (issue: ValidationIssue, result: ValidationResult): string =>
    JSON.stringify([subjectOf(result), issue.code, messageOf(issue, result), issue.field, issue.line, issue.link]);
  // Where each is said, as it is spelled: only words said at two spellings have the disk asked whether those are one place.
  const spelled = new Map<string, Set<string | undefined>>();
  for (const result of results) for (const issue of result.issues) {
    const words = wordsOf(issue, result);
    spelled.set(words, (spelled.get(words) ?? new Set()).add(issue.location));
  }
  const sayingOf = (issue: ValidationIssue, result: ValidationResult): string => {
    const words = wordsOf(issue, result);
    return spelled.get(words)?.size === 1 || issue.location === undefined ? words : `${words} ${placeOf(safePath.resolve(locationRoot, issue.location))}`;
  };
  const said = foremost(results, sayingOf);
  const told = new Set<string>();
  return results.flatMap((result) => {
    const kept = result.issues.filter((issue) => {
      const saying = sayingOf(issue, result);
      return said.get(saying) === issue && said.delete(saying);
    });
    const isToldAgain = told.size === told.add(subjectOf(result)).size;
    return isToldAgain && kept.length === 0 ? [] : withIssues(result, kept);
  });
}
