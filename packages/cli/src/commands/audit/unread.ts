/**
 * What one audit could not read or use beside what its validators say of themselves (`ValidationResult.unread`).
 *
 * Every other step of an audit records here: the scan, a skill's config and its discovery, the inventory of a
 * plugin or a marketplace, the `--compat` lanes. Nothing is filed until the run is over ({@link UnreadPaths.filedWith}),
 * and whether two of them say one thing is asked last of all, by the merge (`merge.ts`).
 */
import { describeIssues, type UnreadPart, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudePluginInventory } from '@vibe-agent-toolkit/claude-marketplace';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { appendAll, fsFaultOf, issueLocation } from '@vibe-agent-toolkit/utils';
import { followedStatSync, isLinkChainRefusedError, placesUnder, refusedPathIn } from '@vibe-agent-toolkit/utils/io';

import { inventoryRowIssue, refusedPathIssue, withRelativePath } from './inventory-findings.js';
import type { UnfollowedLink } from './scan-population.js';

const REFUSED = 'SCAN_PATH_UNREADABLE';
const UNFOLLOWED = 'it is a symbolic link, and this audit walked the directory it is in, which follows none; audit what it leads to by its own path';

/** Which step of an audit made a finding. Of two that say one thing, the one made first speaks. */
export const STEPS = { validator: 0, refusedRow: 1, inventory: 2, check: 3 } as const;
type Step = (typeof STEPS)[keyof typeof STEPS];

/** A finding on its way to the report. */
export interface Said {
  readonly issue: ValidationIssue;
  readonly step: Step;
  /** What it says was not read or used; `undefined` when it says something else. */
  readonly part: UnreadPart | undefined;
}

/** A result on its way to the report, with the findings it has there: its own list is of what its validator found. */
export interface AuditRow {
  readonly result: ValidationResult;
  readonly said: readonly Said[];
}

/** The record of one run. */
export class UnreadPaths {
  /** The refused paths that no result is about: each has a row of its own. */
  private readonly rows = new Map<string, ValidationResult>();
  /** What was found not read for a result, by the inventory or a check of it. */
  private readonly readings: { readonly host: ValidationResult; readonly said: Said }[] = [];
  private readonly unfollowed: UnfollowedLink[] = [];
  private readonly warned = new Set<string>();
  private readonly placeOf: (path: string) => string;

  /** @param locationRoot - The directory every path in the report is relative to */
  constructor(readonly locationRoot: string) {
    this.placeOf = placesUnder(locationRoot);
  }

  /**
   * Record a path that was refused, or a config that could not be loaded, and that no result is about: `part`, or what
   * `error` says was refused in it.
   *
   * The row is typed `unknown`, for its contents were not seen, and it is no file read: `countFilesByStatus` keeps it
   * out of `examined`. The message of the system names paths absolutely, which here it may not.
   */
  refuse(part: string, error: unknown): void {
    const path = refusedPathIn(part, error, this.placeOf);
    if (this.rows.has(path)) return;
    // `.` and not `''` where the refused path is the root itself.
    const location = issueLocation(path, this.locationRoot) || '.';
    const named = [path, fsFaultOf(error)?.path, isLinkChainRefusedError(error) ? error.refusal.link : undefined].filter((at) => at !== undefined);
    const reason = named.reduce((said, at) => withRelativePath(said, at, this.locationRoot), error instanceof Error ? error.message : String(error));
    const issues = [refusedPathIssue(location, reason)];
    this.rows.set(path, { path, type: 'unknown', ...describeIssues(issues, 'unknown'), issues, unread: issues.map((issue) => ({ path, refused: true, issue })) });
  }

  /** {@link refuse}, for a caller who says so at once too: `warn` is called the first time a path comes this way. */
  refuseAndWarn(path: string, error: unknown, warn: () => void): void {
    this.refuse(path, error);
    if (this.warned.has(path)) return;
    this.warned.add(path);
    warn();
  }

  /** Record the links a scan met and did not follow. Which of them kept something from being examined is asked at the end. */
  recordUnfollowed(links: readonly UnfollowedLink[]): void {
    appendAll(this.unfollowed, links);
  }

  /** Record the files and directories an inventory could not use, for `host`, which it is the inventory of. */
  recordInventory(host: ValidationResult, rows: ClaudePluginInventory['parseErrors']): void {
    for (const row of rows) {
      const issue = inventoryRowIssue(row, this.locationRoot);
      this.readings.push({ host, said: { issue, step: STEPS.inventory, part: { path: row.path, refused: row.unreadable === true, issue } } });
    }
  }

  /** Record a path that a check of `host` could not look at. */
  recordUnchecked(host: ValidationResult, path: string, issue: ValidationIssue): void {
    this.readings.push({ host, said: { issue, step: STEPS.check, part: { path, refused: true, issue } } });
  }

  /**
   * The run's `results` and what it recorded: a row for each refused path, first, and on its host each other thing.
   *
   * @throws When a host is not among `results`: what was found of it would be in no report
   */
  filedWith(results: readonly ValidationResult[]): AuditRow[] {
    this.refuseUnfollowed(results);
    const hosted = new Map(results.map((result): [ValidationResult, Said[]] => [result, saidBy(result, STEPS.validator)]));
    for (const { host, said } of this.readings) {
      const ofHost = hosted.get(host);
      if (ofHost === undefined) throw new Error(`The audit found what it could not read in ${host.path}, and has no result for it`);
      ofHost.push(said);
    }
    const refused = [...this.rows.values()].map((result) => ({ result, said: saidBy(result, STEPS.refusedRow) }));
    return [...refused, ...[...hosted].map(([result, said]) => ({ result, said }))];
  }

  /**
   * A row for each link that kept something from being examined: one that cannot be followed, whatever it leads to, and one
   * with the name of a skill, a manifest or a registry, unless what it leads to was read, there or under another name.
   */
  private refuseUnfollowed(results: readonly ValidationResult[]): void {
    const readings = [...results.flatMap(({ unread }) => unread), ...this.readings.flatMap(({ said }) => said.part ?? [])];
    const read = [...results.map(({ path }) => path), ...readings.filter(({ refused }) => !refused).map(({ path }) => path)];
    const wasRead = new Set(read.map((path) => this.placeOf(path)));
    for (const { path, subject } of this.unfollowed) {
      try {
        followedStatSync(path, this.locationRoot);
        if (subject !== undefined && !wasRead.has(this.placeOf(subject))) this.refuse(path, new Error(UNFOLLOWED));
      } catch (error) {
        this.refuse(path, error);
      }
    }
  }
}

/** What a finding says, whatever severity it has. */
const sayingOf = ({ code, location, line, link, field, message }: ValidationIssue): string => JSON.stringify([code, location, line, link, field, message]);

function saidBy({ issues, unread }: ValidationResult, step: Step): Said[] {
  const parts = new Map(unread.map((part) => [sayingOf(part.issue), part]));
  return issues.map((issue) => ({ issue, step, part: parts.get(sayingOf(issue)) }));
}

/**
 * Whether a result is a refused path and not a file that was read: what {@link UnreadPaths.refuse} records. By its
 * code: an unrecognised file is `unknown` too, and it was examined.
 */
export function isUnreadablePathResult(result: ValidationResult): boolean {
  return result.type === 'unknown' && result.issues.length > 0 && result.issues.every((issue) => issue.code === REFUSED);
}

/** Add findings to a result, and say again of the whole list what the result says of its findings. */
export function appendIssues(result: ValidationResult, issues: readonly ValidationIssue[]): void {
  if (issues.length === 0) return;
  appendAll(result.issues, issues);
  Object.assign(result, describeIssues(result.issues, result.type));
}
