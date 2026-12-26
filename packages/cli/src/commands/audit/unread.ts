/**
 * What one audit could not read and no result of it is about: the scan, a skill's config and its discovery record here,
 * and each path has a row of its own in the report (`merge.ts`). What a result's own steps could not read is a finding of
 * that result.
 */
import { basename } from 'node:path';

import { describeIssues, type ValidationResult } from '@vibe-agent-toolkit/agent-skills';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { appendAll, fsFaultOf, issueLocation, relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { canonicalPath, followedStatSync, isLinkChainRefusedError } from '@vibe-agent-toolkit/utils/io';

import { refusedAt, refusedPathIssue, withRelativePath } from './inventory-findings.js';
import type { UnfollowedLink } from './scan-population.js';

/** The code that says of the very path it names that it was refused. */
export const REFUSED = 'SCAN_PATH_UNREADABLE';
const UNFOLLOWED = 'it is a symbolic link, and this audit walked the directory it is in, which follows none; audit what it leads to by its own path';
const DANGLING = 'it is a symbolic link that leads to no file';

/** What a run could not read: the `path` it asked for, whether that was refused and not only a part of it, and the finding. */
interface Refusal {
  readonly path: string;
  readonly isWhole: boolean;
  readonly issue: ValidationIssue;
}

/** The record of one run. */
export class UnreadPaths {
  /** By the path and the part of it that was refused. */
  private readonly refusals = new Map<string, Refusal>();
  private readonly unfollowed: UnfollowedLink[] = [];
  /** The links among them that could be followed, or lead to nothing. */
  private readonly links = new Set<string>();
  private readonly warned = new Set<string>();
  private readonly places = new Map<string, string>();

  /** @param locationRoot - The directory every path in the report is relative to */
  constructor(readonly locationRoot: string) {}

  /** Where a path is on disk, whatever links it is spelled through; with its own name there, where the system will not say what it leads to. */
  readonly placeOf = (path: string): string => {
    const place = this.places.get(path) ?? placeUnder(this.locationRoot, path);
    this.places.set(path, place);
    return place;
  };

  /**
   * Record a path that was refused, or a config that could not be loaded, and that no result is about. A path has one
   * row, with a finding for each part of it that was refused: the first, when several steps met one part.
   *
   * The row is typed `unknown`, for its contents were not seen, and it is no file read: `countFilesByStatus` keeps it
   * out of `examined`. The message of the system names paths absolutely, which here it may not.
   */
  refuse(path: string, error: unknown): void {
    const refused = fsFaultOf(error)?.path ?? path;
    // Through a link the system names the real place: `--exclude` is asked by the spelling the audit goes by.
    const beneath = safePath.relative(this.placeOf(path), safePath.resolve(refused));
    const part = relativeEscapesRoot(beneath) ? safePath.resolve(refused) : safePath.resolve(path, beneath);
    const barrier = refusedAt(part);
    const key = JSON.stringify([path, barrier]);
    if (this.refusals.has(key)) return;
    const named = [path, refused, ...(isLinkChainRefusedError(error) ? [error.refusal.link] : [])];
    const reason = named.reduce((said, at) => withRelativePath(said, at, this.locationRoot), error instanceof Error ? error.message : String(error));
    // `.` and not `''` where the refused path is the root itself.
    this.refusals.set(key, { path, isWhole: [part, barrier].includes(path), issue: refusedPathIssue(issueLocation(path, this.locationRoot) || '.', reason) });
  }

  /** Whether the run has a row for `path`. */
  readonly has = (path: string): boolean => [...this.refusals.values()].some((refusal) => refusal.path === path);

  /** Whether `path` was itself refused, and not a part of it. */
  readonly isWhole = (path: string): boolean => [...this.refusals.values()].every((refusal) => refusal.path !== path || refusal.isWhole);

  /** {@link isWhole}, and `path` is no link that was only not followed: by any other path to it, it is refused too. */
  readonly isBarred = (path: string): boolean => this.isWhole(path) && !this.links.has(path);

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

  /**
   * The row of each refused path, beside the `results` of the run: of a link that was not followed, too, when it cannot be,
   * whatever it leads to, or when it has the name of a skill, a manifest or a registry and what it leads to has no result.
   * `results` are those the report keeps: one that was left out speaks for no link.
   * What was given up is the path, whichever part of it was refused: a caller that leaves out the part still has the row.
   */
  rowsBeside(results: readonly ValidationResult[]): ValidationResult[] {
    // Asked of the disk only once there is a link to compare with.
    let examined: ReadonlySet<string> | undefined;
    const isExamined = (path: string): boolean => {
      examined ??= new Set(results.map((result) => this.placeOf(result.path)));
      return examined.has(this.placeOf(path));
    };
    for (const { path, subject } of this.unfollowed) {
      try {
        const isDangling = followedStatSync(path, this.locationRoot) === undefined;
        if (subject === undefined || isExamined(subject)) continue;
        this.links.add(path);
        this.refuse(path, new Error(isDangling ? DANGLING : UNFOLLOWED));
      } catch (error) {
        this.refuse(path, error);
      }
    }
    return [...Map.groupBy(this.refusals.values(), ({ path }) => path)].map(([path, refusals]) => {
      const issues = refusals.map(({ issue }) => issue);
      return { path, type: 'unknown', ...describeIssues(issues, 'unknown'), issues };
    });
  }
}

function placeUnder(root: string, path: string): string {
  try {
    return canonicalPath(path, root);
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    // Its own link cannot be followed; the directory it is in may still be reached through one.
    const above = safePath.resolve(path, '..');
    return above === path ? path : safePath.join(placeUnder(root, above), basename(path));
  }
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
