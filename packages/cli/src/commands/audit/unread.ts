/**
 * What one audit could not read or use, wherever it met it, and the findings that say so.
 *
 * Every step of an audit records here: the scan, a skill's config and its discovery, the inventory of a
 * plugin or a marketplace, the `--compat` lanes. Nothing is filed until the run is over, so whether a path
 * is already spoken of is asked once, of all that was found, and not by each step of what came before it.
 */
import { describeIssues, materializeIssue, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudePluginInventory } from '@vibe-agent-toolkit/claude-marketplace';
import { resolveLocalHref } from '@vibe-agent-toolkit/resources';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { appendAll, fsFaultOf, issueLocation, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { canonicalPath, followedStatSync, isLinkChainRefusedError, lstatSync, readlinkSync } from '@vibe-agent-toolkit/utils/io';

import { isWithin } from './distributed-tree.js';
import { inventoryRowIssue, withRelativePath } from './inventory-findings.js';
import type { UnfollowedLink } from './scan-population.js';

const REFUSED = 'SCAN_PATH_UNREADABLE';
const UNFOLLOWED = 'it is a symbolic link, and outside a git repository none is followed; audit what it leads to by its own path';

/** The codes that say a file was not read, or that nothing could be made of it: beside one, another is a repeat. */
const NOT_USED_CODES: ReadonlySet<string> = new Set([
  REFUSED, 'COMPAT_NOT_CHECKED', 'SKILL_MISSING_FRONTMATTER',
  'PLUGIN_MISSING_MANIFEST', 'PLUGIN_INVALID_JSON', 'PLUGIN_INVALID_SCHEMA',
  'MARKETPLACE_MISSING_MANIFEST', 'MARKETPLACE_INVALID_JSON', 'MARKETPLACE_INVALID_SCHEMA', 'MARKETPLACE_PLUGIN_SOURCE_MISSING',
  'RESOURCE_PARSE_LIMIT_EXCEEDED', 'RESOURCE_UNREADABLE', 'LINK_TARGET_UNREADABLE', 'LINK_INTEGRITY_BROKEN',
]);

/** A path that could not be read or used. */
interface UnreadPath {
  /** Absolute. */
  readonly path: string;
  /** What says so. */
  readonly issue: ValidationIssue;
  /** The result it goes on. */
  readonly host: ValidationResult;
}

/** The record of one run. */
export class UnreadPaths {
  /** The refused paths that no result is about: each has a row of its own. */
  private readonly rows = new Map<string, ValidationResult>();
  private readonly hosted: UnreadPath[] = [];
  private readonly warned = new Set<string>();

  /** @param locationRoot - The directory every path in the report is relative to */
  constructor(readonly locationRoot: string) {}

  /**
   * Record a path that was refused, or a config that could not be loaded, and that no result is about: `part`, or what
   * `error` says was refused in it.
   *
   * The row is typed `unknown`, for its contents were not seen, and it is no file read: `countFilesByStatus` keeps it
   * out of `examined`. The message of the system names the path absolutely, which here it may not.
   */
  refuse(part: string, error: unknown): void {
    const path = refusedPathIn(part, error, this.locationRoot);
    if (this.rows.has(path)) return;
    // `.` and not `''` where the refused path is the root itself.
    const location = issueLocation(path, this.locationRoot) || '.';
    const reason = withRelativePath(error instanceof Error ? error.message : String(error), path, this.locationRoot);
    const issues = [materializeIssue(REFUSED, { location, detail: `${location}: ${reason}` })];
    this.rows.set(path, { path, type: 'unknown', ...describeIssues(issues, 'unknown'), issues });
  }

  /** {@link refuse}, for a caller who says so at once too: `warn` is called the first time a path comes this way. */
  refuseAndWarn(path: string, error: unknown, warn: () => void): void {
    this.refuse(path, error);
    if (this.warned.has(path)) return;
    this.warned.add(path);
    warn();
  }

  /**
   * Record each link that kept something from being examined: one that cannot be followed, whatever it leads to, and one
   * with the name of a skill, a manifest or a registry, unless `results` have what it leads to under another name.
   */
  recordUnfollowed(links: readonly UnfollowedLink[], results: readonly ValidationResult[]): void {
    const placeOf = placesUnder(this.locationRoot);
    const examined = new Set(results.map(({ path }) => placeOf(path)));
    for (const { path, subject } of links) {
      try {
        followedStatSync(path, this.locationRoot);
        if (subject !== undefined && !examined.has(placeOf(subject))) this.refuse(path, new Error(UNFOLLOWED));
      } catch (error) {
        this.refuse(path, error);
      }
    }
  }

  /** Record the files and directories an inventory could not use, for `host`, which it is the inventory of. */
  recordInventory(host: ValidationResult, rows: ClaudePluginInventory['parseErrors']): void {
    appendAll(this.hosted, rows.map((row) => ({ path: row.path, issue: inventoryRowIssue(row, this.locationRoot), host })));
  }

  /** Record a path that a check of `host` could not look at. */
  recordUnchecked(host: ValidationResult, path: string, issue: ValidationIssue): void {
    this.hosted.push({ path, issue, host });
  }

  /**
   * `results`, and what the run could not read: a row for each refused path that no result tells of by another code, first, and on
   * its host each other one that nothing in the report says already. A path that `isExcluded` is left out.
   */
  filedWith(results: readonly ValidationResult[], isExcluded: (path: string) => boolean): ValidationResult[] {
    const refusedRows = [...this.rows.values()].filter(({ path }) => !isExcluded(path));
    const ownPlaceOf = placesUnder(this.locationRoot);
    const placeOf = placesOfFaults(ownPlaceOf, refusedRows.map(({ path }) => path));
    const hosted = this.hosted.filter(({ path }) => !isExcluded(path));
    /** Who speaks of each place: a finding of the report, or a record filed before. */
    const said = new Map<string, UnreadPath | 'the report'>();
    const refused = new Set([...refusedRows, ...hosted.filter(({ issue }) => issue.code === REFUSED)].map(({ path }) => placeOf(path)));
    /** The places no row is needed for. One that a result says was refused is not here: which is kept is asked of their severities. */
    const toldOtherwise = new Set<string>();
    const speaks = (result: ValidationResult): void => {
      for (const issue of result.issues) {
        const paths = notUsedPathsOf(result, issue, this.locationRoot);
        // What will be left out tells of nothing.
        if (paths.slice(0, 1).some(isExcluded)) continue;
        for (const path of paths) {
          said.set(placeOf(path), 'the report');
          (issue.code === REFUSED ? refused : toldOtherwise).add(placeOf(path));
        }
      }
    };
    for (const result of results) speaks(result);
    const rows = refusedRows.filter((row) => {
      const place = placeOf(row.path);
      if (place !== ownPlaceOf(row.path) || toldOtherwise.has(place)) return false;
      toldOtherwise.add(place);
      speaks(row);
      return true;
    });
    for (const record of hosted) {
      const place = placeOf(record.path);
      if (isRepeat(record, said.get(place)) || [...refused].some((above) => above !== place && isWithin(above, place))) continue;
      said.set(place, record);
      appendIssues(record.host, [record.issue]);
    }
    return [...rows, ...results];
  }
}

/**
 * The path that `error` was thrown for: the one the system names when that is in `part`, else `part`. A directory that
 * may not be entered refuses all that is asked about in it, there or not, so it is the directory that is named.
 */
function refusedPathIn(part: string, error: unknown, locationRoot: string): string {
  const named = fsFaultOf(error)?.path;
  const place = named === undefined ? undefined : relativeBeneath(part, named) ?? relativeBeneath(placesUnder(locationRoot)(part), named);
  let path = place === undefined ? part : safePath.join(part, place);
  while (path !== part && !isAnswered(path)) path = safePath.resolve(path, '..');
  return path;
}

/**
 * `placeOf`, where each of the `refused` paths that another of them links to is that other one: a chain of
 * links is refused at each of its links for one fault, and where it is entered is where it matters.
 */
function placesOfFaults(placeOf: (path: string) => string, refused: readonly string[]): (path: string) => string {
  const entrances = new Map(refused.map((path) => [linkedFrom(path), path]));
  return (path) => {
    const passed = new Set<string>();
    let place = placeOf(path);
    for (let from = entrances.get(place); from !== undefined && !passed.has(from); from = entrances.get(place)) {
      passed.add(from);
      place = placeOf(from);
    }
    return place;
  };
}

/** The path the link `path` names, itself not followed; `undefined` when `path` is no link, or may not be looked at. */
function linkedFrom(path: string): string | undefined {
  try {
    return safePath.resolve(path, '..', readlinkSync(path));
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    return undefined;
  }
}

/** `path` relative to `root`, when it is in it. */
const relativeBeneath = (root: string, path: string): string | undefined => (isWithin(root, path) ? safePath.relative(root, path) : undefined);

/** Whether the system says of `path` itself that it is there, or that it is not. */
function isAnswered(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    return isPathAbsentError(error);
  }
}

/** Whether `by`, who speaks of its path, says what `record` does. One inventory may have two things to say of one file. */
function isRepeat({ issue, host }: UnreadPath, by: UnreadPath | 'the report' | undefined): boolean {
  if (by === undefined || by === 'the report') return by !== undefined;
  return by.host !== host || by.issue.code !== issue.code;
}

/** The absolute paths `issue` says were not read or used; none when it says something else. */
function notUsedPathsOf(result: ValidationResult, issue: ValidationIssue, locationRoot: string): string[] {
  return NOT_USED_CODES.has(issue.code) ? placesOf(result, issue, locationRoot) : [];
}

/** The codes filed where a link is, that say what it leads to is there and cannot be used. */
const TARGET_NOT_USED_CODES: ReadonlySet<string> = new Set(['LINK_TARGET_UNREADABLE', 'LINK_TO_UNBUNDLED_DIRECTORY']);

/** The absolute path `issue` is about, and then the target of its link when that is what it says could not be used. */
export function placesOf(result: ValidationResult, issue: ValidationIssue, locationRoot: string): string[] {
  const path = pathOf(result, issue, locationRoot);
  if (path === undefined) return [];
  if (issue.link === undefined || !TARGET_NOT_USED_CODES.has(issue.code)) return [path];
  const target = resolveLocalHref(issue.link, path);
  return target.kind === 'resolved' ? [path, target.resolvedPath] : [path];
}

/**
 * The absolute path `issue` is about. A refused path outside the scan root has no `location`: it is the issue's `link`,
 * or its result is that path.
 */
export function pathOf(result: ValidationResult, { code, location, link }: ValidationIssue, locationRoot: string): string | undefined {
  if (location !== undefined) return safePath.resolve(locationRoot, location);
  if (code !== REFUSED) return undefined;
  return link === undefined ? pathOfRow(result) : safePath.resolve(locationRoot, link);
}

function pathOfRow(result: ValidationResult): string | undefined {
  return isUnreadablePathResult(result) ? result.path : undefined;
}

/**
 * Whether a result is a refused path and not a file that was read: what {@link UnreadPaths.refuse} records. By its
 * code: an unrecognised file is `unknown` too, and it was examined.
 */
export function isUnreadablePathResult(result: ValidationResult): boolean {
  return result.type === 'unknown' && result.issues.length > 0 && result.issues.every((issue) => issue.code === REFUSED);
}

/**
 * Where a path is on disk, whatever links it is spelled through, so that one file under two spellings is one place.
 * What the system will not look at is placed by the directory it is in; beneath a path it will not look at, all is that path.
 */
export function placesUnder(root: string): (path: string) => string {
  const known = new Map<string, { readonly place: string; readonly isRefused: boolean }>();
  const find = (path: string): { place: string; isRefused: boolean } => {
    try {
      return { place: canonicalPath(path, root), isRefused: false };
    } catch (error) {
      const above = safePath.resolve(path, '..');
      if (above === path || (fsFaultOf(error) === undefined && !isLinkChainRefusedError(error))) throw error;
      const { place, isRefused } = lookUp(above);
      return { place: isRefused ? place : safePath.join(place, safePath.relative(above, path)), isRefused: true };
    }
  };
  const lookUp = (path: string): { place: string; isRefused: boolean } => {
    const found = known.get(path) ?? find(path);
    known.set(path, found);
    return found;
  };
  return (path) => lookUp(path).place;
}

/** Whether a directory is met for the first time, by where it is: a link back to one that was met is that one. */
export function firstVisits(root: string): (directory: string) => boolean {
  const placeOf = placesUnder(root);
  const met = new Set<string>();
  return (directory) => met.size < met.add(placeOf(directory)).size;
}

/** Add findings to a result, and say again of the whole list what the result says of its findings. */
export function appendIssues(result: ValidationResult, issues: readonly ValidationIssue[]): void {
  if (issues.length === 0) return;
  appendAll(result.issues, issues);
  Object.assign(result, describeIssues(result.issues, result.type));
}
