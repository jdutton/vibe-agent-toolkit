/**
 * How many threads a remaining workload pays for, as a pure function of what this run's own parses
 * cost, the documents left, the width reached and the pool's bound. Every cost here is stated, never
 * measured, so no case depends on the machine it runs on.
 */

import { describe, expect, it } from 'vitest';

import { affordableWidth, observeParse, type ParsableRemainder, type ParseCost, type ParseCosts, unparsedCosts } from '../src/parse-pool-width.js';

/** The pool's bound in every case that does not vary it. */
const CEILING = 4;

/** What a thread took to load its parser, in every case that does not vary it. */
const LOAD_MS = 700;

/** A cost observed from one parse at this many milliseconds. */
function costing(ms: number, loadMs = LOAD_MS): ParseCost {
  return { documents: 1, ms, loadMs };
}

/** What a run observed, naming only the kinds it parsed. */
function observed(costs: Partial<ParseCosts>): ParseCosts {
  return { ...unparsedCosts(), ...costs };
}

/** Documents left to parse, naming only the kinds there are. */
function left(counts: Partial<ParsableRemainder>): ParsableRemainder {
  return { markdown: 0, html: 0, ...counts };
}

/** The width 100 markdown documents pay for at this many milliseconds each, from a width of `width`. */
function widthFor(msPerDocument: number, width = 1, loadMs = LOAD_MS): number {
  return affordableWidth(left({ markdown: 100 }), observed({ markdown: costing(msPerDocument, loadMs) }), { width, ceiling: CEILING });
}

describe('affordableWidth', () => {
  it('follows the observed cost: the same documents pay for more threads where parsing is dearer', () => {
    expect(widthFor(19)).toBe(1);
    expect(widthFor(20)).toBe(2);
    expect(widthFor(29)).toBe(3);
    expect(widthFor(39)).toBe(4);
  });

  it('follows the documents left: a short tail pays for one thread at any width of pool', () => {
    const costs = observed({ markdown: costing(20) });
    const from = { width: 1, ceiling: CEILING };

    expect(affordableWidth(left({ markdown: 90 }), costs, from)).toBe(1);
    expect(affordableWidth(left({ markdown: 100 }), costs, from)).toBe(2);
    expect(affordableWidth(left({}), costs, from)).toBe(1);
  });

  it('prices a thread added to a wider pool higher: each saves less than the one before it', () => {
    // 3,000 ms of parses pays for a third thread beside the second, never for a third after it.
    expect(widthFor(30, 1)).toBe(3);
    expect(widthFor(30, 2)).toBe(2);
    expect(widthFor(57, 2)).toBe(2);
    expect(widthFor(58, 2)).toBe(3);
    expect(widthFor(115, 3)).toBe(3);
    expect(widthFor(116, 3)).toBe(4);
  });

  it('goes up several threads at once when the work left pays for the whole step', () => {
    expect(widthFor(80, 2)).toBe(4);
  });

  it('charges the load the threads of this run took: a machine slow at both keeps its width', () => {
    expect(widthFor(20, 1, LOAD_MS)).toBe(2);
    expect(widthFor(20, 1, 2 * LOAD_MS)).toBe(1);
    expect(widthFor(40, 1, 2 * LOAD_MS)).toBe(2);
  });

  it('never passes the bound, and never narrows', () => {
    expect(widthFor(1_000_000)).toBe(CEILING);
    expect(affordableWidth(left({ markdown: 1_000_000 }), observed({ markdown: costing(20) }), { width: 1, ceiling: 1 })).toBe(1);
    expect(widthFor(0.001, 3)).toBe(3);
  });

  it('prices each kind at its own cost, and adds them', () => {
    const costs = observed({ markdown: costing(20), html: costing(2) });
    const from = { width: 1, ceiling: CEILING };

    expect(affordableWidth(left({ html: 100 }), costs, from)).toBe(1);
    expect(affordableWidth(left({ markdown: 50, html: 500 }), costs, from)).toBe(2);
  });

  it('prices a kind nothing has parsed at nothing', () => {
    const from = { width: 1, ceiling: CEILING };

    expect(affordableWidth(left({ html: 1_000_000 }), observed({ markdown: costing(20) }), from)).toBe(1);
    expect(affordableWidth(left({ markdown: 1_000_000 }), unparsedCosts(), from)).toBe(1);
  });
});

/** The mean cost a run holds after these parses, in order. */
function meanAfter(...runs: readonly { documents: number; ms: number }[]): number {
  const cost: ParseCost = { documents: 0, ms: 0, loadMs: LOAD_MS };
  for (const { documents, ms } of runs) {
    for (let index = 0; index < documents; index += 1) observeParse(cost, ms);
  }
  return cost.ms / cost.documents;
}

describe('observeParse', () => {
  it('holds the mean cost of a document, whatever number were parsed', () => {
    expect(meanAfter({ documents: 1, ms: 20 })).toBeCloseTo(20);
    expect(meanAfter({ documents: 1000, ms: 20 })).toBeCloseTo(20);
    expect(meanAfter({ documents: 1, ms: 10 }, { documents: 1, ms: 30 })).toBeCloseTo(20, 0);
  });

  it('follows the documents parsed lately, however many cheap ones came first', () => {
    const late = { documents: 128, ms: 20 };

    expect(meanAfter({ documents: 500, ms: 0 }, late)).toBeGreaterThan(10);
    // The same number of cheap ones ten times over moves it no further.
    expect(meanAfter({ documents: 5000, ms: 0 }, late)).toBeCloseTo(meanAfter({ documents: 500, ms: 0 }, late), 0);
  });
});
