// packages/cli/src/commands/claude/plugin/uninstall.ts
/**
 * `vat claude plugin uninstall` — reverse what `vat claude plugin install` wrote,
 * published as the `Report<T>` envelope (`uninstall-schema.ts`).
 *
 * One uninstall request per run (a key, or `--all`). Nothing to remove is an
 * answer. A plugin nothing shows VAT installed is left as it is (a
 * `PLUGIN_NOT_INSTALLED_BY_VAT` finding; `--force` removes it). A plugin directory
 * the registry never recorded is removed, and one that is another registered
 * plugin's directory on disk is kept; either is reported as a
 * `PLUGIN_UNINSTALL_INCOMPLETE` finding at its key.
 */


import { getClaudeUserPaths, parsePluginKey, type UninstallAuthority, type UninstallPluginOptions, uninstallPlugins } from '@vibe-agent-toolkit/claude-marketplace';
import { quotableParserError } from '@vibe-agent-toolkit/resources';
import { buildReport, toFindings, type ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { currentDirectory } from '@vibe-agent-toolkit/utils/io';
import { Command } from 'commander';

import { CommandRefusalError, refusalCodeOf } from '../../../utils/command-refusal.js';
import { endWithLeftoverRefusal, endWithRefusal, endWithReport, NOTHING_FINISHED, type FinishedWork } from '../../../utils/document-writer.js';
import { reportFindings } from '../../../utils/issue-rendering.js';
import { createLogger } from '../../../utils/logger.js';
import { readInputFile } from '../../../utils/project-root-policy.js';

import { announcedWait } from './helpers.js';
import { keptForSiblingFindings } from './kept-findings.js';
import type { PluginUninstallData, PluginUninstallReport } from './uninstall-schema.js';

interface PluginUninstallCommandOptions {
  all?: boolean;
  force?: boolean;
  dryRun?: boolean;
  debug?: boolean;
}

export function createPluginUninstallCommand(): Command {
  const command = new Command('uninstall');

  command
    .description('Remove a skill package from Claude Code')
    .argument('[plugin@marketplace]', 'Plugin key to uninstall (e.g. my-skill@my-marketplace)')
    .option('-a, --all', 'Uninstall all plugins from the npm package in the current directory', false)
    .option('-f, --force', 'Remove the plugin even where nothing shows VAT installed it', false)
    .option('--dry-run', 'Preview removal without making changes', false)
    .option('--debug', 'Enable debug logging')
    .action(pluginUninstallCommand)
    .addHelpText('after', `
Description:
  Removes an installed PLUGIN from Claude Code, reversing the artifacts
  vat claude plugin install writes: the marketplace plugin directory, its cache dir, the
  installed_plugins registry entry and the settings entry — and, with the last
  installed plugin of a marketplace, the marketplace's directory and its
  known_marketplaces entry together. With --all, finds all plugins installed
  from the npm package in the current directory. Every key is uninstalled in one
  transaction, once any other install or uninstall of plugins has finished (it
  waits up to 30 s).

  VAT removes only what it can show it installed: the plugin's marketplace
  directory must hold VAT's .vat-marketplace marker (with --all, naming this
  package — or, for an install made by a VAT older than the marker, the
  known_marketplaces.json entry naming it). A plugin of any other marketplace —
  one Claude Code added, or another package installed — is left exactly as it
  is, directories, registry and settings, and reported removed: false with a
  PLUGIN_NOT_INSTALLED_BY_VAT warning; --force removes it anyway. A plugin Claude
  Code also installed at another scope (a project) loses only its user-scope
  record: its directories are still in use and stay.
  --dry-run prints the plan: one line per directory, what would happen to it.

  Does NOT remove skills installed flat into ~/.claude/skills/ — that is what
  "vat claude plugin install <dir|zip>", "--dev", and "vat skills install"
  produce, and those skills are not registered as plugins. Remove them by
  deleting the skill directory.

  Idempotent: a plugin that is not installed is reported removed: false, exit 0.

Output (YAML report on stdout):
  - status: ok, findings (a warning below), or error when the run could not uninstall
  - examined: uninstall requests (1)
  - data.dryRun: whether anything was actually removed
  - data.plugins[]: { key, removed } per plugin
  - findings: PLUGIN_NOT_INSTALLED_BY_VAT (warning) for a plugin nothing shows VAT
    installed — nothing of it changed; PLUGIN_UNINSTALL_INCOMPLETE (warning) for a
    plugin directory no registry recorded — removed, but its installer may have
    left more; for a directory that is another installed plugin's on disk
    (Old@mp beside old@mp on a case-insensitive filesystem, or a link to it) —
    kept, only the registry entry removed; or for a plugin also installed at
    another scope — only its user-scope record removed; PLUGIN_KEPT_SIBLING_UNEXAMINED (warning), its link
    the kept directory, for one kept because another plugin's directory it may
    be could not be examined

Exit Codes:
  0 - Uninstalled, or nothing to remove (a warning does not fail the run)
  2 - The run could not uninstall: no key and no --all, a key that is not
      <plugin>@<marketplace> (each half one path segment: no path separator,
      not "." or ".."), a key together with --all, or --all outside an npm
      package (USAGE_INVALID);
      --all over a package.json that is unreadable or not JSON, or a Claude
      registry that is, or that holds a key of the package that is not
      <plugin>@<marketplace> — refused before anything is removed
      (INPUT_UNREADABLE); a removal or registry rewrite the OS refused, another
      install or uninstall still at work after 30 s, or a lock file under $TMPDIR
      it cannot make or use (RUN_INCOMPLETE). Refused before the registry was
      rewritten, everything it touched is put back and nothing is uninstalled; a directory the OS will not
      delete after it leaves the plugins uninstalled — listed as finished — and
      names the leftover in a TREE_CLEANUP_INCOMPLETE warning

Example:
  $ vat claude plugin uninstall my-skill@my-marketplace
  $ vat claude plugin uninstall --all           # uninstall all from cwd package
  $ vat claude plugin uninstall --all --dry-run # preview
`);

  return command;
}

/** `vat claude plugin uninstall` has no `--strict`: a warning never fails it. */
const VERB = 'claude plugin uninstall';
const GATE = { strict: false } as const;

/** End on the envelope's error branch: `error` refused, `finished` the work done before it. */
function refuse(error: unknown, finished: FinishedWork): never {
  // A literal verb: the published-shapes registry scan reads it here.
  return endWithRefusal(VERB, refusalCodeOf(error), error, 'yaml', GATE, finished);
}

/** One uninstall request per run — a key, or `--all`. */
const UNINSTALL_REQUESTS = 1;

/** What one plugin's uninstall did. */
interface PluginUninstallOutcome {
  readonly key: string;
  readonly removed: boolean;
  /** Set when the plugin directory existed with no registry entry. */
  readonly warning?: string | undefined;
  /** Set when nothing shows VAT installed the plugin: why it was left as it is. */
  readonly notVats?: string | undefined;
  /** Directories kept because a sibling could not be examined; each is a finding of its own, at its path. */
  readonly keptForSibling: ReadonlyArray<{ readonly path: string; readonly sibling: string }>;
}

/** The finding for a plugin uninstalled from a directory no registry recorded. */
function incompleteFinding(outcome: PluginUninstallOutcome): ValidationIssue[] {
  if (outcome.warning === undefined) return [];
  return [{
    code: 'PLUGIN_UNINSTALL_INCOMPLETE',
    // Fixed: the cleanup ran, and this verb reads no project config to move it.
    severity: 'warning',
    message: outcome.warning,
    location: outcome.key,
    fix: 'Check Claude Code for leftovers of the plugin the message names (run /plugin), and remove them there.',
  }];
}

/** The finding for a plugin left alone because nothing shows VAT installed it. */
function notVatsFinding(outcome: PluginUninstallOutcome): ValidationIssue[] {
  if (outcome.notVats === undefined) return [];
  return [{
    code: 'PLUGIN_NOT_INSTALLED_BY_VAT',
    // Fixed: nothing was removed, and this verb reads no project config to move it.
    severity: 'warning',
    message: outcome.notVats,
    location: outcome.key,
    fix: 'Remove the plugin in Claude Code (run /plugin), or re-run with --force to have VAT remove it.',
  }];
}

/** The work done so far: the report's `data` and findings, for a finished or an interrupted run. */
function finishedWork(outcomes: readonly PluginUninstallOutcome[], dryRun: boolean): FinishedWork & { data: PluginUninstallData } {
  return {
    examined: UNINSTALL_REQUESTS,
    findings: toFindings(outcomes.flatMap((outcome) => [...notVatsFinding(outcome), ...incompleteFinding(outcome), ...keptForSiblingFindings(outcome.keptForSibling)])),
    data: { dryRun, plugins: outcomes.map(({ key, removed }) => ({ key, removed })) },
  };
}

/**
 * Build the report. Pure: no file system, no `process.exit`.
 *
 * @param outcomes - What each plugin's uninstall did
 * @param dryRun - Whether anything was actually removed
 * @param durationMs - How long the run took
 */
export function buildPluginUninstallReport(
  outcomes: readonly PluginUninstallOutcome[],
  dryRun: boolean,
  durationMs: number,
): PluginUninstallReport {
  return buildReport({ ...finishedWork(outcomes, dryRun), gate: GATE, durationMs });
}

async function pluginUninstallCommand(
  pluginKeyArg: string | undefined,
  options: PluginUninstallCommandOptions
): Promise<void> {
  const logger = createLogger(options.debug ? { debug: true } : {});
  const startTime = Date.now();
  const dryRun = options.dryRun === true;
  const outcomes: PluginUninstallOutcome[] = [];

  try {
    const paths = getClaudeUserPaths();
    const request = resolveUninstall(pluginKeyArg, options, logger);
    // One transaction for every key: `--all` uninstalls them all, or (refused before the registry
    // was rewritten) none.
    const { results, changes, leftover } = await uninstallPlugins({ ...request, paths, dryRun, wait: announcedWait(logger) });
    if (dryRun) for (const line of changes) logger.info(`   [dry-run] ${line}`);
    for (const { pluginKey, removed, warning, notVats, keptForSibling } of results) {
      outcomes.push({ key: pluginKey, removed, warning, notVats, keptForSibling });
    }
    const finished = finishedWork(outcomes, dryRun);
    // Every key is uninstalled, registry rewritten; what the OS would not then delete is the refusal, naming it.
    if (leftover !== undefined) {
      endWithLeftoverRefusal(VERB, leftover, 'yaml', GATE, finished);
    }
    reportFindings(finished.findings, { verbose: true, write: logger.warn });
  } catch (error) {
    // Refused before the registry was rewritten: every key was put back, nothing finished.
    refuse(error, NOTHING_FINISHED);
  }

  endWithReport(VERB, buildPluginUninstallReport(outcomes, dryRun, Date.now() - startTime), 'yaml');
}

/** The `name` of the npm package in `dir`, refusing when there is none to read. */
function packageNameIn(dir: string): string {
  const packageJsonPath = safePath.join(dir, 'package.json');
  const raw = readInputFile(packageJsonPath, { origin: 'argument', message: `Path does not exist: ${packageJsonPath}` });
  let name: unknown;
  try {
    name = (JSON.parse(raw) as { name?: unknown }).name;
  } catch (error) {
    const quotable = quotableParserError(error, packageJsonPath);
    throw new CommandRefusalError('INPUT_UNREADABLE', `${packageJsonPath} is not valid JSON: ${String(quotable)}`, { cause: quotable });
  }
  if (typeof name !== 'string' || name === '') {
    throw new CommandRefusalError('INPUT_UNREADABLE', `${packageJsonPath} declares no package name, so --all cannot find its plugins.`);
  }
  return name;
}

/**
 * What the invocation asks to uninstall, and on whose word each key is VAT's to remove: `--force`
 * overrides; `--all` answers for the package in cwd; a key the user named rests on VAT's marker alone.
 */
function resolveUninstall(
  pluginKeyArg: string | undefined,
  options: PluginUninstallCommandOptions,
  logger: ReturnType<typeof createLogger>,
): { pluginKeys: UninstallPluginOptions['pluginKeys']; authority: UninstallAuthority } {
  const cwd = currentDirectory();
  const pluginKeys = resolvePluginKeys(pluginKeyArg, options, cwd, logger);
  if (options.force === true) return { pluginKeys, authority: { kind: 'force' } };
  return { pluginKeys, authority: options.all === true ? { kind: 'package', name: packageNameIn(cwd) } : { kind: 'marker' } };
}

function resolvePluginKeys(
  pluginKeyArg: string | undefined,
  options: PluginUninstallCommandOptions,
  cwd: string,
  logger: ReturnType<typeof createLogger>
): UninstallPluginOptions['pluginKeys'] {
  if (options.all) {
    // --all answers for the package in cwd; an operand beside it would be ignored while the run reports success.
    if (pluginKeyArg !== undefined) {
      throw new CommandRefusalError(
        'USAGE_INVALID',
        `Give a plugin key or --all, not both: "${pluginKeyArg}" would be ignored by --all, which uninstalls the plugins of the npm package in the current directory.`
      );
    }
    const packageName = packageNameIn(cwd);
    logger.info(`📦 Finding all plugins from ${packageName}...`);
    return { ofPackage: packageName };
  }

  if (!pluginKeyArg) {
    throw new CommandRefusalError(
      'USAGE_INVALID',
      'Plugin key required. Usage:\n' +
      '  vat claude plugin uninstall <plugin@marketplace>\n' +
      '  vat claude plugin uninstall --all'
    );
  }
  // The library's one rule for a key; its PLUGIN_KEY_INVALID refuses as USAGE_INVALID.
  parsePluginKey(pluginKeyArg);
  return [pluginKeyArg];
}

/** Test-facing seam: the pure decisions of this module, reached by its unit tests. */
export const __internal = { resolvePluginKeys, resolveUninstall };
