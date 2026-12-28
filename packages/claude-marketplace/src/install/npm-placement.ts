/**
 * Whether the user asked npm for a package, or npm brought it as a dependency. npm tells a package's
 * hook neither, so where npm put the package tells: every rule about that place is here.
 */

import type { Dirent } from 'node:fs';
import { basename, dirname } from 'node:path';

import { classifyFsFault, isFsFaultError, isPathAbsentError, safePath, withFsFaultSync } from '@vibe-agent-toolkit/utils';
import { canonicalPath, outside } from '@vibe-agent-toolkit/utils/io';

/** The one package whose plugin comes with another: installing the toolkit is asking for its plugin. */
const TOOLKIT_PACKAGE = 'vibe-agent-toolkit';
const TOOLKIT_PLUGIN_PACKAGE = '@vibe-agent-toolkit/vat-development-agents';

/** The global `node_modules` of an npm `prefix`: the first on POSIX, the second on Windows. */
const globalModules = (prefix: string): string[] => [safePath.join(prefix, 'lib', 'node_modules'), safePath.join(prefix, 'node_modules')];

/**
 * Whether `directory` is a package's own folder straight in `modules`, or in a scope's folder there.
 * npm puts nothing but what the user named there, under its alias when it was given one.
 */
function isStraightIn(modules: string, directory: string): boolean {
  const holder = dirname(directory);
  return holder === modules || (basename(holder).startsWith('@') && dirname(holder) === modules);
}

/** The real path of what `link` leads to, `undefined` when the OS will not follow it: it then leads to no package whose hook runs. */
function linkedDirectory(link: string, prefix: string): string | undefined {
  try {
    return canonicalPath(link, prefix);
  } catch (error) {
    if (!isFsFaultError(classifyFsFault(error, { side: 'source', action: 'follow the link', path: link }))) throw error;
    return undefined;
  }
}

/**
 * Whether a link straight in `modules`, or in a scope's folder there, leads to the package at `own`. npm
 * links a directory the user gave under the name it was asked for, which an alias makes another than the package's.
 *
 * @param modules - A global `node_modules`
 * @param own - The package's real path
 * @param prefix - The npm prefix that holds `modules`
 */
function isLinkedStraightIn(modules: string, own: string, prefix: string): boolean {
  const entriesOf = (directory: string): Dirent[] => {
    try {
      return outside.readdirSync('packageResolution', directory, { withFileTypes: true });
    } catch (error) {
      if (isPathAbsentError(error)) return [];
      throw error;
    }
  };
  const leadsHere = (directory: string, entry: Dirent): boolean =>
    entry.isSymbolicLink() && linkedDirectory(safePath.join(directory, entry.name), prefix) === own;
  return entriesOf(modules).some((entry) => {
    if (!entry.isDirectory() || !entry.name.startsWith('@')) return leadsHere(modules, entry);
    const scope = safePath.join(modules, entry.name);
    return entriesOf(scope).some((scoped) => leadsHere(scope, scoped));
  });
}

/** A package whose install hook runs. */
interface HookedPackage {
  /** npm's global prefix. */
  readonly prefix: string;
  readonly name: string;
  /** Where the package is. */
  readonly directory: string;
}

/**
 * Whether the user asked `npm install -g` for the package, by any name, rather than for one that
 * depends on it. A dependency lies inside the package that brought it.
 *
 * @throws FsFaultError on the source when the OS refuses to say where the package is
 */
export function isAskedOfNpm({ prefix, name, directory }: HookedPackage): boolean {
  return withFsFaultSync({ side: 'source', action: 'locate the package npm is installing', path: directory }, () => {
    const own = canonicalPath(directory, directory);
    return globalModules(prefix).some((modules) =>
      isStraightIn(canonicalPath(modules, prefix), own)
      || (name === TOOLKIT_PLUGIN_PACKAGE && canonicalPath(safePath.join(modules, TOOLKIT_PACKAGE, 'node_modules', name), prefix) === own)
      || isLinkedStraightIn(modules, own, prefix));
  });
}
