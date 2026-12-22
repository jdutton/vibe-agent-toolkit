/**
 * The one note every facet a worker thread moves carries when two rows ran different numbers of them.
 */

import { describe, expect, it } from 'vitest';

import { threadCaveat } from '../src/harness/facet-compare.js';

describe('threadCaveat', () => {
  it.each([
    { what: 'every repeat of both sides ran the same number', before: [1, 1], after: [1, 1, 1] },
    { what: 'a side counted nothing, which is not a count of zero', before: [], after: [4, 4] },
  ])('says nothing when $what', ({ before, after }) => {
    expect(threadCaveat(before, after)).toBeNull();
  });

  it.each([
    { what: 'the sides differ', before: [1, 1], after: [4, 4], counts: 'baseline 1, compared side 4' },
    { what: "one side's repeats differ", before: [1, 1], after: [1, 4], counts: 'baseline 1, compared side 1/4' },
    { what: "both sides' repeats differ alike", before: [1, 4], after: [1, 4], counts: 'baseline 1/4, compared side 1/4' },
  ])('names both counts, and the width to pin, when $what', ({ before, after, counts }) => {
    const caveat = threadCaveat(before, after);

    expect(caveat).toContain(counts);
    expect(caveat).toContain('`--env VAT_PARSE_POOL_SIZE=1` on both sides');
  });
});
