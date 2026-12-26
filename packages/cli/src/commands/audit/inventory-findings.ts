import { basename } from 'node:path';

import { materializeIssue, SKILL_REACHED_REFUSAL_CONSEQUENCE } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudePluginInventory } from '@vibe-agent-toolkit/claude-marketplace';
import { parseRefusedMessage } from '@vibe-agent-toolkit/resources';
import { anchoredAt, createRegistryIssue, projectLocationOf, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { everywhere, fsFaultOf, issueLocation, safePath } from '@vibe-agent-toolkit/utils';
import { pathPresent } from '@vibe-agent-toolkit/utils/io';

/**
 * `message`, with `absolutePath` spelled root-relative wherever it appears.
 * An OS refusal names the path it refused, absolutely; every other path in
 * the document is relative to `root`, and this one leaks the build host.
 * On Windows Node writes it with backslashes, some with the `\\?\` prefix, where VAT's own paths have forward slashes.
 */
export function withRelativePath(message: string, absolutePath: string, locationRoot: string): string {
  const shown = issueLocation(absolutePath, locationRoot) || '.';
  const native = absolutePath.replaceAll('/', '\\');
  // The longest first: the prefixed spelling holds the native one.
  return [`\\\\?\\${native}`, native, absolutePath].reduce((text, spelling) => text.replaceAll(spelling, () => shown), message);
}

/** The finding for a path the system or VAT refused. One outside the root has no `location`: its `link` says which it is. */
export function refusedPathIssue(location: string, why: string): ValidationIssue {
  return materializeIssue('SCAN_PATH_UNREADABLE', { location, detail: `${location}: ${why}`, ...(projectLocationOf(location) === undefined && { link: location }) });
}

/**
 * The finding for one file or directory of an inventory that could not be read or used.
 * A path the system refused was not examined: the run degrades, and the plugin is not at fault.
 */
export function inventoryRowIssue({ path, message, unreadable, parseRefused }: ClaudePluginInventory['parseErrors'][number], locationRoot: string): ValidationIssue {
  const location = issueLocation(path, locationRoot);
  if (parseRefused !== undefined) {
    // Read but never parsed: its own code, and the one refusal sentence, located against this report's root.
    const sentence = parseRefusedMessage({ filePath: path, code: parseRefused, reason: message }, location, SKILL_REACHED_REFUSAL_CONSEQUENCE);
    return createRegistryIssue(parseRefused, sentence, { location });
  }
  const why = withRelativePath(message, path, locationRoot);
  if (unreadable === true) return refusedPathIssue(location, why);
  // As the skill's own validation says it; the message is the inventory's own.
  if (basename(path) === 'SKILL.md') return { severity: 'error', code: 'SKILL_MISSING_FRONTMATTER', ...anchoredAt(why, location), line: 1, fix: 'Add YAML frontmatter with name and description fields' };
  return { severity: 'error', code: 'PLUGIN_INVALID_JSON', ...anchoredAt(why, location) };
}

/** What keeps `path` from being looked at: the nearest directory above it that the system will not search, or itself. */
export function refusedAt(path: string): string {
  try {
    pathPresent(path, 'entry', everywhere('source'), 'probe');
    return path;
  } catch (error) {
    if (fsFaultOf(error) === undefined) throw error;
    const above = safePath.resolve(path, '..');
    return above === path ? path : refusedAt(above);
  }
}

/**
 * The findings for all that one inventory could not read or use, but for the files that another reader in this audit
 * speaks of (`isAnswered`). What the system refuses is said of the directory that keeps it from being read, or of itself:
 * the parts of one refused directory are one refused path, whoever else met it.
 */
export function inventoryIssues(rows: ClaudePluginInventory['parseErrors'], locationRoot: string, isAnswered: (path: string) => boolean): ValidationIssue[] {
  const refused = new Set<string>();
  return rows.filter(({ path }) => !isAnswered(path)).flatMap((row) => {
    if (row.unreadable !== true) return [inventoryRowIssue(row, locationRoot)];
    const path = refusedAt(row.path);
    if (isAnswered(path) || refused.has(path)) return [];
    refused.add(path);
    return [inventoryRowIssue({ ...row, path }, locationRoot)];
  });
}
