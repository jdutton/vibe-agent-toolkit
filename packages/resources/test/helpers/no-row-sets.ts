/**
 * The row-set tier of a store double that holds none: what a double whose suite never extracts
 * data rows answers the two row-set members with.
 */

import type { RowSetRead } from '../../src/projection/store.js';

/**
 * A read of a store holding no row set: every id absent.
 *
 * @returns The empty answer
 */
export function readNoRowSets<Table extends string>(): Promise<RowSetRead<Table>> {
  return Promise.resolve(new Map());
}

/**
 * A write to a store that keeps no row set: nothing is filed.
 *
 * @returns Settles at once
 */
export function writeNoRowSets(): Promise<void> {
  return Promise.resolve();
}
