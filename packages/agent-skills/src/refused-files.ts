/** A file a skill's config names, or its `SKILL.md`, that may not ship: found, and never copied. */

import { dirname } from 'node:path';

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation, relativeEscapesRoot, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { shippingRefusalText, type ShippingRefusal, whetherShips } from '@vibe-agent-toolkit/utils/git';
import { findProjectRoot } from '@vibe-agent-toolkit/utils/io';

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
 * The file to read for one the config names, or why it may not ship.
 *
 * @param spelled - What the config spells of the path: all of it, or a pattern's fixed folder
 */
export function judgeNamed(source: string | undefined, absFile: string, projectRoot: string, spelled: string = absFile): { readonly from: string } | RefusedFile {
  const answer = whetherShips(absFile, { projectRoot, namedBy: { spelled } });
  return 'from' in answer ? answer : { source, absFile: toForwardSlash(absFile), refusal: answer };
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
 * The file to read for a skill's `SKILL.md`, or why it may not ship.
 *
 * It is judged in the run's project where it lies in that, never in one found through the link that is judged.
 */
export function judgeSkillFile(skillPath: string, registries: RunSkillRegistries): { readonly from: string } | RefusedFile {
  const skillDir = dirname(skillPath);
  const runRoot = registries.registry.baseDir;
  const projectRoot = runRoot !== undefined && !relativeEscapesRoot(safePath.relative(runRoot, skillPath)) ? runRoot : findProjectRoot(skillDir) ?? skillDir;
  return judgeNamed(undefined, skillPath, projectRoot);
}
