/**
 * The row-set tier of a store double that holds none: what a double whose suite never extracts
 * data rows answers the two row-set members with.
 */

import type { MapRowSetsRead, RowSetGroup, RowSetRead } from '../../src/projection/store.js';

/**
 * A read of a store holding no row set: every id absent.
 *
 * @returns The empty answer
 */
export function readNoRowSets<Table extends string>(): Promise<RowSetRead<Table>> {
  return Promise.resolve(new Map());
}

/**
 * The same of a map's row sets.
 *
 * @param groups - What is asked
 * @returns Every content key missing
 */
export function readNoMapRowSets(groups: readonly RowSetGroup[]): Promise<readonly MapRowSetsRead[]> {
  return Promise.resolve(groups.map(({ contentKeys }) => ({ missing: contentKeys, failures: [] })));
}

/**
 * A write to a store that keeps no row set: nothing is filed.
 *
 * @returns None evicted
 */
export function writeNoRowSets(): Promise<number> {
  return Promise.resolve(0);
}
