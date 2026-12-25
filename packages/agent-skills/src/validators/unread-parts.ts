import { type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';

import { describeIssues } from './describe-issues.js';
import type { UnreadPart, ValidationResult } from './types.js';

const REFUSED_CODE = 'SCAN_PATH_UNREADABLE';

/** What a producer has found so far, and which of it says that a path was not read or used. */
export interface Findings {
  readonly issues: ValidationIssue[];
  readonly unread: UnreadPart[];
}

/** Add `issue`, which says that `path` was not read or used. */
export function addUnread({ issues, unread }: Findings, part: UnreadPart): void {
  issues.push(part.issue);
  unread.push(part);
}

/**
 * A result's `unread`: what its producer `stated`, and each `SCAN_PATH_UNREADABLE` of `issues`, which by its definition
 * names the path that was refused: as its location, or as its link when that is outside `locationRoot`.
 */
export function unreadParts(issues: readonly ValidationIssue[], stated: readonly UnreadPart[], locationRoot: string): UnreadPart[] {
  const refused = issues.filter(({ code }) => code === REFUSED_CODE).flatMap((issue): UnreadPart[] => {
    const path = issue.location ?? issue.link;
    return path === undefined ? [] : [{ path: safePath.resolve(locationRoot, path), refused: true, issue }];
  });
  return [...refused, ...stated.filter(({ issue }) => issue.code !== REFUSED_CODE)];
}

/** What the validator of one manifest or registry file found, and which of it says that the file could not be used. */
interface ManifestFindings {
  readonly issues: ValidationIssue[];
  readonly unusable: readonly ValidationIssue[];
  /** Absolute. */
  readonly manifest: string;
  readonly locationRoot: string;
}

/** The result of validating a manifest; `halted` says why the validator stopped early, as `describeIssues` has it. */
export function manifestResult(
  path: string,
  type: ValidationResult['type'],
  { issues, unusable, manifest, locationRoot }: ManifestFindings,
  halted?: string,
): ValidationResult {
  const stated = unusable.map((issue) => ({ path: manifest, refused: false, issue }));
  return { path, type, ...describeIssues(issues, type, halted), issues, unread: unreadParts(issues, stated, locationRoot) };
}
