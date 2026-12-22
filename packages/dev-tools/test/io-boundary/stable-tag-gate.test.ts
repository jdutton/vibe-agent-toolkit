/**
 * A stable version must be refused while any temporary I/O entry is left, and a prerelease never.
 */

import { describe, expect, it } from 'vitest';

import type { TemporaryEntries } from '../../src/io-boundary/entries.js';
import { ioBoundaryRefusal } from '../../src/io-boundary/stable-tag-gate.js';

const STABLE = '1.0.0';
const LEFT: TemporaryEntries = {
  'packages/cli/src/a.ts': ['process cwd', 'global fetch'],
  'packages/rag/src/b.ts': ['process cwd'],
  'packages/cli/src/c.ts': ['process cwd'],
};

function refusal(version: string, temporary: TemporaryEntries, releaseReadiness = true): string | undefined {
  return ioBoundaryRefusal({ version, releaseReadiness, temporary });
}

describe('ioBoundaryRefusal', () => {
  it('refuses a stable version while one entry is left, with the fix', () => {
    const text = refusal(STABLE, { 'packages/cli/src/a.ts': ['process cwd'] });
    expect(text).toContain(`v${STABLE} is a stable version`);
    expect(text).toContain('@vibe-agent-toolkit/utils/io');
    expect(text).toContain('release a prerelease instead');
  });

  it('names every package with an entry left, and how many it has', () => {
    expect(refusal(STABLE, LEFT)?.split('\n').filter((line) => line.startsWith('  - '))).toEqual(['  - cli: 3', '  - rag: 1']);
  });

  it('lets a stable version through once no entry is left', () => {
    expect(refusal(STABLE, {})).toBeUndefined();
  });

  it('lets a prerelease through whatever is left', () => {
    expect(refusal('1.0.0-rc.1', LEFT)).toBeUndefined();
  });

  it('gates nothing outside release readiness', () => {
    expect(refusal(STABLE, LEFT, false)).toBeUndefined();
  });
});
