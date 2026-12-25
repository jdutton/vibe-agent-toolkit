import type { ResourceRealizationRow, ResourceTagRow } from '../schemas/projection-resources.js';

/**
 * A function of a built projection's realizations and tags, computed once for each pair of arrays.
 *
 * For what every question about one tree shares: a tree's instruction chains are asked one by one,
 * and each used to walk the whole tree again. Keyed on the arrays themselves, which a built projection
 * never appends to; another projection holds other arrays, and is computed for itself.
 *
 * @param compute - The function; its answer is shared, so nothing may change it but its own bookkeeping
 * @returns The same function, remembered for as long as both arrays live
 */
export function oncePerTree<T>(
  compute: (realizations: readonly ResourceRealizationRow[], tags: readonly ResourceTagRow[]) => T,
): (realizations: readonly ResourceRealizationRow[], tags: readonly ResourceTagRow[]) => T {
  const memo = new WeakMap<readonly ResourceRealizationRow[], WeakMap<readonly ResourceTagRow[], { readonly answer: T }>>();
  return (realizations, tags) => {
    const byTags = memo.get(realizations) ?? new WeakMap<readonly ResourceTagRow[], { readonly answer: T }>();
    memo.set(realizations, byTags);
    const held = byTags.get(tags) ?? { answer: compute(realizations, tags) };
    byTags.set(tags, held);
    return held.answer;
  };
}
