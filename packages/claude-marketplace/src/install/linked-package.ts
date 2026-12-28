import type { Dirent } from 'node:fs';

import { classifyFsFault, isFsFaultError, isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { canonicalPath, outside } from '@vibe-agent-toolkit/utils/io';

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
export function isLinkedStraightIn(modules: string, own: string, prefix: string): boolean {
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
