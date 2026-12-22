/**
 * `bun run pre-release` refuses a stable version while any temporary I/O entry is left; a prerelease
 * is not gated.
 */

import { isPrereleaseVersion } from '../known-defects-gate.js';

import { countByPackage, type TemporaryEntries } from './entries.js';

/** Check 18's whole decision: why `version` may not be released, or undefined when it may. */
export function ioBoundaryRefusal(options: {
  version: string;
  releaseReadiness: boolean;
  temporary: TemporaryEntries;
}): string | undefined {
  const { version, releaseReadiness, temporary } = options;
  if (!releaseReadiness || isPrereleaseVersion(version)) return undefined;
  const left = [...countByPackage(temporary)];
  if (left.length === 0) return undefined;
  const list = left.map(([name, count]) => `  - ${name}: ${String(count)}`).join('\n');
  return `v${version} is a stable version, and these packages still have temporary I/O entries (package: count):\n${list}\n`
    + '  Move each use onto @vibe-agent-toolkit/utils/io, then delete its entry in\n'
    + '  packages/dev-tools/src/io-boundary/temporary-entries.generated.ts,\n'
    + '  or release a prerelease instead.';
}
