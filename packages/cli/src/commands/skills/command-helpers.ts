/**
 * Helper functions for skill commands.
 *
 * Error handling deliberately does NOT live here: every command family ends
 * through the one writer (`utils/document-writer.ts`). This module used to carry
 * a second failure helper that wrote nothing to stdout before exiting 2.
 */


import { safePath } from '@vibe-agent-toolkit/utils';
import { currentDirectory } from '@vibe-agent-toolkit/utils/io';

import { CommandRefusalError } from '../../utils/command-refusal.js';
import { createLogger, type Logger } from '../../utils/logger.js';

/**
 * Discovered skill with its source path and frontmatter name
 */
export interface DiscoveredSkill {
  /** Skill name from SKILL.md frontmatter */
  name: string;
  /** Absolute path to SKILL.md */
  sourcePath: string;
}

/**
 * Filter discovered skills by name if specified
 *
 * @param skills - All discovered skills
 * @param skillName - Optional skill name to filter by
 * @returns Filtered skills array
 * @throws {CommandRefusalError} `USAGE_INVALID` when `skillName` names no discovered skill —
 *   the invocation's mistake, never a defect in VAT
 */
export function filterSkillsByName<T extends DiscoveredSkill>(
  skills: T[],
  skillName?: string
): T[] {
  if (!skillName) {
    return skills;
  }

  const filtered = skills.filter(s => s.name === skillName);

  if (filtered.length === 0) {
    const available = skills.map(s => s.name).join(', ');
    throw new CommandRefusalError(
      'USAGE_INVALID',
      `Skill "${skillName}" not found. Available skills: ${available}`,
    );
  }

  return filtered;
}

/**
 * Command context setup
 */
export interface CommandContext {
  logger: Logger;
  cwd: string;
  startTime: number;
}

/**
 * Setup command context (logger, cwd, timing)
 *
 * @param pathArg - Optional path argument
 * @param debug - Enable debug logging
 * @returns Command context
 */
export function setupCommandContext(
  pathArg: string | undefined,
  debug?: boolean
): CommandContext {
  const logger = createLogger(debug ? { debug: true } : {});
  const startTime = Date.now();
  const cwd = pathArg ? safePath.resolve(pathArg) : currentDirectory();

  return { logger, cwd, startTime };
}
