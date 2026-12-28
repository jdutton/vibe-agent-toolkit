/**
 * Helper functions for installing skills from various sources
 *
 * Supports:
 * - npm packages (npm:@scope/package)
 * - Local directories
 * - ZIP files
 * - npm postinstall hook
 */

import { basename, dirname } from 'node:path';

import { isLinkedStraightIn, type PluginStateLockWait } from '@vibe-agent-toolkit/claude-marketplace';
import { everywhere, type FsSide, safePath, withFsFault, withFsFaultSync } from '@vibe-agent-toolkit/utils';
import { ARCHIVE_LIMITS, extractArchive } from '@vibe-agent-toolkit/utils/archive';
import { canonicalPath, outside, readOperatorEnv, readTextContent, pathPresent } from '@vibe-agent-toolkit/utils/io';
import { z } from 'zod';

import { CommandRefusalError } from '../../../utils/command-refusal.js';
import { requireInputPath } from '../../../utils/project-root-policy.js';

import { packNpmPackage } from './npm-pack.js';


/** Say so when another install or uninstall of plugins holds this one up. */
export function announcedWait(logger: { info: (message: string) => void }): PluginStateLockWait {
  return { onWait: () => logger.info('   Waiting for another install or uninstall of Claude Code plugins to finish...') };
}

export type SkillSource = 'npm' | 'local' | 'zip' | 'tgz' | 'npm-postinstall' | 'dev';

/**
 * `package.json` `vat.replaces`: what an install removes once the package is in
 * place. Strict, because every entry becomes an uninstall or an `rm -rf` — a
 * string where the array belongs was walked letter by letter, each letter
 * uninstalled or removed as a name.
 */
const PackageJsonVatReplacesSchema = z.strictObject({
  /** Old plugin names (without marketplace) this package used to publish under */
  plugins: z.array(z.string()).optional(),
  /** Old skill names previously installed to ~/.claude/skills/<name> (legacy flat location) */
  flatSkills: z.array(z.string()).optional(),
});

/** Every name once: a list that names one skill twice plans two changes over one directory. */
const hasNoDuplicate = (names: readonly string[]): boolean => new Set(names).size === names.length;

/**
 * Everything an install reads from a package's `package.json`, as ONE schema: `name`, `version`,
 * `vat.skills` and `vat.replaces`. Each becomes a path, a registry key or a list the install walks,
 * so a wrong type is refused here — the package is the input (`INPUT_UNREADABLE`) — and never met
 * later as a `TypeError` or as a string walked letter by letter.
 *
 * Passthrough at both levels, on purpose: `package.json` is npm's file (every other top-level key is
 * npm's or another tool's), and `vat` carries keys other verbs own (`vat.version`, the tolerated
 * `vat.type`, `vat.pureJs`), which an install does not read and must not refuse.
 */
const PackageJsonForInstallSchema = z.looseObject({
  name: z.string().min(1),
  version: z.string().optional(),
  vat: z.looseObject({
    skills: z.array(z.string()).refine(hasNoDuplicate, 'names a skill more than once').optional(),
    replaces: PackageJsonVatReplacesSchema.optional(),
  }).optional(),
});

type PackageJsonForInstall = z.infer<typeof PackageJsonForInstallSchema>;

export type PackageJsonVat = NonNullable<PackageJsonForInstall['vat']>;

/** A package's `package.json`, as far as an install reads it. `version` is absent for a package that declares none. */
export interface PackageJson {
  name: string;
  version?: string | undefined;
  vat?: PackageJsonVat | undefined;
}

/** What an install source looks like, for a refusal of one that is not. */
const SOURCE_FORMS_HINT = 'Expected: npm:package-name, /path/to/dir, /path/to/file.zip, or /path/to/file.tgz';

/**
 * Detect source type from user input
 */
export function detectSource(input: string): SkillSource {
  // Special flag for npm postinstall hook
  if (input === '--npm-postinstall') {
    return 'npm-postinstall';
  }

  // npm package with explicit prefix
  if (input.startsWith('npm:')) {
    return 'npm';
  }

  // ZIP file (explicit extension)
  if (input.endsWith('.zip')) {
    return 'zip';
  }

  // npm tarball (explicit extension)
  if (input.endsWith('.tgz') || input.endsWith('.tar.gz')) {
    return 'tgz';
  }

  // Check filesystem: a path naming nothing is the invocation's mistake, one the OS refuses the input's.
  const absolutePath = safePath.resolve(input);
  // A bare word that names nothing is most often a source typed wrong: say what a source looks like.
  const stat = requireInputPath(absolutePath, absolutePath, { origin: 'argument', message: `Path does not exist: ${absolutePath}\n${SOURCE_FORMS_HINT}` }, everywhere('source'));

  if (stat.isDirectory()) {
    return 'local';
  }

  if (stat.isFile()) {
    return 'zip';
  }

  throw new CommandRefusalError('USAGE_INVALID', `Cannot detect source type for: ${input}\n${SOURCE_FORMS_HINT}`);
}

/**
 * Read `dir/package.json` as an install reads it ({@link PackageJsonForInstallSchema}). The package
 * is the input, so everything wrong with what it HOLDS is the input's refusal (`INPUT_UNREADABLE`),
 * nothing changed: no `package.json` at all (naming `packageLabel`, since for an archive `dir` is
 * VAT's staging and names nothing the user has), not JSON, or a field of the wrong shape (naming
 * it). A read the OS refuses is refused on `from.side`, wherever a link of the package's led it.
 *
 * @param dir - The package directory
 * @param from - The side `dir` is on (the operator's tree, or VAT's staging of an archive or a
 *   download), and what the user named as the package: the directory, the archive, or the npm spec
 */
export async function readPackageJson(dir: string, from: { readonly side: FsSide; readonly label: string }): Promise<PackageJson> {
  const packageJsonPath = safePath.join(dir, 'package.json');
  // Asked first, and believed only when the directory's listing agrees: a package with no
  // package.json is the input's shape, never "VAT's scratch space vanished".
  if (!pathPresent(packageJsonPath, { follow: dir }, everywhere(from.side), 'confirmed')) {
    throw new CommandRefusalError('INPUT_UNREADABLE', `${from.label} holds no package.json, so it is not a package VAT can install; nothing was changed.`);
  }
  const { text } = await withFsFault({ side: from.side, origin: 'content', action: 'read package.json', path: packageJsonPath }, () => readTextContent(packageJsonPath));
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    throw new CommandRefusalError('INPUT_UNREADABLE', `${packageJsonPath} is not valid JSON: ${String(error)}`, { cause: error });
  }
  const result = PackageJsonForInstallSchema.safeParse(parsed);
  if (result.success) return result.data;
  const problems = result.error.issues.map((issue) => `${issue.path.map(String).join('.') || 'the document'}: ${issue.message}`).join('; ');
  // By its own name where it has one: the label is the path the user typed, the name what they know it as.
  const declared: unknown = (parsed as { name?: unknown } | null)?.name;
  const named = typeof declared === 'string' && declared !== '' ? `Package ${declared}` : from.label;
  throw new CommandRefusalError(
    'INPUT_UNREADABLE',
    `${named} cannot be installed, nothing was changed: ${packageJsonPath} — ${problems}. ` +
      'An install reads name (a string), version (a string), vat.skills (string[], each skill once) and vat.replaces ({ plugins?: string[], flatSkills?: string[] }).',
  );
}

/**
 * Read package.json and extract vat field
 */
export async function readPackageJsonVatMetadata(
  dir: string,
  from: { readonly side: FsSide; readonly label: string },
): Promise<{ packageJson: PackageJson; skills: string[] }> {
  const packageJson = await readPackageJson(dir, from);

  if (!packageJson.vat?.skills || packageJson.vat.skills.length === 0) {
    throw new CommandRefusalError(
      'INPUT_UNREADABLE',
      `No skills found in package.json vat.skills field.\n` +
        `Package: ${packageJson.name}\n` +
        `Expected vat.skills array with at least one skill.`
    );
  }

  return {
    packageJson,
    skills: packageJson.vat.skills,
  };
}

/**
 * Download an npm package into `tempDir` and extract it there, through the one archive
 * primitive: a tarball holding an entry VAT does not extract (a link, a name outside the
 * archive) refuses the whole package, never installs without it.
 *
 * @param packageName - The npm spec, with or without its `npm:` prefix
 * @param tempDir - VAT's own staging directory: the tarball is downloaded into it and extracted beside it
 * @returns The extracted package directory
 * @throws CommandRefusalError `EXTERNAL_API_FAILED` when `npm pack` fails or hands over no package;
 *   ArchiveRefusedError (`INPUT_UNREADABLE`) for a tarball VAT will not extract; FsFaultError
 *   side `environment` when the staging cannot be read or written
 */
export async function downloadNpmPackage(packageName: string, tempDir: string): Promise<string> {
  const actualPackageName = packageName.startsWith('npm:') ? packageName.slice(4) : packageName;
  const tarballPath = packNpmPackage(actualPackageName, tempDir);

  // Into its own directory, never beside the tarball: an entry named like the download would land on it.
  const extracted = safePath.join(tempDir, 'extracted');
  await withFsFault({ side: 'environment', action: 'create the staging directory', path: extracted }, () => outside.mkdir('vatState', extracted));
  // VAT downloaded this tarball into its own staging: a read of it the OS refuses is the environment's.
  await extractArchive({ file: tarballPath, side: 'environment' }, extracted, { format: 'tar', limits: ARCHIVE_LIMITS });

  // npm pack tarballs hold everything under package/.
  const packageDir = safePath.join(extracted, 'package');
  if (!pathPresent(packageDir, { follow: tempDir }, everywhere('environment'), 'confirmed')) {
    throw new CommandRefusalError('EXTERNAL_API_FAILED', 'npm tarball extracted but package/ directory not found');
  }
  return packageDir;
}

/**
 * Validate npm postinstall environment
 * Returns true if running in global install context (but not during npm link)
 */
export function isGlobalNpmInstall(): boolean {
  // npm tells a hook of `-g` by the first setting and of `--location=global` by the second alone.
  // Found in any casing: npm sets the names lowercase, and Windows may hand a child the uppercase one.
  const isGlobal = readOperatorEnv('npm_config_global', 'npmConfig') === 'true'
    || readOperatorEnv('npm_config_location', 'npmConfig') === 'global';

  // Check if running as postinstall script
  const isPostinstall = readOperatorEnv('npm_lifecycle_event', 'npmConfig') === 'postinstall';

  // Check npm command to distinguish between:
  // - npm install -g → npm_command === 'install' → Run postinstall ✅
  // - npm link → npm_command === 'link' → Skip postinstall ✅
  // This prevents npm link from corrupting npm's internal state
  const isInstallCommand = readOperatorEnv('npm_command', 'npmConfig') === 'install';

  return isGlobal && isPostinstall && isInstallCommand;
}

/** The one package whose plugin comes with another: installing the toolkit is asking for its plugin. */
const TOOLKIT_PACKAGE = 'vibe-agent-toolkit';
const TOOLKIT_PLUGIN_PACKAGE = '@vibe-agent-toolkit/vat-development-agents';

/** The global `node_modules` of an npm `prefix`: the first on POSIX, the second on Windows. */
const globalModules = (prefix: string): string[] => [safePath.join(prefix, 'lib', 'node_modules'), safePath.join(prefix, 'node_modules')];

/**
 * Whether `directory` is a package's own folder straight in `modules`, or in a scope's folder there.
 * npm puts nothing but what the user named there, under its alias when it was given one.
 */
export function isStraightIn(modules: string, directory: string): boolean {
  const holder = dirname(directory);
  return holder === modules || (basename(holder).startsWith('@') && dirname(holder) === modules);
}

/**
 * Every directory npm gives `name` when the user asked for it with `npm install -g`: straight in the
 * global `node_modules`, or a link there to a directory the user gave. A dependency lies inside the package that brought it.
 */
export function placesOfUserInstall(prefix: string, name: string): string[] {
  const brought = name === TOOLKIT_PLUGIN_PACKAGE ? [safePath.join(TOOLKIT_PACKAGE, 'node_modules', name)] : [];
  return globalModules(prefix).flatMap((modules) => [name, ...brought].map((place) => safePath.join(modules, place)));
}

/** The package whose lifecycle script this is: npm and pnpm name it, bun leaves it to its `package.json`. */
export async function hookPackageName(packageDir: string): Promise<string> {
  const told = readOperatorEnv('npm_package_name', 'npmConfig') ?? '';
  return told === '' ? (await readPackageJson(packageDir, { side: 'source', label: packageDir })).name : told;
}

/**
 * Whether the user asked npm for the package at `packageDir`, whose hook this is, rather than for one
 * that depends on it. npm says so nowhere, so its place tells; no place (pnpm, bun) is `false`.
 *
 * @throws FsFaultError on the source when the OS refuses to say where the package is
 */
export async function isUserInstall(packageDir: string): Promise<boolean> {
  const prefix = readOperatorEnv('npm_config_global_prefix', 'npmConfig');
  if (!isGlobalNpmInstall() || prefix === undefined) return false;
  const name = await hookPackageName(packageDir);
  return withFsFaultSync({ side: 'source', action: 'locate the package npm is installing', path: packageDir }, () => {
    const own = canonicalPath(packageDir, packageDir);
    return globalModules(prefix).some((modules) => isStraightIn(canonicalPath(modules, prefix), own))
      || placesOfUserInstall(prefix, name).some((place) => canonicalPath(place, prefix) === own)
      || globalModules(prefix).some((modules) => isLinkedStraightIn(modules, own, prefix));
  });
}
