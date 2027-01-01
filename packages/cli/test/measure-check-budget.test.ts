/** The bound a killed case runs under, on a machine of any speed. */
import { DEFAULT_PARSE_LIMITS } from '@vibe-agent-toolkit/resources';
import { describe, expect, it } from 'vitest';

import { budgetFor } from './system/test-helpers/measure-check-budget.js';

const LIMIT_SECONDS = DEFAULT_PARSE_LIMITS.timeMs / 1000;

describe('budgetFor', () => {
  it('gives a fast machine the same bound with a rival limit as without', () => {
    expect([budgetFor(900, 'timeMs'), budgetFor(2000, 'timeMs')]).toEqual([budgetFor(900, undefined), budgetFor(2000, undefined)]);
  });

  it('lands well before a rival limit on a slow machine, and still clears the run it measured', () => {
    const baselineMs = DEFAULT_PARSE_LIMITS.timeMs * 0.4;
    // Without the rival, this machine's bound is past the limit: the race.
    expect(budgetFor(baselineMs, undefined)).toBeGreaterThan(LIMIT_SECONDS);

    expect(budgetFor(baselineMs, 'timeMs')).toBeLessThanOrEqual(LIMIT_SECONDS / 2);
    expect(budgetFor(baselineMs, 'timeMs')).toBeGreaterThan(baselineMs / 1000);
  });

  it('refuses, saying why, when no bound could do both', () => {
    expect(() => budgetFor(DEFAULT_PARSE_LIMITS.timeMs / 2, 'timeMs')).toThrow(/too slow for this case: one complete run took 15000 ms.*timeMs limit of 30000 ms/);
  });
});
