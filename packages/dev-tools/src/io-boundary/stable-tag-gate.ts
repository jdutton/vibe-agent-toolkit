/**
 * `bun run pre-release` refuses a stable version while any package's ceiling of temporary I/O
 * entries is above 0; a prerelease is not gated.
 */

import { isPrereleaseVersion } from '../known-defects-gate.js';

import type { Ceilings } from './entries.js';

const CEILINGS_FILE = 'packages/dev-tools/src/io-boundary/temporary-entries.generated.ts';

/**
 * Check 18's whole decision: why `version` may not be released, or undefined when it may.
 * A missing or empty table refuses, because it says nothing about what has moved.
 */
export function ioBoundaryRefusal(options: {
  version: string;
  releaseReadiness: boolean;
  ceilings: Ceilings | undefined;
}): string | undefined {
  const { version, releaseReadiness, ceilings } = options;
  if (!releaseReadiness || isPrereleaseVersion(version)) return undefined;
  const rows = Object.entries(ceilings ?? {});
  if (rows.length === 0) {
    return `v${version} is a stable version, and ${CEILINGS_FILE} has no ceilings, so nothing shows the I/O has moved.\n`
      + '  Restore the table, or release a prerelease instead.';
  }
  // Not `> 0`: a value that is no count (NaN) must refuse too.
  const unfinished = rows.filter(([, count]) => count !== 0);
  if (unfinished.length === 0) return undefined;
  const list = unfinished.map(([name, count]) => `  - ${name}: ${String(count)}`).join('\n');
  return `v${version} is a stable version, and these packages still have temporary I/O entries (package: count):\n${list}\n`
    + `  Move each use onto @vibe-agent-toolkit/utils/io, then delete its entry and lower the ceiling in\n  ${CEILINGS_FILE},\n`
    + '  or release a prerelease instead.';
}
