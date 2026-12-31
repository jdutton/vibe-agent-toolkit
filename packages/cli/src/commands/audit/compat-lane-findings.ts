/**
 * What the `--compat` and `--settings` lanes of `vat audit` found, as findings.
 *
 * The lanes publish their answers as blocks on the plugin's row (`data.files[].compatibility`,
 * `.settings`). A block is not a finding: a plugin whose skill the org policy blocks was
 * `status: ok`, `findings: []`, `summary: {0, 0, 0}` beside a stderr line saying a conflict was
 * found — the human channel and the document disagreeing about one run. Each thing a lane found,
 * and each thing it could not look at, is therefore ALSO a finding on the plugin's own result, so
 * the envelope's status, the row's status and the file counts are derived from it like any other.
 *
 * Pure: it reads the rendered blocks and decides nothing about severity at run time.
 */

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';

/** A path a lane never examined, as the document renders it: root-relative, with the reason. */
interface UncheckedPath {
  readonly path: string;
  readonly reason: string;
  /** The fix that works for this path, when it is not {@link NOT_CHECKED_FIX}. */
  readonly fix?: string | undefined;
}

/** As much of the two rendered blocks as a finding is derived from. */
export interface CompatLaneAnswer {
  /** The analyzer's block: its unchecked paths, or the reason it could not run for the plugin at all. */
  readonly compatibility: { readonly analyzed: false; readonly reason: string } | { readonly unchecked: readonly UncheckedPath[] };
  /** The settings block, present iff the run asked for `--settings`. */
  readonly settings?: {
    readonly compatible: boolean;
    readonly conflicts: ReadonlyArray<{ readonly detail: string; readonly settingsFile: string; readonly settingsLevel: string }>;
    readonly unchecked?: readonly UncheckedPath[];
  };
}

const NOT_CHECKED_FIX = 'Make the path readable and well-formed, then re-run; until then the compatibility and settings answers for this plugin do not cover it.';

function notChecked(location: string, message: string, fix: string = NOT_CHECKED_FIX): ValidationIssue {
  return { code: 'COMPAT_NOT_CHECKED', severity: 'warning', message, location, fix };
}

/** Every path either lane could not examine, once for each reason that was given for it. */
function uncheckedPaths(answer: CompatLaneAnswer): UncheckedPath[] {
  const all = ['unchecked' in answer.compatibility ? answer.compatibility.unchecked : [], answer.settings?.unchecked ?? []].flat();
  return all.filter(({ path, reason }, at) => all.findIndex((other) => other.path === path && other.reason === reason) === at);
}

/**
 * The findings one plugin's lane answers amount to:
 *
 * - `SETTINGS_POLICY_CONFLICT` for each settings conflict — a tool, a hook, an MCP server or a
 *   model the plugin declares and the effective settings block — on the plugin;
 * - `COMPAT_NOT_CHECKED` when the analyzer could not run for the plugin at all, on the plugin;
 * - `COMPAT_NOT_CHECKED` for each other path a lane could not examine, at that path, whatever
 *   another check says of it.
 *
 * Each is a `warning`: the lanes are advisory, as `COMPAT_TARGET_INCOMPATIBLE` and the sibling
 * verb's `SETTINGS_RULE_SHADOWED` are, so they move the status and the counts and never the exit code.
 *
 * @param pluginLocation - The plugin's own row path, root-relative (`.` for the scan root)
 * @param answer - The two blocks as the document renders them
 */
export function compatLaneIssues(pluginLocation: string, answer: CompatLaneAnswer): ValidationIssue[] {
  const conflicts = (answer.settings?.conflicts ?? []).map((conflict): ValidationIssue => ({
    code: 'SETTINGS_POLICY_CONFLICT',
    severity: 'warning',
    message: `${conflict.detail} — ${conflict.settingsFile} (${conflict.settingsLevel} settings).`,
    location: pluginLocation,
    fix: 'Remove what the policy blocks from the plugin, or change the settings rule the message names.',
  }));
  const failed = 'analyzed' in answer.compatibility ? answer.compatibility.reason : undefined;
  // One reason that neither lane could run for the plugin is said once.
  const unchecked = uncheckedPaths(answer).filter(({ path, reason }) => path !== pluginLocation || reason !== failed).map(({ path, reason, fix }) =>
    notChecked(path, `The compatibility and settings checks could not examine this path, so their answers for the plugin do not cover it: ${reason}`, fix));
  if (failed === undefined) return [...conflicts, ...unchecked];
  return [...conflicts, notChecked(pluginLocation, `The compatibility analysis could not run for this plugin, so the run has no compatibility answer for it: ${failed}`), ...unchecked];
}
