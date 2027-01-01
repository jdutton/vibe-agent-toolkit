/** A file a skill's config names, or its `SKILL.md`, that may not ship: found, and never copied. */

import { dirname } from 'node:path';

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation, relativeEscapesRoot, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { shippingFindings, type ShippingQuestion, type ShippingRefusal, whetherEachShips } from '@vibe-agent-toolkit/utils/git';
import { findProjectRoot, isLinkAt } from '@vibe-agent-toolkit/utils/io';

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
export function filesRefused(source: string | undefined, absFiles: readonly string[], question: ShippingQuestion): RefusedFile[] {
  return whetherEachShips(absFiles, question).flatMap((answer, at) => ('why' in answer ? [{ source, absFile: toForwardSlash(absFiles[at] ?? ''), refusal: answer }] : []));
}

/** Turn refused files into findings, anchored at the path as named (see `shippingFindings` for what is one finding). */
export function refusedFilesToIssues(refused: readonly RefusedFile[], locationRoot: string): ValidationIssue[] {
  return [...Map.groupBy(refused, ({ source, refusal }) => `${refusedCode(refusal.why)} ${source ?? ''}`).values()].flatMap((alike) => {
    const [first] = alike;
    if (first === undefined) return [];
    const { source, refusal: { why } } = first;
    const named = source === undefined ? '' : `, named by files: source '${source}',`;
    return shippingFindings(alike.map(({ absFile, refusal }) => ({ path: absFile, refusal })), locationRoot).map(({ path, text }) => {
      const location = issueLocation(path, locationRoot);
      return materializeIssue(refusedCode(why), { location, ...(source !== undefined && { link: source }), detail: `${location}${named} ${text}` });
    });
  });
}

/**
 * The project a skill is judged in: the one its folder is in, never one found through a link that the folder is. The folder
 * itself where there is none.
 */
export function skillProjectOf(skillPath: string): string {
  const skillDir = dirname(skillPath);
  return findProjectRoot(isLinkAt(skillDir) ? dirname(skillDir) : skillDir) ?? skillDir;
}

/** The findings for documents a skill links to that are links to files that may not ship. */
export function linkedDocumentIssues(skillPath: string, absFiles: readonly string[], locationRoot: string): ValidationIssue[] {
  return refusedFilesToIssues(filesRefused(undefined, absFiles, { projectRoot: skillProjectOf(skillPath), namedBy: 'plugin' }), locationRoot);
}

/** A skill's `SKILL.md`, as the file it is judged by: in the run's project where it lies in that, else in {@link skillProjectOf}. */
export function skillFileOf(skillPath: string, registries: RunSkillRegistries): NamedFile {
  const runRoot = registries.registry.baseDir;
  const projectRoot = runRoot !== undefined && !relativeEscapesRoot(safePath.relative(runRoot, skillPath)) ? runRoot : skillProjectOf(skillPath);
  return { path: skillPath, projectRoot, namedBy: 'fixed' };
}

/** The finding for a `SKILL.md` that may not ship; none for one that may. */
export function skillFileIssues(skillPath: string, registries: RunSkillRegistries, locationRoot: string): ValidationIssue[] {
  const { path, ...question } = skillFileOf(skillPath, registries);
  return refusedFilesToIssues(filesRefused(undefined, [path], question), locationRoot);
}
