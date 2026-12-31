/** Refused today. A later version may allow each, so these are not compiled against the types with the additions. */

import { defineMap, defineReduce, type MapInput } from 'vibe-agent-toolkit/authoring';

declare function take(value: unknown): void;

const raw = { kinds: ['raw'] } as const;
const tables = { a: { n: { type: 'integer' } } } as const;

// @ts-expect-error a map that answers later
export const later = defineMap({ input: raw, tables, map: () => Promise.resolve({ a: [] }) });
// @ts-expect-error a reduce that answers later
export const laterReduce = defineReduce({ input: { rows: { t: { n: { type: 'integer' } } } }, tables, reduce: () => Promise.resolve({ a: [] }) });
/** Nothing but the one file. */
export function alone(file: MapInput<typeof raw>): void {
  // @ts-expect-error the types have no word for other maps' rows
  take(file.rows);
}
