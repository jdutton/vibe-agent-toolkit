/** A map of a Markdown file as large as VAT reads, under the limits a run has. */

import { expect, it } from 'vitest';

import { loadMap, reads } from '../../src/modules/load-map.js';
import { mapFile } from '../../src/modules/map-file.js';
import { readMarkdown } from '../../src/modules/markdown-tree.js';
import { DEFAULT_PARSE_LIMITS } from '../../src/parse-limits.js';
import { dataAnswering, ENTRY, factsOf, filesOf } from '../helpers/map-modules.js';
import { sharedPool } from '../parse-limit-fixtures.js';

const { inputBytes } = DEFAULT_PARSE_LIMITS;
const pool = sharedPool(DEFAULT_PARSE_LIMITS);
/** A list of strings in one fence, one on each line. */
const fileOf = (bytes: number): { readonly text: string; readonly rows: number } => {
  const [open, row, close] = ['```json\n[\n', `"${'a'.repeat(250)}",\n`, '0]\n```\n'];
  const rows = Math.floor((bytes - open.length - close.length) / row.length);
  return { text: (open + row.repeat(rows) + close).padEnd(bytes), rows };
};

it('reads a fence that fills it, and says where its last line is', async () => {
  const { text, rows } = fileOf(inputBytes);
  const body = "file.fences[0].parse('json').tree.documents[0].items.length + ' ' + file.fences[0].positionAt(file.fences[0].text.length).line";
  const loaded = await loadMap({ files: filesOf({ [ENTRY]: dataAnswering(body, ['markdown']) }), runJob: pool().runModuleJob }, { module: ENTRY, parameters: {} });
  if (!loaded.ok || !reads(loaded.map, 'markdown')) throw new Error('It did not load');
  expect(await mapFile(pool().runModuleJob, [loaded.map], { kind: 'markdown', text, byteLength: text.length }, { keepPrinted: false })).toEqual([factsOf(`${String(rows + 1)} ${String(rows + 3)}`)]);
});

it('is passed on as little more than two copies of a fence: in the tree, and beside it', () => {
  const { text } = fileOf(2 ** 16);
  const read = readMarkdown(text, DEFAULT_PARSE_LIMITS);
  if (read.outcome !== 'markdown') throw new Error(JSON.stringify(read));
  expect(read.packed.length).toBeLessThan(2.1 * text.length);
});
