import { basename, extname } from 'node:path';

import { detectorFrontmatter, type EvidenceRecord, type Observation } from '@vibe-agent-toolkit/agent-skills';
import { classifyParseFailure, decideMarkdown, type FileDecision, isWithheld, type ParseDispatcher, type ParseFailureKind, readContentForParse, SKILL_TEXT_DECLARATION, skillTextFactsOf, wayOffCredentialsList, quotableParserError } from '@vibe-agent-toolkit/resources';
import { issueLocation, mapWithConcurrency, parseShippedJson, safePath, appendAll } from '@vibe-agent-toolkit/utils';
import { openForReading, readFile } from '@vibe-agent-toolkit/utils/io';

import { naming, textOf } from './input-reads.js';
import { readMarketplaceDefaultTargets, resolveEffectiveTargets } from './marketplace-defaults.js';
import {
  classifyScriptFile,
  deriveScannerObservations,
  scanCodeBlocks,
  scanFrontmatter,
  scanHooksConfig,
  scanMcpConfig,
  scanPythonImports,
} from './scanners/index.js';
import type { CompatibilityResult, CompatibilityUnchecked, Target } from './types.js';
import { computeVerdicts } from './verdict-engine.js';
import { reasonOf, walkFollowingLinks } from './walk-following-links.js';

/** File extensions treated as scripts by the scanner */
const SCRIPT_EXTENSIONS = new Set(['.py', '.sh', '.bash', '.mjs', '.js', '.cjs']);

/** File extensions that are markdown (skills, agents, commands) */
const MARKDOWN_EXTENSIONS = new Set(['.md']);

interface PluginManifest {
  name: string;
  version?: string;
  targets?: Target[];
}

interface FileCounts {
  totalFiles: number;
  skillFiles: number;
  scriptFiles: number;
  hookFiles: number;
  mcpConfigs: number;
}

/** The JSON object `raw` holds. `null` is a `SyntaxError`, like non-JSON: the plugin's fault, not VAT's. */
function parseConfig(raw: string, file: string, path: string, marked: Parameters<typeof parseShippedJson>[1]): Record<string, unknown> {
  let parsed: Record<string, unknown> | null;
  try {
    parsed = parseShippedJson(raw, marked) as Record<string, unknown> | null;
  } catch (error) {
    throw quotableParserError(error, file);
  }
  if (parsed === null) throw new SyntaxError(`${path} holds null, not an object`);
  return parsed;
}

/**
 * Read and parse .claude-plugin/plugin.json from the plugin directory.
 * Throws if the file does not exist or is invalid JSON.
 */
function readPluginManifest(pluginDir: string, locationRoot: string): Promise<PluginManifest> {
  const manifestPath = safePath.join(pluginDir, '.claude-plugin', 'plugin.json');
  return naming(manifestPath, () => pluginManifestAt(manifestPath, locationRoot));
}

async function pluginManifestAt(manifestPath: string, locationRoot: string): Promise<PluginManifest> {
  const raw = await textOf(openForReading(manifestPath));
  const manifestLocation = issueLocation(manifestPath, locationRoot);
  const parsed = parseConfig(raw, manifestPath, manifestLocation, 'claude-loads-a-mark');

  if (!parsed['name'] || typeof parsed['name'] !== 'string') {
    // A `SyntaxError`, like non-JSON: the plugin's fault, not VAT's.
    throw new SyntaxError(`plugin.json missing required "name" field in ${manifestLocation}`);
  }

  const manifest: PluginManifest = { name: parsed['name'] };

  if (typeof parsed['version'] === 'string') {
    manifest.version = parsed['version'];
  }

  if (Array.isArray(parsed['targets'])) {
    manifest.targets = parsed['targets'] as Target[];
  }

  return manifest;
}

/**
 * Every file in the plugin (paths relative to the plugin root), following
 * symlinks, plus every directory the walk could not list, spelled the way the
 * result carries it (see {@link uncheckedEntry}), and every path a scanner
 * would read that is no file. A directory under `node_modules` is a package,
 * whatever its name ends in.
 *
 * Skips the `.claude-plugin` metadata directory (the manifest is read
 * separately). The walk itself is the one the settings checker uses, so the
 * two compat lanes see the same population — this one used to use
 * `Dirent.isDirectory()`, `false` for a symlink, and pushed a linked skill
 * directory as a FILE with no extension that nothing scanned.
 */
async function collectFiles(
  pluginDir: string,
  locationRoot: string,
  isLeftOut: (path: string) => boolean,
): Promise<{ files: string[]; unchecked: CompatibilityUnchecked[] }> {
  const tree = await walkFollowingLinks(pluginDir, (path) => basename(path) === '.claude-plugin' || isLeftOut(path));
  const notFiles = tree.notFiles.filter((path) => {
    const relativePath = safePath.relative(pluginDir, path);
    return counterOf(relativePath) !== undefined && !/(?:^|\/)node_modules\//.test(relativePath);
  });
  return {
    files: tree.files.map((file) => safePath.relative(pluginDir, file)),
    unchecked: [
      ...tree.unlistable.map(({ path, reason }) => uncheckedEntry(path, reason, locationRoot)),
      ...notFiles.map((path) => uncheckedEntry(path, 'not a regular file, so what it holds was not checked', locationRoot)),
    ],
  };
}

/**
 * One `unchecked` entry, anchored at `locationRoot` like every evidence
 * location: an OS refusal names the path it refused absolutely, and every
 * other path in the result is root-relative, so the absolute spelling is
 * replaced wherever the message carries it.
 */
function uncheckedEntry(absolutePath: string, reason: string, locationRoot: string): CompatibilityUnchecked {
  const path = issueLocation(absolutePath, locationRoot) || '.';
  return { path, reason: reason.replaceAll(absolutePath, path), fix: undefined };
}

/**
 * Whose fault a compatibility-analysis failure is, for the per-file catch and
 * for `vat audit`'s whole-plugin catch: a `SyntaxError` is `malformed`, the rest
 * is `classifyParseFailure`'s answer — which rethrows any VAT defect.
 *
 * @param error - What a scan, or a whole plugin's analysis, threw
 * @returns The kind of failure that is the plugin's
 * @throws `error` itself, for anything that is VAT's
 */
export function classifyCompatibilityFailure(error: unknown): ParseFailureKind | 'malformed' {
  return error instanceof SyntaxError ? 'malformed' : classifyParseFailure(error);
}

/** Which `summary` counter a scanned file lands in. */
type FileCounter = Exclude<keyof FileCounts, 'totalFiles'>;

/**
 * Scan one file by what it is; `undefined` for a file no scanner reads, and `listed` for one on the credentials list, left unread.
 * Throws the scanner's own error — the caller names the file as unchecked.
 */
async function scanFile(
  relativePath: string,
  fullPath: string,
  locationRoot: string,
  dispatcher: ParseDispatcher,
): Promise<{ counter: FileCounter; evidence: EvidenceRecord[] } | 'listed' | undefined> {
  const counter = counterOf(relativePath);
  if (counter === undefined) return undefined;
  // Asked once, before any scanner opens the file, whatever kind it is.
  const file = decideMarkdown(fullPath);
  if (isWithheld(file) && !CONTRACT_MARKDOWN.test(relativePath)) return 'listed';
  switch (counter) {
    case 'skillFiles': return { counter, evidence: await scanMarkdownFile(file, locationRoot, dispatcher) };
    case 'scriptFiles': return { counter, evidence: await scanScriptFile(fullPath, locationRoot) };
    case 'hookFiles': return { counter, evidence: await scanConfigFile(fullPath, locationRoot, scanHooksConfig) };
    case 'mcpConfigs': return { counter, evidence: await scanConfigFile(fullPath, locationRoot, scanMcpConfig) };
  }
}

/** Which scanner reads a path, by its name; `undefined` for one no scanner reads. */
function counterOf(relativePath: string): FileCounter | undefined {
  const ext = extname(relativePath).toLowerCase();
  if (MARKDOWN_EXTENSIONS.has(ext)) return 'skillFiles';
  if (SCRIPT_EXTENSIONS.has(ext)) return 'scriptFiles';
  if (isHooksFile(relativePath)) return 'hookFiles';
  return isMcpConfigFile(relativePath) ? 'mcpConfigs' : undefined;
}

/** A markdown file Claude Code itself reads as a skill, an agent or a command: read whatever its place. */
const CONTRACT_MARKDOWN = /(?:^|\/)(?:SKILL\.md$|(?:agents|commands)\/.*\.md$)/i;

/**
 * Scan a single markdown file for compatibility evidence.
 */
async function scanMarkdownFile(
  file: FileDecision<'markdown'>,
  locationRoot: string,
  dispatcher: ParseDispatcher,
): Promise<EvidenceRecord[]> {
  const { path: fullPath } = file;
  const read = await readContentForParse(file, { dispatcher });
  const facts = skillTextFactsOf(read.content, SKILL_TEXT_DECLARATION);
  const frontmatter = await detectorFrontmatter(read, { dispatcher });
  return [...scanCodeBlocks(facts, fullPath, locationRoot, frontmatter), ...scanFrontmatter(facts, fullPath, locationRoot, frontmatter)];
}

/**
 * Scan a script file for compatibility evidence.
 * For Python files, also scans imports for third-party dependencies.
 */
async function scanScriptFile(
  fullPath: string,
  locationRoot: string,
): Promise<EvidenceRecord[]> {
  const evidence: EvidenceRecord[] = [];

  const classification = classifyScriptFile(fullPath, locationRoot);
  if (classification) {
    evidence.push(classification);
  }

  if (extname(fullPath).toLowerCase() === '.py') {
    const content = (await readFile(fullPath)).toString('utf-8');
    appendAll(evidence, scanPythonImports(content, fullPath, locationRoot));
  }

  return evidence;
}

/** Scan a JSON config file (hooks, MCP servers) for compatibility evidence, as `scan` reads its kind. */
async function scanConfigFile(
  fullPath: string,
  locationRoot: string,
  scan: typeof scanHooksConfig | typeof scanMcpConfig,
): Promise<EvidenceRecord[]> {
  const raw = (await readFile(fullPath)).toString('utf-8');
  return scan(parseConfig(raw, fullPath, fullPath, 'claude-refuses-a-mark'), fullPath, locationRoot);
}

/**
 * Check if a file path, relative to the plugin, matches a hooks config pattern.
 * Matches: hooks.json, hooks/hooks.json, hooks/*.json
 */
function isHooksFile(relativePath: string): boolean {
  if (relativePath === 'hooks.json') return true;
  // eslint-disable-next-line local/no-path-startswith -- relativePath is forward-slashed by safePath.relative in collectFiles
  return relativePath.startsWith('hooks/') && relativePath.endsWith('.json');
}

/**
 * Check if a file path is an MCP config file.
 */
function isMcpConfigFile(relativePath: string): boolean {
  return relativePath === '.mcp.json';
}

/**
 * Options for {@link analyzeCompatibility}.
 */
export interface AnalyzeCompatibilityOptions {
  /**
   * Config-layer declared targets, typically drawn from
   * `vibe-agent-toolkit.config.yaml` (`skills.defaults.targets` plus any
   * per-skill `skills.config.<name>.targets`). These are considered only
   * when the plugin.json and marketplace.json do not declare targets —
   * see {@link resolveEffectiveTargets} for the precedence rules.
   *
   * When omitted, only plugin.json / marketplace.json targets are used and
   * behavior matches the pre-options call signature.
   */
  configTargets?: Target[];
}

/**
 * Analyze a Claude plugin directory for compatibility across all target surfaces.
 *
 * Walks the plugin directory, runs relevant scanners on each file,
 * derives capability observations from raw evidence, and computes
 * COMPAT_TARGET_* verdicts via the verdict engine using the effective
 * declared targets (plugin.json → marketplace.json → config layer).
 *
 * @param pluginDir - Absolute path to the plugin root directory
 * @param locationRoot - The ONE base every emitted evidence `location.file` is
 *   expressed relative to. A caller analysing several plugins in one run (e.g.
 *   `vat audit`) MUST pass its invocation scan root, not each plugin directory,
 *   or the report mixes coordinate systems. Required: "relative to what?" has no
 *   safe default.
 * @param dispatcher - The run's parse dispatcher, shared across plugins
 * @param isLeftOut - Whether a path beneath the plugin, and all in it, is left out of the analysis: nothing in it counts
 * @param options - Optional analysis options; see {@link AnalyzeCompatibilityOptions}.
 *   `options.configTargets` lets callers thread a config-layer target declaration
 *   through to the verdict engine — plugin.json / marketplace.json targets still
 *   win when present.
 * @returns CompatibilityResult with evidence, observations, verdicts, counts,
 *   and `unchecked` — every path beneath the plugin the analysis could not
 *   read, list or parse. Those are named per path and the rest is analyzed;
 *   the result is a verdict over the files it names as read.
 * @throws Only for a failure that is plugin-wide: no valid
 *   `.claude-plugin/plugin.json`, an unlistable plugin root, or a VAT defect
 *   ({@link classifyCompatibilityFailure} tells which).
 */
export async function analyzeCompatibility(
  pluginDir: string,
  locationRoot: string,
  dispatcher: ParseDispatcher,
  isLeftOut: (path: string) => boolean,
  options?: AnalyzeCompatibilityOptions,
): Promise<CompatibilityResult> {
  const manifest = await readPluginManifest(pluginDir, locationRoot);
  const { files, unchecked: unlistable } = await collectFiles(pluginDir, locationRoot, isLeftOut);

  const allEvidence: EvidenceRecord[] = [];
  const unchecked: CompatibilityUnchecked[] = [...unlistable];
  const counts: FileCounts = {
    totalFiles: files.length,
    skillFiles: 0,
    scriptFiles: 0,
    hookFiles: 0,
    mcpConfigs: 0,
  };

  // Each file is scanned on its own: one the filesystem refuses, or one whose
  // JSON will not parse, is named under `unchecked` and the rest are still
  // analyzed; results fold in file order. A VAT defect is rethrown.
  const outcomes = await mapWithConcurrency(files, async (relativePath) => {
    const fullPath = safePath.join(pluginDir, relativePath);
    try {
      const scanned = await scanFile(relativePath, fullPath, locationRoot, dispatcher);
      if (scanned !== 'listed') return { scanned };
      const listed = uncheckedEntry(fullPath, 'on the list of files that hold credentials, so VAT did not read it', locationRoot);
      return { failed: { ...listed, fix: `${wayOffCredentialsList(fullPath)}, then re-run.` } };
    } catch (error) {
      classifyCompatibilityFailure(error);
      return { failed: uncheckedEntry(fullPath, reasonOf(error), locationRoot) };
    }
  });
  for (const outcome of outcomes) {
    if ('failed' in outcome) {
      unchecked.push(outcome.failed);
    } else if (outcome.scanned !== undefined) {
      counts[outcome.scanned.counter]++;
      appendAll(allEvidence, outcome.scanned.evidence);
    }
  }

  // Roll evidence up into capability observations.
  const observations: Observation[] = deriveScannerObservations(allEvidence);

  // Resolve effective targets from manifest + marketplace defaults.
  // Walk upward from the plugin dir to find an enclosing marketplace.json —
  // handles both the canonical layout (parent-of-plugin) and deeper layouts.
  // Config-layer targets are plumbed through by callers (e.g., the CLI) when
  // they have a config; the analyzer itself does not load YAML config.
  const marketplaceSearchStart = safePath.resolve(pluginDir, '..');
  const marketplaceTargets = await readMarketplaceDefaultTargets(marketplaceSearchStart);
  const effectiveTargets = resolveEffectiveTargets({
    configTargets: options?.configTargets,
    pluginTargets: manifest.targets,
    marketplaceTargets,
  });

  const verdicts = computeVerdicts({ observations, targets: effectiveTargets });

  return {
    plugin: manifest.name,
    version: manifest.version,
    declaredTargets: effectiveTargets,
    evidence: allEvidence,
    observations,
    verdicts,
    unchecked,
    fileCounts: counts,
  };
}
