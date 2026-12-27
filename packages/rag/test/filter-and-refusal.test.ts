/** The two seams every RAG provider goes through: a filter that names nothing, and a batch refused part way. */

import { VatError } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { IndexBatchRefusedError, partialIndexResultOf } from '../src/index-refusal.js';
import type { IndexResult } from '../src/interfaces/index.js';
import { assertFiltersProducedConditions } from '../src/query-support.js';

describe('a filter that produced no condition', () => {
  it('is refused, naming each filter that was asked for and no other', () => {
    expect(() => assertFiltersProducedConditions({ resourceId: 'r', metadata: { tags: undefined }, type: undefined, other: {} }, 0)).toThrow(
      'RAG filter produced no condition: `filters.resourceId`, `filters.metadata` was supplied',
    );
  });

  it.each([
    ['nothing was asked for', {}, 0],
    ['only an empty or undefined value was given', { metadata: {}, type: undefined }, 0],
    ['one condition came of it', { type: 'x' }, 1],
  ])('is no refusal when %s', (_when, filters, conditions) => {
    expect(() => assertFiltersProducedConditions(filters, conditions)).not.toThrow();
  });
});

describe('a batch the store refused', () => {
  const partial = { resourcesIndexed: 2 } as unknown as IndexResult;

  it('keeps the store\'s code and what was indexed before it', () => {
    const refusal = new VatError('STORE_FULL', 'no room');
    const error = new IndexBatchRefusedError(refusal, partial);
    expect(error).toMatchObject({ code: 'STORE_FULL', message: 'no room', cause: refusal });
    expect(partialIndexResultOf(error)).toBe(partial);
  });

  it('is told from any other error, one that merely has a field of that name included', () => {
    expect(partialIndexResultOf(new VatError('STORE_FULL', 'no room'))).toBeUndefined();
    expect(partialIndexResultOf(Object.assign(new Error('x'), { partial }))).toBeUndefined();
  });
});
