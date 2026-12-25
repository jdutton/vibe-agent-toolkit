/**
 * What an audit reports of all it found: the one step between the results of a run and its document, for `--user` and a
 * path alike. In order: what was not read is filed, what `--exclude` names goes, each finding gets its severity, and
 * what is said twice of one place is said once. The rows are counted after it.
 */
import { describeIssues, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import { partitionNotAdmitted } from '@vibe-agent-toolkit/resources';
import { compareSeverity, resolveFindings, type ValidationConfig, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { entrancesOf, placesUnder } from '@vibe-agent-toolkit/utils/io';

import { loadConfig } from '../../utils/config-loader.js';

import { isWithin } from './distributed-tree.js';
import type { Excluded, ScanLogger } from './scan-population.js';
import { type AuditRow, isUnreadablePathResult, type Said, STEPS, type UnreadPaths } from './unread.js';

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
  const kept = withoutExcluded(unread.filedWith(results), exclude, locationRoot);
  return withoutRepeats(rated(kept, validation, { locationRoot, projectRoot }), locationRoot).map((row) => reportedOf(row));
}

/** The result of a row, with the findings the row has now. */
function reportedOf({ result, said }: AuditRow): ValidationResult {
  const issues = said.map(({ issue }) => issue);
  if (issues.length === result.issues.length && issues.every((issue, index) => issue === result.issues[index])) return result;
  return { ...result, ...describeIssues(issues, result.type), issues, unread: said.flatMap(({ part }) => part ?? []) };
}

const PLUGIN: ValidationResult['type'] = 'claude-plugin';
const OF_ONE_FILE: ReadonlySet<ValidationResult['type']> = new Set(['agent-skill', 'registry']);

/** Whether a result is about a directory and all in it, and not about one file. One of `unknown` type is about what is at its path. */
const isOfDirectory = ({ type }: ValidationResult): boolean => !OF_ONE_FILE.has(type);

/** The absolute path a finding is about: what it says was not read, or where it is. */
function pathOf({ issue, part }: Said, locationRoot: string): string | undefined {
  if (part !== undefined) return part.path;
  return issue.location === undefined ? undefined : safePath.resolve(locationRoot, issue.location);
}

/**
 * `rows` minus what was left out: each row of such a path, so that it is not counted as examined, and in the other
 * rows each finding that is filed there, or that says a link there could not be used.
 *
 * What is wrong in the manifest of the very directory the operator named, or in the SKILL.md beside or in place of one, is what
 * they asked about, so it is said even so. That it was refused is not.
 */
function withoutExcluded(rows: readonly AuditRow[], { isExcluded, bases }: Excluded, locationRoot: string): AuditRow[] {
  return rows.flatMap(({ result, said }) => {
    const isNamed = bases.includes(isOfDirectory(result) ? result.path : safePath.resolve(result.path, '..'));
    if (!isNamed && isExcluded(result.path)) return [];
    const manifest = isOfDirectory(result) ? safePath.join(result.path, '.claude-plugin') : result.path;
    const kept = said.filter(({ issue, part }) => {
      const filedAt = issue.location === undefined ? part?.path : safePath.resolve(locationRoot, issue.location);
      return [filedAt, part?.path].every((path) => path === undefined || !isExcluded(path) || (isNamed && part?.refused !== true && isWithin(manifest, path)));
    });
    return withSaid({ result, said }, kept);
  });
}

/** `row` with what is `kept` of its findings; none for a refused path's row with none left, which would say that a path never read had passed. */
function withSaid({ result, said }: AuditRow, kept: readonly Said[]): AuditRow[] {
  return kept.length === 0 && said.length > 0 && isUnreadablePathResult(result) ? [] : [{ result, said: kept }];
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
 * {@link reportedOf}, so a promotion moves the reported STATUS — which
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
  rows: readonly AuditRow[],
  validation: AuditedValidation,
  roots: { readonly locationRoot: string; readonly projectRoot: string },
): AuditRow[] {
  // The one exception to "audit applies no allow list": a file the scan
  // enumerated and could not read or parse is resolved through the project's
  // `resources.validation` — its allow list AND its severity, and no other
  // config's — as in every other verb (`not-admitted.ts`).
  const resourceValidation = validation.resources;

  return rows.flatMap((row) => {
    const { result } = row;
    const skillName = result.type === 'agent-skill' ? result.metadata?.name : undefined;
    const perSkillSeverity = skillName === undefined ? {} : validation.ofSkill(skillName).severity;
    // Merged, least specific first: resources → skills.defaults → skills.config.<name>
    const severity = { ...resourceValidation.severity, ...validation.skillDefaults.severity, ...perSkillSeverity };
    // One at a time: each finding goes on with what it says was not read.
    return withSaid(row, row.said.flatMap((said) => {
      const { rest, notAdmitted } = partitionNotAdmitted([said.issue], resourceValidation, roots);
      return [...resolveFindings(rest, { severity }), ...notAdmitted].map((issue) => ({ ...said, issue: issue.severity === said.issue.severity ? said.issue : issue }));
    }));
  });
}

/** A finding, its row, and where what it is about is on disk. */
interface Placed extends Said {
  readonly row: AuditRow;
  readonly path: string;
  readonly place: string;
  /** Its turn in the report. */
  readonly index: number;
}

/**
 * One finding for one thing said twice: the same fault, of the same place, about the same subject. Two plugins that share
 * one broken file are two subjects, and so are two skills that need one directory.
 *
 * Last, once `--exclude` and the severities have taken out what they take out: a finding goes only for one that is still
 * in the report, and is at least as severe.
 */
function withoutRepeats(rows: readonly AuditRow[], locationRoot: string): AuditRow[] {
  const ownPlaceOf = placesUnder(locationRoot);
  const placeOf = entrancesOf(ownPlaceOf, rows.filter(({ result }) => isUnreadablePathResult(result)).map(({ result }) => result.path));
  const refused = new Set(rows.flatMap(({ said }) => said.flatMap(({ part }) => (part?.refused === true ? placeOf(part.path) : []))));
  /** All that a step was refused beneath a refused directory was refused there. A row has the path that was refused already. */
  const refusedAt = (place: string): string => {
    const above = safePath.resolve(place, '..');
    const higher = above === place ? place : refusedAt(above);
    return refused.has(higher) || !refused.has(place) ? higher : place;
  };
  const byPlace = new Map<string, Placed[]>();
  const placedOf = new Map<Said, Placed>();
  let index = 0;
  for (const row of rows) for (const said of row.said) {
    const path = pathOf(said, locationRoot);
    if (path === undefined) continue;
    const placed = { ...said, row, path, place: said.part?.refused === true && said.step !== STEPS.refusedRow ? refusedAt(placeOf(path)) : placeOf(path), index: index++ };
    placedOf.set(said, placed);
    byPlace.set(placed.place, [...byPlace.get(placed.place) ?? [], placed]);
  }

  const verdicts = new Map<Placed, boolean>();
  /** Whether `said` stays. While that is asked of it, it speaks for no other: two that each could speak for the other never both go. */
  const isKept = (said: Placed): boolean => {
    const known = verdicts.get(said);
    if (known !== undefined) return known;
    verdicts.set(said, false);
    const isRepeat = (byPlace.get(said.place) ?? []).some((by) =>
      by !== said && compareSeverity(by.issue.severity, said.issue.severity) <= 0 && speaksFor(by, said, ownPlaceOf) && isKept(by));
    verdicts.set(said, !isRepeat);
    return !isRepeat;
  };

  /** The subjects that have a row, by what they are and where. */
  const told = new Set<string>();
  return rows.flatMap((row) => {
    const kept = row.said.filter((said) => {
      const placed = placedOf.get(said);
      return placed === undefined || isKept(placed);
    });
    const subject = `${row.result.type} ${ownPlaceOf(row.result.path)}`;
    const isToldAgain = told.has(subject);
    told.add(subject);
    return isToldAgain && kept.length === 0 ? [] : withSaid(row, kept);
  });
}

/** Whether `by`, of the place `said` is of, says what `said` does. */
function speaksFor(by: Placed, said: Placed, placeOf: (path: string) => string): boolean {
  if (by.row === said.row) return isSaidInRow(by, said);
  const isSecondTelling = by.row.result.type === said.row.result.type && placeOf(by.row.result.path) === placeOf(said.row.result.path);
  if (isSecondTelling && by.index < said.index && isSameSaying(by.issue, said.issue)) return true;
  if (by.part === undefined || said.part === undefined) {
    return by.issue.code === said.issue.code && by.row.result.type === PLUGIN && said.row.result.type === PLUGIN && isNearer(by, said, placeOf);
  }
  if (said.step === STEPS.refusedRow) return by.step === STEPS.refusedRow ? isEntrance(by, said, placeOf) : by.step === STEPS.validator;
  if (by.step === STEPS.refusedRow) return said.step !== STEPS.validator;
  return isOfDirectory(said.row.result) && isNearer(by, said, placeOf);
}

/**
 * Within one result: two steps that met one unread path, or one step that was refused one path by two ways. Two links to
 * it are two findings, and so are two things wrong in one file.
 */
function isSaidInRow(by: Placed, said: Placed): boolean {
  if (by.part === undefined || said.part === undefined) return false;
  if (by.step !== said.step) return by.step < said.step;
  if (!by.part.refused || !said.part.refused) return false;
  const isFirst = compareSeverity(by.issue.severity, said.issue.severity) < 0 || by.index < said.index;
  return isFirst && (by.issue.code !== said.issue.code || (by.issue.location === said.issue.location && isSameSaying(by.issue, said.issue)));
}

const isSameSaying = (a: ValidationIssue, b: ValidationIssue): boolean => a.code === b.code && a.line === b.line && a.link === b.link && a.field === b.field;

/** Of two rows for one refused chain of links, whether `by` is where it is entered, or the first of two spellings of that. */
function isEntrance(by: Placed, said: Placed, placeOf: (path: string) => string): boolean {
  const [isByEntrance, isSaidEntrance] = [by, said].map(({ path, place }) => placeOf(path) === place);
  return isByEntrance === isSaidEntrance ? by.index < said.index : isByEntrance === true;
}

/**
 * Whether the subject of `by` is nearer than the subject of `said` to what both are about: that file itself, or a
 * directory on the way to it, as `said` has the way, from its own subject down. Of two in one directory, the first step's.
 * What is not in the subject of `said` at all is nearer to a subject that has it.
 */
function isNearer(by: Placed, said: Placed, placeOf: (path: string) => string): boolean {
  if (!isOfDirectory(by.row.result) && placeOf(by.row.result.path) === said.place) return true;
  const outer = directoryOf(said.row.result);
  const inner = placeOf(directoryOf(by.row.result));
  if (!isWithin(outer, said.path)) return isWithin(inner, placeOf(said.path));
  if (inner === placeOf(outer)) return by.step < said.step || (by.step === said.step && by.index < said.index);
  for (let above = safePath.resolve(said.path, '..'); above !== outer && isWithin(outer, above); above = safePath.resolve(above, '..')) {
    if (placeOf(above) === inner) return true;
  }
  return false;
}

/** The directory a result is about, or the one its file is in. */
const directoryOf = (result: ValidationResult): string => (isOfDirectory(result) ? result.path : safePath.resolve(result.path, '..'));
