/**
 * The skill-text facts as a record a caller keeps: the core's, their strings copied out of the text.
 * Not in the core itself, which imports nothing it does not declare (`local/skill-text-core-purity`).
 */

import { ownCopy } from '@vibe-agent-toolkit/utils';

import type { SkillTextFacts } from './schemas/skill-text-facts.js';
import { skillTextFactsOf as factsCutFrom } from './skill-text/core.js';
import type { SkillTextDeclaration } from './skill-text/declaration.js';

/**
 * The skill-text facts of `text`, holding none of it ({@link ownCopy}).
 *
 * @param text - The document's decoded text, frontmatter and all
 * @param declaration - `SKILL_TEXT_DECLARATION`
 * @returns The facts
 */
export function skillTextFactsOf(text: string, declaration: SkillTextDeclaration): SkillTextFacts {
  const { h1, matches, ...facts } = factsCutFrom(text, declaration);
  return {
    ...facts,
    h1: h1 === null ? null : ownCopy(h1),
    matches: matches.map((match) => ({ ...match, matchText: ownCopy(match.matchText) })),
  };
}
