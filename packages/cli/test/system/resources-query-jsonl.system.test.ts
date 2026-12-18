/**
 * `vat resources query` over JSON Lines files (`.jsonl`, `.ndjson`) routed by a data `include` glob,
 * end to end: each record is one document under variant `jsonl`, its values at the record's real
 * line, and a file with a bad record is defective as a whole, one `DATA_FILE_NO_ROWS` finding beside
 * every other file's rows. Record splitting, placement, conditions and caps are the extractor's unit
 * tests' (`packages/resources/test/data-jsonl.test.ts`); this file holds only the CLI's one query.
 */

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { cleanupTestTempDir, getBinPath } from './test-common.js';
import { createTestTempDir, executeAndParseYaml } from './test-helpers/index.js';

useScratchTmpdir('vat-scratch-query-jsonl-');

const binPath = getBinPath(import.meta.url);

let root: string;

beforeAll(() => {
  root = createTestTempDir('vat-query-jsonl-');
  writeCorpus(root, {
    'README.md': '# JSON Lines\n',
    'records/events.jsonl': '{"n": 1}\n\n  {"n": 2, "n": 3}\r\n',
    'records/more.ndjson': '{"n": 4}\n',
    'records/bad.jsonl': '{"n": 5}\n{"n": }\n',
    'vibe-agent-toolkit.config.yaml': 'resources:\n  include: ["**/*.md"]\n  extractors:\n    data:\n      include: ["records/*.jsonl", "records/*.ndjson"]\n',
  });
  commitTestFixture(root);
});

afterAll(() => {
  cleanupTestTempDir(root);
});

describe('vat resources query over JSON Lines', () => {
  it('answers one document per record at its real line, and a file with a bad record as one DATA_FILE_NO_ROWS holding no rows', () => {
    const sql = "SELECT r.path, r.variant, r.state, r.code, v.doc, v.value, v.line FROM data__routes r LEFT JOIN data__values v ON v.root = r.root AND v.path = r.path AND v.variant = r.variant AND v.pointer = '/n' ORDER BY r.path, v.doc";
    const { result, parsed } = executeAndParseYaml(binPath, ['resources', 'query', sql], { cwd: root });
    const document = parsed as { data?: { rows?: unknown[] }; findings?: ReadonlyArray<{ code: string; location?: string; message: string }> };

    // The defective file is an error finding, so the run exits 1 with its rows.
    expect(result.status, result.stderr).toBe(1);
    expect(document.data?.rows).toEqual([
      { path: 'records/bad.jsonl', variant: 'jsonl', state: 'defective', code: 'DATA_PARSE_ERROR', doc: null, value: null, line: null },
      // A repeated key's last value wins.
      { path: 'records/events.jsonl', variant: 'jsonl', state: 'facts', code: null, doc: 0, value: 1, line: 1 },
      { path: 'records/events.jsonl', variant: 'jsonl', state: 'facts', code: null, doc: 1, value: 3, line: 3 },
      { path: 'records/more.ndjson', variant: 'jsonl', state: 'facts', code: null, doc: 0, value: 4, line: 1 },
    ]);
    const noRows = (document.findings ?? []).filter((finding) => finding.code === 'DATA_FILE_NO_ROWS');
    expect(noRows.map(({ location }) => location)).toEqual(['records/bad.jsonl']);
    expect(noRows[0]?.message).toContain('defective DATA_PARSE_ERROR: ValueExpected at line 2, column 7');
  });
});
