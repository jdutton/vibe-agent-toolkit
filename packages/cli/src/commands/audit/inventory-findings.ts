import { materializeIssue } from '@vibe-agent-toolkit/agent-skills';
import type { ClaudePluginInventory } from '@vibe-agent-toolkit/claude-marketplace';
import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { issueLocation } from '@vibe-agent-toolkit/utils';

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

/**
 * The finding for one file or directory of an inventory that could not be read or used.
 * A path the system refused was not examined: the run degrades, and the plugin is not at fault.
 */
export function inventoryRowIssue({ path, message, unreadable }: ClaudePluginInventory['parseErrors'][number], locationRoot: string): ValidationIssue {
  const location = issueLocation(path, locationRoot);
  const why = withRelativePath(message, path, locationRoot);
  return unreadable === true
    ? materializeIssue('SCAN_PATH_UNREADABLE', { location, detail: `${location}: ${why}` })
    : { severity: 'error', code: 'PLUGIN_INVALID_JSON', message: why, location };
}
