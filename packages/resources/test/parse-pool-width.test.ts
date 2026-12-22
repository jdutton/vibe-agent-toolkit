/**
 * How many threads a remaining workload pays for, as a pure function of what this run's own parses
 * cost, the bytes left and the pool's bound. Every cost here is stated, never measured, so no case
 * depends on the machine it runs on.
 */

import { describe, expect, it } from 'vitest';

import { affordableWidth, type ParseBytes, type ParseCosts } from '../src/parse-pool-width.js';

const MEGABYTE = 1_048_576;

/** The pool's bound in every case that does not vary it. */
const CEILING = 4;

/** What a run observed: one megabyte of each named kind, at this many milliseconds. */
function costOf(msPerMegabyte: { markdown?: number; html?: number }): ParseCosts {
  const cost = (ms: number | undefined): ParseCosts['html'] => (ms === undefined ? { bytes: 0, ms: 0 } : { bytes: MEGABYTE, ms });
  return { markdown: cost(msPerMegabyte.markdown), html: cost(msPerMegabyte.html) };
}

/** Bytes left to parse, in megabytes. */
function left(megabytes: Partial<ParseBytes>): ParseBytes {
  return { markdown: (megabytes.markdown ?? 0) * MEGABYTE, html: (megabytes.html ?? 0) * MEGABYTE };
}

describe('affordableWidth', () => {
  it('follows the observed cost: the same bytes pay for more threads where parsing is dearer', () => {
    const remaining = left({ markdown: 4 });

    expect(affordableWidth(remaining, costOf({ markdown: 370 }), CEILING)).toBe(1);
    expect(affordableWidth(remaining, costOf({ markdown: 500 }), CEILING)).toBe(2);
    expect(affordableWidth(remaining, costOf({ markdown: 824 }), CEILING)).toBe(3);
  });

  it('follows the bytes left: a short tail pays for one thread at any width of pool', () => {
    const observed = costOf({ markdown: 500 });

    expect(affordableWidth(left({ markdown: 3.9 }), observed, CEILING)).toBe(1);
    expect(affordableWidth(left({ markdown: 4 }), observed, CEILING)).toBe(2);
    expect(affordableWidth(left({}), observed, CEILING)).toBe(1);
  });

  it('never passes the bound, whatever the work left is worth', () => {
    const observed = costOf({ markdown: 500 });

    expect(affordableWidth(left({ markdown: 10_000 }), observed, CEILING)).toBe(CEILING);
    expect(affordableWidth(left({ markdown: 10_000 }), observed, 1)).toBe(1);
  });

  it('prices each kind at its own cost, and adds them', () => {
    const observed = costOf({ markdown: 500, html: 50 });

    expect(affordableWidth(left({ html: 4 }), observed, CEILING)).toBe(1);
    expect(affordableWidth(left({ markdown: 2, html: 20 }), observed, CEILING)).toBe(2);
  });

  it('prices a kind nothing has parsed at nothing', () => {
    expect(affordableWidth(left({ html: 10_000 }), costOf({ markdown: 500 }), CEILING)).toBe(1);
    expect(affordableWidth(left({ markdown: 10_000 }), costOf({}), CEILING)).toBe(1);
  });
});
