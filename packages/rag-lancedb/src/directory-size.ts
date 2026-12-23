/**
 * Byte count of a directory tree, for `getStats().dbSizeBytes`.
 */

import type { Stats } from 'node:fs';

import { isPathAbsentError, safePath } from '@vibe-agent-toolkit/utils';
import { outside, requireFollowedStatSync } from '@vibe-agent-toolkit/utils/io';

/**
 * Total size of every file under `dirPath`, recursively.
 *
 * Absence is the one tolerated failure: a directory that is not there has no
 * bytes, and a file that vanished between the listing and its `stat` (LanceDB
 * compacts and rewrites fragments) is simply not counted. A listing or stat
 * the OS REFUSES throws — "0 bytes" is the answer a reader trusts least at
 * exactly the moment it is most wrong.
 *
 * @param dirPath - Directory to measure (VAT's own database directory, the tree its links are read within)
 * @returns Total size in bytes
 */
export function getDirectorySize(dirPath: string): number {
  return sizeBeneath(dirPath, dirPath);
}

/** {@link getDirectorySize} of `dirPath`, its links followed only once their chain beneath `within` is read. */
function sizeBeneath(dirPath: string, within: string): number {
  let items: string[];
  try {
    items = outside.readdirSync('operatorPath', dirPath);
  } catch (error) {
    if (isPathAbsentError(error)) return 0;
    throw error;
  }

  let totalSize = 0;
  for (const item of items) {
    const itemPath = safePath.join(dirPath, item);
    let stats: Stats;
    try {
      stats = requireFollowedStatSync(itemPath, within);
    } catch (error) {
      if (isPathAbsentError(error)) continue;
      throw error;
    }
    totalSize += stats.isDirectory() ? sizeBeneath(itemPath, within) : stats.size;
  }
  return totalSize;
}
