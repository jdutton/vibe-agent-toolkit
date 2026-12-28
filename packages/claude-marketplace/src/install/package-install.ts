/**
 * A VAT package's install into Claude Code's user plugin registry as ONE plan: every
 * marketplace the package ships, every plugin's cache, every plugin its `vat.replaces`
 * names, and one registry edit that agrees with all of them. Applied as one transaction
 * (`applyTreePlan` with the edit as its `afterSwap`), an install either lands whole —
 * the new plugins registered, the replaced ones gone — or changes nothing.
 */

import { PLUGIN_KEY_INVALID_CODE } from '@vibe-agent-toolkit/schema';
import { everywhere, safePath, VatError } from '@vibe-agent-toolkit/utils';
import { type TreeFill, TREE_DEST_NOT_OWNED_CODE, writeFileUnder, type Ownership, pathPresent, type TreeChange } from '@vibe-agent-toolkit/utils/io';

import type { ClaudeUserPaths } from '../paths/claude-paths.js';

import {
  dropUserInstall,
  enabledPluginsOf,
  installerIdentity,
  type InstallPluginSource,
  isEmptyDirectory,
  markerContents,
  marketplaceVerdict,
  pluginCacheDir,
  readRegistryFiles,
  recordPluginInstall,
  registrationEdit,
  registryEntryVerdict,
  type RegistryFiles,
  requirePluginInstallNames,
  VAT_MARKETPLACE_MARKER,
  VAT_STATE,
} from './plugin-registry.js';
import { type PluginStateLockWait, withPluginStateLock } from './plugin-state-lock.js';
import { parsePluginKey, splitPluginKey } from './plugin-uninstall.js';
import { type RegistryEdit, registryEdit } from './registry-edit.js';

/** One plugin of a marketplace the package ships. */
export interface PackagePluginInstall {
  readonly pluginName: string;
  /** How its cache directory (`cache/<marketplace>/<plugin>/<version>`) is made. */
  readonly cacheFill: TreeFill;
}

/** One marketplace the package ships, installed whole at `marketplaces/<marketplaceName>/`. */
export interface PackageMarketplaceInstall {
  readonly marketplaceName: string;
  /** Fills the staged marketplace directory with everything but VAT's marker, which the plan writes beside it. */
  readonly write: (staged: string) => Promise<void>;
  /** What `write` reads: held to the planner's holding check, as a copy source is. */
  readonly reads: readonly string[];
  readonly plugins: readonly PackagePluginInstall[];
}

export interface PackageInstallOptions {
  readonly marketplaces: readonly PackageMarketplaceInstall[];
  /** The package version: every plugin's cache version. */
  readonly version: string;
  readonly source: InstallPluginSource;
  /** `<plugin>@<marketplace>` keys the package's `vat.replaces` uninstalls, in the same transaction. */
  readonly replacedPluginKeys: readonly string[];
  /**
   * The user's `--force`: replace a marketplace directory VAT cannot prove it installed from `source`.
   * Required — without it, a directory with no marker of this installer is refused, never replaced.
   */
  readonly force: boolean;
  readonly paths: ClaudeUserPaths;
}

/** The plan of a package install: its tree changes, the registry edit that agrees with them, and where each replaced key's removal sits. */
export interface PackageInstallPlan {
  readonly changes: readonly TreeChange[];
  readonly registry: RegistryEdit;
  /** Each replaced key, and the index in `changes` of its cache directory's removal: what the decided plan did with it is the caller's to report. */
  readonly replaced: ReadonlyArray<{ readonly pluginKey: string; readonly index: number }>;
}

/** The marketplace's own replace: the caller's fill, then VAT's marker — naming the installer — in the same staged tree. */
function marketplaceChange(paths: ClaudeUserPaths, marketplace: PackageMarketplaceInstall, ownership: Ownership, installedFrom: string): TreeChange {
  const { marketplaceName, write, reads } = marketplace;
  return {
    op: 'replace',
    dest: safePath.join(paths.marketplacesDir, marketplaceName),
    ownership,
    fill: {
      from: 'write',
      reads,
      write: async (staged) => {
        await write(staged);
        // Exclusive, never through a link: the caller's fill may have copied in whatever the package
        // ships — a link named like the marker included — and the marker is VAT's alone to make.
        await writeFileUnder(staged, VAT_MARKETPLACE_MARKER, markerContents(installedFrom), { existing: 'refuse', writing: `VAT's ${VAT_MARKETPLACE_MARKER} marker` });
      },
    },
    label: `marketplace ${marketplaceName}`,
  };
}

/** Refuse (`TREE_DEST_NOT_OWNED`) a marketplace whose registry entry is another source's and whose directory is absent or empty — where no marker can speak, and the planner would call the place free. */
function refuseForeignEntry(paths: ClaudeUserPaths, marketplaceName: string, known: RegistryFiles['known'][string] | undefined, installedFrom: string): void {
  const dir = safePath.join(paths.marketplacesDir, marketplaceName);
  if (pathPresent(dir, 'entry', everywhere('destination'), 'confirmed') && !isEmptyDirectory(dir)) return;
  const verdict = registryEntryVerdict(known, installedFrom);
  if (!verdict.owned) throw new VatError(TREE_DEST_NOT_OWNED_CODE, `marketplace ${marketplaceName}: refusing to replace its known_marketplaces.json entry: ${verdict.reason}`);
}

/** Every plugin directory a replaced cache must not be: the new plugins', and those of every plugin that stays registered. */
function keptPluginDirs(opts: PackageInstallOptions, files: RegistryFiles, replaced: ReadonlySet<string>): string[] {
  const installing = opts.marketplaces.flatMap(({ marketplaceName, plugins }) => plugins.map(({ pluginName }) => ({ pluginName, marketplace: marketplaceName })));
  // Read-only: an ill-formed registered key only names a directory to keep, never one to remove.
  const staying = Object.keys(files.installed.plugins).filter((key) => !replaced.has(key)).flatMap((key) => {
    const halves = splitPluginKey(key);
    return halves === undefined ? [] : [halves];
  });
  return [...installing, ...staying].map(({ pluginName, marketplace }) => safePath.join(opts.paths.pluginsCacheDir, marketplace, pluginName));
}

/** Drop each replaced key's user-scope record from installed_plugins.json, and its settings.json entry (its marketplace stays: the package installs into it). */
function dropReplaced(files: RegistryFiles, keys: readonly string[]): void {
  const enabled = enabledPluginsOf(files.settings);
  for (const key of keys) {
    dropUserInstall(files, key);
    delete enabled[key];
  }
  files.settings['enabledPlugins'] = enabled;
}

/**
 * Plan a package install, with no side effect but reading the registry files.
 *
 * Every name is checked first (each becomes one directory under ~/.claude:
 * {@link requirePluginInstallNames}, {@link parsePluginKey}). The changes, in order:
 * - replace `marketplaces/<marketplace>/` whole with the caller's fill plus VAT's
 *   `.vat-marketplace` marker, so a plugin dropped from the package does not survive, and the
 *   marker lands exactly with the copy. What stands there is replaced only when it is a marketplace
 *   VAT installed from this very installer (its marker says so; a marker that names none, or — what
 *   every VAT before the marker left — no marker, only when known_marketplaces.json records this
 *   installer), an empty directory, or under `force`; anything else refuses the plan
 *   (`TREE_DEST_NOT_OWNED`), nothing changed — as does, with nothing standing there, a
 *   known_marketplaces.json entry another source registered;
 * - replace `cache/<marketplace>/<plugin>/<version>/` with each plugin's `cacheFill`;
 * - remove `cache/<marketplace>/<plugin>/` of each replaced key, KEPT where it is, or could not be
 *   ruled out to be, the same entry as a plugin directory the install writes or a registered plugin
 *   keeps (`Old` → `old` on a case-folding filesystem is one directory). A replaced plugin's
 *   marketplace directory goes with its marketplace's replace.
 * The registry edit drops each replaced key, then records each new plugin — so a replaced key the
 * package also installs stays registered, as the new install.
 *
 * @throws VatError `PLUGIN_KEY_INVALID` or `CLAUDE_USER_STATE_UNREADABLE`; a `destination` fault for a
 *   registry file the OS will not read; `TREE_DEST_NOT_OWNED` for a registry entry of another source
 *   with no directory. The refusal of a directory that IS there is the planner's (`planTreeChanges`).
 */
export function planPackageInstall(opts: PackageInstallOptions): PackageInstallPlan {
  const { marketplaces, version, source, paths } = opts;
  for (const { marketplaceName, plugins } of marketplaces) {
    for (const { pluginName } of plugins) requirePluginInstallNames({ marketplaceName, pluginName, version });
  }
  const replacedKeys = [...new Set(opts.replacedPluginKeys)];
  const replacedNames = replacedKeys.map((pluginKey) => ({ pluginKey, ...parsePluginKey(pluginKey) }));

  const installedFrom = installerIdentity(source);
  if (installedFrom === undefined) throw new VatError(PLUGIN_KEY_INVALID_CODE, 'The install names no package, repository or URL it comes from, so nothing could later show VAT installed it.');

  const files = readRegistryFiles(paths);
  // Taken now, before the edit below records the new keys and drops the replaced ones: the registry as it IS.
  const kept = keptPluginDirs(opts, files, new Set(replacedKeys));
  const keepIfSameAs = (): readonly string[] => kept;
  // Own keys only: a marketplace named `constructor` must not read `Object.prototype`.
  const knownBefore = new Map(Object.entries(files.known));
  if (!opts.force) {
    for (const { marketplaceName } of marketplaces) refuseForeignEntry(paths, marketplaceName, knownBefore.get(marketplaceName), installedFrom);
  }
  const ownershipOf = (marketplaceName: string): Ownership => {
    if (opts.force) return { kind: 'force' };
    return {
      kind: 'vat-made',
      recognise: (dest) => {
        if (isEmptyDirectory(dest)) return { owned: true };
        const verdict = marketplaceVerdict(dest, { kind: 'installer', installedFrom }, knownBefore.get(marketplaceName));
        return verdict.owned ? verdict : { owned: false, reason: `${verdict.reason}; it is left as it is` };
      },
    };
  };
  const trees: TreeChange[] = [
    ...marketplaces.map((marketplace) => marketplaceChange(paths, marketplace, ownershipOf(marketplace.marketplaceName), installedFrom)),
    ...marketplaces.flatMap(({ marketplaceName, plugins }) => plugins.map(({ pluginName, cacheFill }): TreeChange => ({
      op: 'replace',
      dest: pluginCacheDir(paths, { marketplaceName, pluginName, version }),
      ownership: VAT_STATE,
      fill: cacheFill,
      label: `cache of ${pluginName}@${marketplaceName}`,
    }))),
  ];
  const removals = replacedNames.map(({ pluginKey, pluginName, marketplace }): TreeChange => ({
    op: 'remove',
    dest: safePath.join(paths.pluginsCacheDir, marketplace, pluginName),
    ownership: VAT_STATE,
    keepIfSameAs,
    label: `cache of replaced ${pluginKey}`,
  }));

  dropReplaced(files, replacedKeys);
  const now = new Date().toISOString();
  for (const { marketplaceName, plugins } of marketplaces) {
    for (const { pluginName } of plugins) recordPluginInstall(files, paths, { marketplaceName, pluginName, version, source }, now);
  }
  const installed = marketplaces.flatMap(({ marketplaceName, plugins }) => plugins.map(({ pluginName }) => `${pluginName}@${marketplaceName}`));
  const action = `register ${installed.join(', ')}`;
  return {
    changes: [...trees, ...removals],
    // A package that registers nothing and drops nothing leaves the registry files as they are (absent ones absent).
    registry: installed.length === 0 && replacedKeys.length === 0 ? registryEdit(action, []) : registrationEdit(action, paths, files),
    replaced: replacedKeys.map((pluginKey, index) => ({ pluginKey, index: trees.length + index })),
  };
}

/** How {@link withPackageInstallPlan} runs. */
export interface PackageInstallRun {
  /** Only plan: `carryOut` changes nothing, so no other run is waited for. */
  readonly dryRun: boolean;
  /** How to wait for another install or uninstall. */
  readonly wait?: PluginStateLockWait;
}

/**
 * Plan a package install ({@link planPackageInstall}) and carry the plan out while no other VAT run
 * changes the plugins of that Claude folder ({@link withPluginStateLock}). The one way to a plan: it
 * is true only until the lock is let go, so `carryOut` applies it, registry edit included, before it settles.
 *
 * @param opts - What to install
 * @param run - Whether it is a dry run, and how to wait
 * @param carryOut - Applies the plan, or for a dry run describes it
 * @returns What `carryOut` returns
 * @throws What {@link planPackageInstall}, {@link withPluginStateLock} and `carryOut` throw
 */
export async function withPackageInstallPlan<T>(opts: PackageInstallOptions, run: PackageInstallRun, carryOut: (plan: PackageInstallPlan) => Promise<T>): Promise<T> {
  const planned = (): Promise<T> => carryOut(planPackageInstall(opts));
  return await (run.dryRun ? planned() : withPluginStateLock(opts.paths.claudeDir, planned, run.wait));
}
