import { materializeIssue, SKILL_REACHED_REFUSAL_CONSEQUENCE } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudePluginInventory } from '@vibe-agent-toolkit/claude-marketplace';
import { parseRefusedMessage } from '@vibe-agent-toolkit/resources';
import { anchoredAt, createRegistryIssue, projectLocationOf, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation } from '@vibe-agent-toolkit/utils';

import { isWithin } from './distributed-tree.js';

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
  return { severity: 'error', code: 'PLUGIN_INVALID_JSON', ...anchoredAt(why, location) };
}

/**
 * The findings for all that one inventory could not read or use. Of a directory that it could not list it says so, and
 * not again for each part of that directory that it then asked for.
 */
export function inventoryIssues(rows: ClaudePluginInventory['parseErrors'], locationRoot: string): ValidationIssue[] {
  const refused = rows.filter(({ unreadable }) => unreadable === true).map(({ path }) => path);
  const isBeneathRefused = (path: string): boolean => refused.some((directory) => directory !== path && isWithin(directory, path));
  return rows.filter(({ path, unreadable }) => unreadable !== true || !isBeneathRefused(path)).map((row) => inventoryRowIssue(row, locationRoot));
}
