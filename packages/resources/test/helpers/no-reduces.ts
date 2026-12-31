/**
 * The stored-reduce tier of a store double that holds none: what a double whose suite never stores a
 * reduce answers the three reduce members with. Every subject misses, nothing is filed.
 */

import type { FactStore } from '../../src/projection/store.js';

import { readNoMapRowSets, readNoRowSets, writeNoRowSets } from './no-row-sets.js';

/** The three reduce members of a store that holds no reduce: every read misses and a write files nothing. */
export const NO_REDUCES: Pick<FactStore, 'readReduces' | 'writeReduces' | 'readReducedRows'> = {
  readReduces: () => Promise.resolve(new Map()),
  writeReduces: () => Promise.resolve(true),
  readReducedRows: () => Promise.resolve(new Map()),
};

/** Both tiers above the blobs, held by none: a store double whose suite stores only blob facts and extents. */
export const NO_ROW_SETS_OR_REDUCES: Pick<FactStore, 'readRowSets' | 'readMapRowSets' | 'writeRowSets' | 'readReduces' | 'writeReduces' | 'readReducedRows'> = {
  readRowSets: readNoRowSets,
  readMapRowSets: readNoMapRowSets,
  writeRowSets: writeNoRowSets,
  ...NO_REDUCES,
};
