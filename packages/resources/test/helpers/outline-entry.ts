/**
 * A row-set instance the registry does not hold: the top-level keys of a JSON file, read from the
 * parse the `data` instance reads. It has its own tables and its own digests, so a test of what the
 * stage and a store do for any entry has one that is not built in.
 */

import { z } from 'zod';

import { rowSetInstance, type RowSetInstanceDescriptor, type RowSetInstanceTable } from '../../src/projection/row-set-instances.js';

import type { FixtureConsumers } from './data-stage-fixture.js';

/** One table, its rows as its schema says. */
function table(key: string, name: string, own: z.ZodRawShape, head: boolean, primaryKey: readonly string[]): RowSetInstanceTable {
  const schema = z.object({ blob: z.string(), variant: z.string(), ...own }).strict();
  return { key, name, head, schema, columns: Object.keys(schema.shape), primaryKey, columnRoles: {} };
}

/** The entry: every file the `data` instance's routing reads as strict JSON. */
export const OUTLINE: RowSetInstanceDescriptor = {
  instance: 'outline',
  parametersDigest: 'parameters-1',
  codeDigest: 'code-1',
  tablesDigest: 'tables-1',
  runtimeDigest: 'runtime-1',
  mapsBelowDigest: 'maps-below-1',
  parser: 'data',
  tables: [
    table('outlineFiles', 'outline__files', { keyCount: z.number().int() }, true, ['blob', 'variant']),
    table('outlineKeys', 'outline__keys', { ordinal: z.number().int(), key: z.string() }, false, ['blob', 'variant', 'ordinal']),
  ],
  routesRelation: 'outline__routes',
  noRows: { code: 'DATA_FILE_NO_ROWS', answering: 'Every outline__* relation', routeAway: 'route it away from the outline' },
  gitContentOnly: false,
  derivedDemanded: () => false,
  variantOf: (file, routings) => (rowSetInstance('data').variantOf(file, routings) === 'json' ? 'json' : undefined),
  emptiness: () => undefined,
  tablesOf: (rows) => {
    const { files, keys } = rows as { readonly files: readonly object[]; readonly keys: readonly object[] };
    return { outlineFiles: files, outlineKeys: keys };
  },
};

/** The entry's rows of one parsed JSON file, as a job's consumer of that parse answers them. */
export const outlineOf: FixtureConsumers['data'][string] = (parse) => {
  if (parse.variant !== 'json') throw new TypeError(`The outline reads strict JSON, not ${parse.variant}.`);
  const tree = parse.json(parse.input.text, 'json', { doc: 0, base: 0, starts: [0] });
  if (tree.outcome !== 'tree') return tree;
  const keys = (tree.root.children ?? []).map((member, ordinal) => ({ ordinal, key: String(member.children?.[0]?.value) }));
  const rows = { files: [{ keyCount: keys.length }], keys };
  return { outcome: 'rows', rows, bytes: Buffer.byteLength(JSON.stringify(rows)) };
};
