/**
 * A stable version must be refused while any package may still do its own I/O, and a prerelease
 * never. A table that proves nothing (missing, empty, or holding a non-count) refuses too.
 */

import { describe, expect, it } from 'vitest';

import type { Ceilings } from '../../src/io-boundary/entries.js';
import { ioBoundaryRefusal } from '../../src/io-boundary/stable-tag-gate.js';

const STABLE = '1.0.0';

function refusal(version: string, ceilings: Ceilings | undefined, releaseReadiness = true): string | undefined {
  return ioBoundaryRefusal({ version, releaseReadiness, ceilings });
}

describe('ioBoundaryRefusal', () => {
  it('refuses a stable version while one ceiling is above 0, with the package, its count and the fix', () => {
    const text = refusal(STABLE, { cli: 1 });
    expect(text).toContain(`v${STABLE} is a stable version`);
    expect(text).toContain('  - cli: 1');
    expect(text).toContain('@vibe-agent-toolkit/utils/io');
    expect(text).toContain('release a prerelease instead');
  });

  it('names every package above 0 and none at 0', () => {
    const listed = refusal(STABLE, { cli: 102, schema: 0, rag: 7 })?.split('\n').filter((line) => line.startsWith('  - '));
    expect(listed).toEqual(['  - cli: 102', '  - rag: 7']);
  });

  it.each([['missing', undefined], ['empty', {}]])('refuses a stable version when the ceilings table is %s', (_name, ceilings) => {
    expect(refusal(STABLE, ceilings)).toMatch(/no ceilings/);
  });

  it('refuses a ceiling that is not a count, which no comparison with 0 would catch', () => {
    expect(refusal(STABLE, { cli: Number.NaN })).toContain('  - cli: NaN');
  });

  it('lets a stable version through once every ceiling is 0', () => {
    expect(refusal(STABLE, { cli: 0, rag: 0 })).toBeUndefined();
  });

  it.each([['above 0', { cli: 1 }], ['empty', {}], ['missing', undefined]])('lets a prerelease through with ceilings %s', (_name, ceilings) => {
    expect(refusal('1.0.0-rc.1', ceilings)).toBeUndefined();
  });

  it('gates nothing outside release readiness', () => {
    expect(refusal(STABLE, { cli: 1 }, false)).toBeUndefined();
  });
});
