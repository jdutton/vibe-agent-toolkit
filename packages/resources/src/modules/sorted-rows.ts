/** Puts the rows of a reduce in the one order that their values decide, on the parse thread that runs it. */

import type { ReadColumn } from '@vibe-agent-toolkit/schema/module-types';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils';

interface Column<Numbers> {
  readonly name: string;
  readonly type: ReadColumn['type'];
  /** A number a row: `NaN` for null, 0 or 1 for a boolean, and for text its place in `texts`. */
  readonly numbers: Numbers;
}
interface List<Numbers> { readonly name: string; readonly columns: readonly Column<Numbers>[] }

/** The rows of one root, already held to what the reduce declares. The numbers are in shared memory: a job posted twice has them twice. */
export interface PackedRows {
  readonly texts: readonly string[];
  readonly lists: readonly (List<SharedArrayBuffer> & { readonly length: number })[];
}
export interface SortedRows {
  readonly texts: readonly string[];
  /** `order`: which row comes first, second and so on. */
  readonly lists: readonly (List<Float64Array> & { readonly order: Uint32Array })[];
}

/** Orders two texts as their UTF-8 bytes do, which is by code point. */
function compareUtf8(left: string, right: string): number {
  const shorter = Math.min(left.length, right.length);
  for (let at = 0; at < shorter; at += 1) {
    const one = left.codePointAt(at) as number;
    const other = right.codePointAt(at) as number;
    if (one !== other) return one - other;
  }
  return left.length - right.length;
}

/** The rank of each text among them all. */
function ranksOf(texts: readonly string[]): Uint32Array {
  // UTF-16 puts what lies past U+FFFF, spelled from U+D800 on, before U+E000. So the engine's own comparison, which is
  // faster, agrees wherever one of two texts has no unit from there on.
  const high = Uint8Array.from(texts, (text) => (/[\uD800-\uFFFF]/.test(text) ? 1 : 0));
  const compare = (a: number, b: number): number => (high[a] === 1 && high[b] === 1 ? compareUtf8 : compareCodeUnits)(texts[a] as string, texts[b] as string);
  const ranks = new Uint32Array(texts.length);
  const places = ranks.map((_, place) => place).sort(compare);
  for (const [rank, place] of places.entries()) ranks[place] = rank;
  return ranks;
}

/** What to compare the rows of a column by: null comes before every number. */
function keysOf({ type, numbers }: Column<Float64Array>, ranks: Uint32Array): Float64Array {
  return numbers.map((number) => {
    if (Number.isNaN(number)) return -Infinity;
    return type === 'text' ? ranks[number] as number : number;
  });
}

function orderOf(length: number, columns: readonly Float64Array[]): Uint32Array {
  return new Uint32Array(length).map((_, row) => row).sort((a, b) => {
    for (const keys of columns) {
      const [left, right] = [keys[a] as number, keys[b] as number];
      if (left !== right) return left < right ? -1 : 1;
    }
    return 0;
  });
}

/** Orders each list by its first column, then by the next: nulls, then numbers, then text by its UTF-8 bytes, as SQLite does. */
export function sortedRows({ texts, lists }: PackedRows): SortedRows {
  const ranks = ranksOf(texts);
  return {
    texts,
    lists: lists.map(({ name, length, columns: packed }) => {
      const columns = packed.map((column) => ({ ...column, numbers: new Float64Array(column.numbers) }));
      return { name, columns, order: orderOf(length, columns.map((column) => keysOf(column, ranks))) };
    }),
  };
}
