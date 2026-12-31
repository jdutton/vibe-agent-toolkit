/** A file a skill's config names, or its `SKILL.md`, that may not ship: found, and never copied. */

import { dirname } from 'node:path';

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation, relativeEscapesRoot, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { shippingRefusalText, type ShippingQuestion, type ShippingRefusal, whetherEachShips } from '@vibe-agent-toolkit/utils/git';
import { findProjectRoot } from '@vibe-agent-toolkit/utils/io';

import type { NamedFile } from './bundle-copy.js';
import { materializeIssue } from './validators/rule-engine/index.js';
import type { RunSkillRegistries } from './validators/run-skill-registries.js';
import { refusedCode } from './validators/walker-to-issues.js';

export interface RefusedFile {
  /** What names it: a `files:` entry's `source:`, or undefined for the skill's own `SKILL.md`. */
  readonly source: string | undefined;
  /** ABSOLUTE path as named, forward-slashed. */
  readonly absFile: string;
  readonly refusal: ShippingRefusal;
}

/**
 * Which of the files the skill's config names may not ship, in their order.
 *
 * @param absFiles - Absolute, as named
 */
export function refusedAmong(source: string | undefined, absFiles: readonly string[], question: ShippingQuestion): RefusedFile[] {
  return whetherEachShips(absFiles, question).flatMap((answer, at) => ('why' in answer ? [{ source, absFile: toForwardSlash(absFiles[at] ?? ''), refusal: answer }] : []));
}

/** Turn refused files into findings, anchored at the path as named. A pattern that takes in git's own folder gets one, not one a file. */
export function refusedFilesToIssues(refused: readonly RefusedFile[], locationRoot: string): ValidationIssue[] {
  const isGits = ({ refusal }: RefusedFile): boolean => refusal.why === 'git' && !refusal.byLink;
  const told = refused.filter((one, at) => !isGits(one) || refused.findIndex((other) => isGits(other) && other.source === one.source) === at);
  return told.map(({ source, absFile, refusal }) => {
    const location = issueLocation(absFile, locationRoot);
    const named = source === undefined ? '' : `, named by files: source '${source}',`;
    return materializeIssue(refusedCode(refusal.why), { location, ...(source !== undefined && { link: source }), detail: `${location}${named} ${shippingRefusalText(refusal, locationRoot)}` });
  });
}

/**
 * A skill's `SKILL.md`, as the file it is judged by: in the run's project where it lies in that, never in one found
 * through the link that is judged.
 */
export function skillFileOf(skillPath: string, registries: RunSkillRegistries): NamedFile {
  const skillDir = dirname(skillPath);
  const runRoot = registries.registry.baseDir;
  const projectRoot = runRoot !== undefined && !relativeEscapesRoot(safePath.relative(runRoot, skillPath)) ? runRoot : findProjectRoot(skillDir) ?? skillDir;
  return { path: skillPath, projectRoot, namedBy: 'fixed' };
}

/** The finding for a `SKILL.md` that may not ship; none for one that may. */
export function skillFileIssues({ path, ...question }: NamedFile, locationRoot: string): ValidationIssue[] {
  return refusedFilesToIssues(refusedAmong(undefined, [path], question), locationRoot);
}
