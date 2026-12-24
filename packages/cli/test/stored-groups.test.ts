/**
 * `unchangedRowsRefiled` (`helpers/stored-groups.ts`): the rows a write inserts beyond those that
 * changed, by content. The work counter seeds add it to the changed rows they pin, so it must count
 * a shared group's unchanged rows and never excuse a group the store should have reused.
 */

import { describe, expect, it } from 'vitest';

import { unchangedRowsRefiled } from './helpers/stored-groups.js';

describe('unchangedRowsRefiled', () => {
  it.each([
    ['a changed row alone in its group', [['a'], ['b']], [['a'], ['b'], ['b2']], 0],
    ['a changed row sharing its group with two others', [['a', 'b', 'c'], ['d']], [['a', 'b', 'c'], ['d'], ['a', 'b2', 'c']], 2],
    ['a removed row that shared its group', [['a', 'b']], [['a', 'b'], ['a']], 1],
    ['an added row that joins a held group', [['a']], [['a'], ['a', 'b']], 1],
    ['a first write', [], [['a', 'b'], ['c']], 0],
    ['no change', [['a', 'b']], [['a', 'b']], 0],
    ['a group filed again though its content was held', [['a', 'b']], [['a', 'b'], ['a', 'b']], 0],
  ])('counts %s', (_name, before, after, expected) => {
    expect(unchangedRowsRefiled(before, after)).toBe(expected);
  });
});
