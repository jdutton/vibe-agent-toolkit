/**
 * Configuration file loading and validation
 *
 * Environment Variables:
 * - VAT_TEST_CONFIG: Override config file path for testing (absolute path)
 */

import { dirname } from 'node:path';

import {
  CONFIG_LOAD_CODE,
  parseConfigAllowingUnknownKeys,
  ProjectConfigSchema,
  readConfigTextSync,
  type ProjectConfig,
  quotableParserError,
} from '@vibe-agent-toolkit/resources';
import { classifyFsFault, type FsSide, isFsFaultError, isUnresolvableLinkError, isVatError, refusedPathOf, safePath, sideWithin, VatError } from '@vibe-agent-toolkit/utils';
import { readEnv, requireConfirmedAbsent, requireFollowedStatSync } from '@vibe-agent-toolkit/utils/io';
import * as yaml from '@vibe-agent-toolkit/utils/yaml';

import { errorMessageOf } from './command-refusal.js';
import { noticeToOperator, resetUnscopedNoticeLedger } from './operator-notices.js';

const CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';

/**
 * Whether `error` is one of the two config failures {@link ConfigLoadError} stands
 * for: `CONFIG_LOAD` (does not parse or validate), or the OS refusing the read — a
 * classified `source` fault whose origin is the config.
 */
function isConfigFailure(error: unknown): error is VatError {
  return isVatError(error, CONFIG_LOAD_CODE) || (isFsFaultError(error) && error.origin === 'config');
}

/**
 * A `vibe-agent-toolkit.config.yaml` exists but could not be read, parsed or validated.
 *
 * Distinct from "no config found" (which surfaces as `undefined`): a *broken*
 * config is a hard error the user must fix, not something to silently treat as
 * absent. Commands that resolve a skill through a config (`vat skill review`,
 * `vat skill test`) should surface this; a bulk linter (`vat audit`) may catch
 * it and fall back to config-free validation. It carries its cause's code —
 * `CONFIG_LOAD`, or `FS_FAULT` with the classified fault as its `cause` — so the
 * refusal it becomes is decided by what failed, not by where it was caught.
 */
export class ConfigLoadError extends VatError {
  readonly projectRoot: string;
  constructor(projectRoot: string, cause: VatError) {
    super(cause.code, cause.message, { cause });
    this.projectRoot = projectRoot;
  }
}

/**
 * Load and validate project configuration
 *
 * @param projectRoot - Project root directory
 * @param projectSide - The calling verb's side for a path in the project it does not declare an input:
 *   `destination` for a verb that writes into the project (`build`), `source` for one that only reads it.
 *   A refusal on the way to the config, or of the listing that confirms it absent, lands there.
 * @returns Validated configuration or undefined if not found
 * @throws Error if config file exists but is invalid
 *
 * @remarks
 * Can be overridden with VAT_TEST_CONFIG environment variable for testing.
 * When set, VAT_TEST_CONFIG should be an absolute path to a config file.
 *
 * @example
 * ```typescript
 * // Normal usage
 * const config = loadConfig('/path/to/project', 'source');
 *
 * // Test usage with override
 * process.env['VAT_TEST_CONFIG'] = '/path/to/test/fixtures/config.yaml';
 * const config = loadConfig('/any/path', 'source'); // Uses override path
 * ```
 */
export function loadConfig(projectRoot: string, projectSide: FsSide): ProjectConfig | undefined {
  const given = givenConfigs.get(projectRoot);
  if (given !== undefined) return given.config;
  const override = readEnv('VAT_TEST_CONFIG');
  const configPath = configPathFor(projectRoot);
  // The override is the operator's own path (its own `within`); the config sits beneath the project root.
  // A probe the OS refuses is a fault, never "no config here".
  const within = override ?? projectRoot;

  if (!configPresent(configPath, within, projectSide)) {
    return undefined;
  }

  try {
    const content = readConfigTextSync(configPath);
    const parsed = parsedConfig(content, configPath);

    // Validate with canonical schema from resources package.
    //
    // 🔑 The message comes from the shared formatter, NOT from `error.message`.
    // That property is a **JSON dump of the issue array**, and it was
    // what an adopter got: five verbs exiting 2 in under a second on a blob that
    // never named this file, never said which key was refused in words, and
    // offered no remedy. Every strict block in the schema is a refusal an
    // adopter has to be able to act on from the terminal alone.
    // An UNKNOWN key warns and is dropped; every other validation failure still
    // throws. See `parseConfigAllowingUnknownKeys` for the reasoning — briefly:
    // a key VAT has no field for is a key VAT was already discarding, and
    // turning that into an exit 2 broke commands that never read the section it
    // was in. Warned once per config path, because `loadConfigCached` will
    // otherwise re-warn for every skill under one project.
    return parseConfigAllowingUnknownKeys(
      ProjectConfigSchema,
      parsed,
      (message) => {
        // Through the one notice route, once per config path per notice scope: one config
        // governing many skills is one line, not one per skill, and a supervised child's
        // invoking process loaded this same config and printed this same line already.
        noticeToOperator('config', message, configPath);
      },
      { configPath },
    );
  } catch (error) {
    // `cause` is load-bearing, not decoration: callers decide whether to
    // degrade or abort by asking `fsFaultOf`, which reads the
    // errno off the cause chain. `CONFIG_LOAD` (does not parse or validate)
    // keeps its code; a read the OS refused is already a classified fault and
    // propagates as itself, never re-coded; anything else — a VAT defect —
    // stays uncoded and surfaces as one.
    if (isFsFaultError(error)) throw error;
    const message = `Failed to load config: ${errorMessageOf(error)}`;
    if (isVatError(error, CONFIG_LOAD_CODE)) throw new VatError(CONFIG_LOAD_CODE, message, { cause: error });
    throw error;
  }
}

/** The config's YAML, parsed; `CONFIG_LOAD` when it does not parse. */
function parsedConfig(content: string, configPath: string): unknown {
  try {
    return yaml.parse(content);
  } catch (error) {
    // Whatever its class: an alias that names nothing is a `ReferenceError` that quotes it.
    const quotable = quotableParserError(error, configPath);
    throw new VatError(CONFIG_LOAD_CODE, quotable.message, { cause: quotable });
  }
}

/**
 * Whether the config resolves to something, its links read beneath `within` first. A probe the OS
 * refuses (or a chain naming a network path) is the config's source fault, classified as its read
 * is (origin `config`), never "no config here". "Absent" is believed only once the directory's
 * listing agrees: a wrong "no config" silently runs the verb with none, which does less. The config
 * is the input; every other path refused on the way to it, or listed to confirm it absent, is on the
 * verb's own side for the project (`projectSide`).
 */
function configPresent(configPath: string, within: string, projectSide: FsSide): boolean {
  const ctx = { origin: 'config', action: 'find the project config', path: configPath } as const;
  const sideOf = sideWithin(configPath, 'source', projectSide);
  try {
    requireFollowedStatSync(configPath, within);
    return true;
  } catch (error) {
    if (!isUnresolvableLinkError(error)) throw classifyFsFault(error, { ...ctx, side: sideOf(refusedPathOf(error, configPath)) });
    requireConfirmedAbsent(configPath, error, ctx, { follows: true, sideOf });
    return false;
  }
}

/**
 * The config file {@link loadConfig} reads for a project: `VAT_TEST_CONFIG` when set (an absolute
 * path, for tests), else the project root's `vibe-agent-toolkit.config.yaml`. What a config value
 * written relative to the config file resolves from.
 *
 * @param projectRoot - Project root directory
 * @returns The config file's absolute path, forward-slashed
 */
export function configPathFor(projectRoot: string): string {
  return readEnv('VAT_TEST_CONFIG') ?? safePath.join(projectRoot, CONFIG_FILENAME);
}

/**
 * Get the directory containing a config file path.
 */
export function getConfigDir(configPath: string): string {
  return dirname(configPath);
}

/** A config already read, for a root that holds no config file, and the file it was read from. */
interface GivenConfig {
  readonly config: ProjectConfig;
  readonly configPath: string;
}

const givenConfigs = new Map<string, GivenConfig>();

/** The config {@link withGivenConfig} gives a root now, or undefined for one whose config is its own file. */
export function givenConfigFor(projectRoot: string): GivenConfig | undefined {
  return givenConfigs.get(projectRoot);
}

/**
 * Runs `work` with `given` as the config of `projectRoot`. Every path in it is read as if the file stood at
 * `projectRoot`, but for the `module` of a map ({@link mapModulesDirFor}), which is code and stays where it is.
 */
export async function withGivenConfig<T>(projectRoot: string, given: GivenConfig, work: () => Promise<T>): Promise<T> {
  givenConfigs.set(projectRoot, given);
  try {
    return await work();
  } finally {
    givenConfigs.delete(projectRoot);
    loadedConfigCache.delete(projectRoot);
  }
}

/** The directory that the `module` of each map in a project's config is relative to. */
export function mapModulesDirFor(projectRoot: string): string {
  return getConfigDir(givenConfigs.get(projectRoot)?.configPath ?? configPathFor(projectRoot));
}

/**
 * Layer 2 cache for {@link loadConfigCached}.
 *
 * Keyed by `projectRoot` → parsed {@link ProjectConfig} (or `null` if the
 * file failed to load). Avoids re-parsing the same config yaml repeatedly
 * when audit walks up from many sibling skills sharing one governing config.
 *
 * Tests that mutate fixtures between runs must call
 * {@link resetLoadedConfigCache} to invalidate this cache.
 */
const loadedConfigCache: Map<string, ProjectConfig | null> = new Map();

/**
 * Companion cache for {@link loadConfigCached}: what a failed load threw, keyed
 * by `projectRoot` and the verb's `projectSide` (a refusal's side is the verb's), so a broken config re-throws the same error on every skill
 * in a scan without re-parsing.
 */
const loadErrorCache: Map<string, unknown> = new Map();

/**
 * Reset the cache used by {@link loadConfigCached}.
 *
 * Call at the start of each independent CLI invocation (e.g. `vat audit`) so
 * in-process callers don't observe stale config data across runs.
 */
export function resetLoadedConfigCache(): void {
  loadedConfigCache.clear();
  loadErrorCache.clear();
  // The warn-once ledger outside every notice scope is part of this cache's state: a test that
  // resets the caches and re-loads the same fixture expects to see the warning again.
  resetUnscopedNoticeLedger();
}

/**
 * Cached variant of {@link loadConfig} keyed by `projectRoot`.
 *
 * Returns the parsed config, or `undefined` when no config file exists. A config
 * file that exists but fails to parse/validate throws {@link ConfigLoadError} —
 * a broken config is a hard error, NOT silently treated as "no config" (that
 * conflation silently downgraded `vat skill review` and would let `vat skill
 * test` stage the wrong artifact). Both outcomes are cached (the error too) so a
 * broken config re-throws without re-parsing on every skill in a scan. A test
 * that edits a broken config into a good one between calls must invoke
 * {@link resetLoadedConfigCache} (audit's `resetAuditCaches()` does this).
 *
 * Callers that intentionally tolerate a broken config (e.g. `vat audit`, a bulk
 * linter that should still validate the skill itself) catch `ConfigLoadError`.
 */
export function loadConfigCached(projectRoot: string, projectSide: FsSide): ProjectConfig | undefined {
  const errorKey = `${projectSide}\0${projectRoot}`;
  const cachedError = loadErrorCache.get(errorKey);
  if (cachedError !== undefined) throw cachedError;
  const cached = loadedConfigCache.get(projectRoot);
  if (cached !== undefined) return cached ?? undefined;
  try {
    const config = loadConfig(projectRoot, projectSide);
    loadedConfigCache.set(projectRoot, config ?? null);
    return config;
  } catch (err) {
    // 🔑 Only a CODED config failure becomes a `ConfigLoadError` — the one a
    // caller like `vat audit` may tolerate. Anything else (a `TypeError`, an
    // invariant) is cached and rethrown UNCHANGED, so it surfaces as the defect
    // it is instead of being relabelled a broken config by its throw site.
    const thrown = isConfigFailure(err) ? new ConfigLoadError(projectRoot, err) : err;
    loadErrorCache.set(errorKey, thrown);
    throw thrown;
  }
}
