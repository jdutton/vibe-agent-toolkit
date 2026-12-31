/**
 * A list of reviewed files, each with how many of a detector's finds it holds, held both ways against the shipping sources.
 */

import { shippingImporters } from './shipping-importers.js';

/** A reviewed file: how many of the detector's finds it holds, and why each is allowed. */
export interface ReviewedSite {
  readonly count: number;
  readonly reason: string;
}

/**
 * The files where what was found and what was reviewed disagree, both ways: a
 * found file not listed or at another count, and a listed file holding none.
 *
 * @param found - Each file a detector found something in, with what it found
 * @param reviewed - The reviewed list
 * @returns One line per disagreement; empty when the two agree
 */
export function disagreements(found: ReadonlyMap<string, string[]>, reviewed: ReadonlyMap<string, ReviewedSite>): string[] {
  const unreviewed = [...found]
    .filter(([file, hits]) => reviewed.get(file)?.count !== hits.length)
    .map(([file, hits]) => `${file} (${hits.length}, reviewed ${reviewed.get(file)?.count ?? 0}) -> ${hits.join(', ')}`);
  const stale = [...reviewed.keys()].filter((file) => !found.has(file)).map((file) => `${file} is listed but holds none`);
  return [...unreviewed, ...stale];
}

/** A detector's finds across the shipping tree, the owning modules excluded. */
export function shippingFinds(detect: (body: string) => string[], owners: readonly string[]): Map<string, string[]> {
  return new Map([...shippingImporters(detect).importers].filter(([file]) => !owners.includes(file)));
}
