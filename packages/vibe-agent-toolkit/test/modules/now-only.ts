/** Refused today. A later version may allow each, so these are not compiled against the types with the additions. */

import { defineMap, type MapInput, type MapSpec } from 'vibe-agent-toolkit/authoring';

declare function take(value: unknown): void;

const raw = { kinds: ['raw'] } as const;
const tables = { a: { n: { type: 'integer' } } } as const;

// @ts-expect-error a map that answers later
export const later = defineMap({ input: raw, tables, map: () => Promise.resolve({ a: [] }) });
// @ts-expect-error a kind this version does not build
export const markdown = { kinds: ['markdown'] } as const satisfies MapSpec;
/** Nothing but the one file. */
export function alone(file: MapInput<typeof raw>): void {
  // @ts-expect-error the types have no word for other maps' rows
  take(file.rows);
}
export function unresolved(file: MapInput<{ readonly kinds: readonly ['ts'] }>): void {
  // @ts-expect-error nor for what a name refers to
  take(file.declarationsOf);
  // @ts-expect-error nor for whether it is a global
  take(file.globalStatus);
}
