/**
 * `data__values`, whole, through the query lane with the store off, cold and warm: every row, column,
 * storage class and the order a statement without `ORDER BY` scans in, against rows written out here.
 * The rows were recorded from the row-by-row JavaScript derivation the SQL one replaced, so they hold
 * the relation to what it answered then rather than one arm to another. The warm run also holds what
 * it may not do: read a node row into JavaScript.
 */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { dataIncludeConfig } from '../helpers/data-rows.js';
import { askAll, queryLaneDirs } from '../helpers/query-lane-asks.js';

/** U+FF21, one UTF-16 unit above the surrogates, and an astral character: UTF-8 and UTF-16 order them oppositely. */
const WIDE = String.fromCodePoint(0xff_21);
const ASTRAL = String.fromCodePoint(0x1_f6_00);

/** A repeated key with children, every scalar class, and keys whose pointers sort unlike their source order. */
const MANIFEST = [
  '{"a": {"x": 1}, "a": {"y": 2},',
  ' "none": null, "yes": true, "no": false, "text": "1", "int": 1, "real": 1.0, "exp": 1e3, "zero": -0,',
  ' "big": 9007199254740993, "list": [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, {}], "": [], "s/l~t": "", "B": "b",',
  ` "${WIDE}": 1, "${ASTRAL}": 2}`,
  '',
].join('\n');

/** Every shape a routed data file takes; `bad` has no rows, `empty` is a file of no documents. */
const TREE = {
  'vibe-agent-toolkit.config.yaml': `resources:\n  include:\n    - "**/*.md"\n${dataIncludeConfig(['data/*'])}`,
  'README.md': '# Data\n',
  'package.json': MANIFEST,
  // One row set, two routes; then its bytes again as another variant, over a small file.
  'copy/package.json': MANIFEST,
  'pair/package.json': '{"v": 1}\n',
  'pair/tsconfig.json': '{"v": 1}\n',
  [`${WIDE}/package.json`]: '1\n',
  [`${ASTRAL}/package.json`]: '2\n',
  'bad/package.json': '{"a": }\n',
  'data/empty.yaml': '# nothing\n',
  'data/stream.yaml': '---\ntwice: 1\nx: .nan\ny: .inf\nz: -.inf\nhex: 0x1F\ntwice: 2\n---\n- &a {k: v}\n- *a\n---\n',
  'data/lines.jsonl': '{"n": 1}\n\n[true]\n',
};

/** No `ORDER BY`: the scan order is part of what is held. */
const EVERY_VALUE = 'SELECT rowid AS place, path, variant, doc, pointer, key, depth, type, typeof(value) AS class, value, lexeme, line FROM data__values';
const EVERY_NODE = 'SELECT COUNT(*) AS n FROM data__nodes';
const EVERY_STATE = "SELECT path, state FROM data__routes WHERE state <> 'facts'";

/** One row past its place and path: variant, doc, pointer, key, depth, type, storage class, lexeme, line, and the value as text. */
type ValueRow = readonly (string | number | null)[];

/** What {@link MANIFEST} answers, under each path it is routed by. */
const MANIFEST_VALUES: readonly ValueRow[] = [
  ['json', 0, '', null, 1, 'object', 'null', null, 1, 'null'],
  ['json', 0, '/', '', 2, 'array', 'null', null, 3, 'null'],
  ['json', 0, '/B', 'B', 2, 'string', 'text', null, 3, 'b'],
  ['json', 0, '/a', 'a', 2, 'object', 'null', null, 1, 'null'],
  ['json', 0, '/a/y', 'y', 3, 'number', 'integer', '2', 1, '2'],
  ['json', 0, '/big', 'big', 2, 'number', 'real', '9007199254740993', 3, '9007199254740992'],
  ['json', 0, '/exp', 'exp', 2, 'number', 'real', '1e3', 2, '1000'],
  ['json', 0, '/int', 'int', 2, 'number', 'integer', '1', 2, '1'],
  ['json', 0, '/list', 'list', 2, 'array', 'null', null, 3, 'null'],
  ['json', 0, '/list/0', null, 3, 'number', 'integer', '0', 3, '0'],
  ['json', 0, '/list/1', null, 3, 'number', 'integer', '1', 3, '1'],
  ['json', 0, '/list/10', null, 3, 'object', 'null', null, 3, 'null'],
  ['json', 0, '/list/2', null, 3, 'number', 'integer', '2', 3, '2'],
  ['json', 0, '/list/3', null, 3, 'number', 'integer', '3', 3, '3'],
  ['json', 0, '/list/4', null, 3, 'number', 'integer', '4', 3, '4'],
  ['json', 0, '/list/5', null, 3, 'number', 'integer', '5', 3, '5'],
  ['json', 0, '/list/6', null, 3, 'number', 'integer', '6', 3, '6'],
  ['json', 0, '/list/7', null, 3, 'number', 'integer', '7', 3, '7'],
  ['json', 0, '/list/8', null, 3, 'number', 'integer', '8', 3, '8'],
  ['json', 0, '/list/9', null, 3, 'number', 'integer', '9', 3, '9'],
  ['json', 0, '/no', 'no', 2, 'boolean', 'integer', null, 2, '0'],
  ['json', 0, '/none', 'none', 2, 'null', 'null', null, 2, 'null'],
  ['json', 0, '/real', 'real', 2, 'number', 'real', '1.0', 2, '1'],
  ['json', 0, '/s~1l~0t', 's/l~t', 2, 'string', 'text', null, 3, ''],
  ['json', 0, '/text', 'text', 2, 'string', 'text', null, 2, '1'],
  ['json', 0, '/yes', 'yes', 2, 'boolean', 'integer', null, 2, '1'],
  ['json', 0, '/zero', 'zero', 2, 'number', 'integer', '-0', 2, '0'],
  ['json', 0, `/${ASTRAL}`, ASTRAL, 2, 'number', 'integer', '2', 4, '2'],
  ['json', 0, `/${WIDE}`, WIDE, 2, 'number', 'integer', '1', 4, '1'],
];

/** Every row but its place, in scan order. */
const EXPECTED: readonly string[] = [
  ...MANIFEST_VALUES.map((row) => ['copy/package.json', ...row]),
  ['data/lines.jsonl', 'jsonl', 0, '', null, 1, 'object', 'null', null, 1, 'null'],
  ['data/lines.jsonl', 'jsonl', 0, '/n', 'n', 2, 'number', 'integer', '1', 1, '1'],
  ['data/lines.jsonl', 'jsonl', 1, '', null, 1, 'array', 'null', null, 3, 'null'],
  ['data/lines.jsonl', 'jsonl', 1, '/0', null, 2, 'boolean', 'integer', null, 3, '1'],
  ['data/stream.yaml', 'yaml', 0, '', null, 1, 'object', 'null', null, 2, 'null'],
  ['data/stream.yaml', 'yaml', 0, '/hex', 'hex', 2, 'number', 'real', '0x1F', 6, '31'],
  ['data/stream.yaml', 'yaml', 0, '/twice', 'twice', 2, 'number', 'integer', '2', 7, '2'],
  ['data/stream.yaml', 'yaml', 0, '/x', 'x', 2, 'number', 'null', '.nan', 3, 'null'],
  ['data/stream.yaml', 'yaml', 0, '/y', 'y', 2, 'number', 'real', '.inf', 4, 'Infinity'],
  ['data/stream.yaml', 'yaml', 0, '/z', 'z', 2, 'number', 'real', '-.inf', 5, '-Infinity'],
  ['data/stream.yaml', 'yaml', 1, '', null, 1, 'array', 'null', null, 9, 'null'],
  ['data/stream.yaml', 'yaml', 1, '/0', null, 2, 'object', 'null', null, 9, 'null'],
  ['data/stream.yaml', 'yaml', 1, '/0/k', 'k', 3, 'string', 'text', null, 9, 'v'],
  ['data/stream.yaml', 'yaml', 1, '/1', null, 2, 'object', 'null', null, 10, 'null'],
  ['data/stream.yaml', 'yaml', 1, '/1/k', 'k', 3, 'string', 'text', null, 9, 'v'],
  ['data/stream.yaml', 'yaml', 2, '', null, 1, 'null', 'null', null, 11, 'null'],
  ...MANIFEST_VALUES.map((row) => ['package.json', ...row]),
  ['pair/package.json', 'json', 0, '', null, 1, 'object', 'null', null, 1, 'null'],
  ['pair/package.json', 'json', 0, '/v', 'v', 2, 'number', 'integer', '1', 1, '1'],
  ['pair/tsconfig.json', 'jsonc', 0, '', null, 1, 'object', 'null', null, 1, 'null'],
  ['pair/tsconfig.json', 'jsonc', 0, '/v', 'v', 2, 'number', 'integer', '1', 1, '1'],
  [`${ASTRAL}/package.json`, 'json', 0, '', null, 1, 'number', 'integer', '2', 1, '2'],
  [`${WIDE}/package.json`, 'json', 0, '', null, 1, 'number', 'integer', '1', 1, '1'],
].map((row) => JSON.stringify(row));

/** The tree's row sets with rows: the two copies of {@link MANIFEST} share one, `bad` has none. */
const ROW_SETS = 8;

const { plantTree, freshCache, removeAll } = queryLaneDirs();
let tree = '';
beforeAll(() => { tree = plantTree(TREE); });
afterAll(() => {
  vi.unstubAllEnvs();
  removeAll();
});

/** One run's `data__values`, its places apart, and how far the counters moved. */
async function valuesOf(...beside: readonly string[]): Promise<{ readonly places: readonly unknown[]; readonly rows: readonly string[]; readonly beside: readonly unknown[]; readonly counters: ReturnType<typeof readWorkCounters> }> {
  __resetWorkCountersForTest();
  const { rows: [values, ...others] } = await askAll(tree, [EVERY_VALUE, ...beside]);
  const records = values as readonly Record<string, unknown>[];
  return {
    places: records.map((row) => row['place']),
    rows: records.map(({ place: _place, value, ...row }) => JSON.stringify([...Object.values(row), String(value)])),
    beside: others.map((rows) => (rows as readonly Record<string, unknown>[]).map((row) => ({ ...row }))),
    counters: readWorkCounters(),
  };
}

describe('data__values over every shape of data file', () => {
  it('holds the same rows in the same order, store off, cold and warm', async () => {
    freshCache();
    const cold = await valuesOf(EVERY_STATE);
    const warm = await valuesOf();
    // Named beside the nodes, which are then hydrated for the statement too.
    const warmBeside = await valuesOf(EVERY_NODE);
    vi.stubEnv(PROJECTION_STORE_ENV, 'off');
    const off = await valuesOf();
    const offBeside = await valuesOf(EVERY_NODE);

    expect(cold.beside).toEqual([[{ path: 'bad/package.json', state: 'defective' }]]);
    for (const [arm, answered] of Object.entries({ cold, warm, warmBeside, off, offBeside })) {
      expect(answered.rows, arm).toEqual(EXPECTED);
      expect(answered.places, `${arm}: placed in scan order`).toEqual(EXPECTED.map((_, at) => at + 1));
    }
    expect(warmBeside.beside).toEqual(offBeside.beside);
    // One head row per row set and no node: the rows are joined inside SQLite. Red before that: every
    // node row decoded too, on every store-on arm.
    for (const [arm, { counters }] of Object.entries({ cold, warm, warmBeside })) {
      expect(counters['rowSet.rows.decoded'], `${arm}: head rows only`).toBe(ROW_SETS);
    }
    expect(warm.counters['hydration.rows.copied'], 'positive control: every row was made by the store-side statement').toBe(EXPECTED.length);
  });
});
