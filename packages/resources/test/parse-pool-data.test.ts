/**
 * The `data` job on the parse pool, through the real built worker: it answers
 * exactly what the extractor computes in-process, a parse error is the
 * document's answer, an output cap (depth included) is a `ParseLimitError` the
 * pool survives. A thread that dies holding the job is seeded in
 * `parse-pool.test.ts` ("a thread that dies holding a data job").
 */

import { countersMoved } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import type { RowSetJob } from '../src/parse-pool.js';
import type { DataVariant } from '../src/schemas/projection-data.js';

import { extractDataRows } from './helpers/data-rows.js';
import { dataOnPool } from './helpers/row-set-jobs.js';
import { limitedPools, limitStoppedAt, TIGHT_LIMITS } from './parse-limit-fixtures.js';

const limitedPool = limitedPools();

/**
 * Documents covering every column the extractor fills: duplicates, a lossy number, CRLF, an astral key, a scalar
 * root; for `yaml`, two documents, an anchor and its alias, a tag, `<<` and a non-string key; for `ini`, a kept key
 * repeated among dropped keys and a section.
 */
const DOCUMENTS: readonly { text: string; variant: DataVariant; bom: boolean }[] = [
  { text: '{"name": "a", "name": "b", "n": [1, 1.0, -0, 9007199254740993]}', variant: 'json', bom: false },
  { text: '{\r\n  // c\r\n  "\u{1F600}": {"x": null},\r"t": true,\n}', variant: 'jsonc', bom: true },
  { text: '"scalar"', variant: 'json', bom: false },
  { text: 'base: &b {x: 1}\nuse: *b\nn: !!str 7\n<<: *b\n? [k]\n: v\n---\n- a\n', variant: 'yaml', bom: false },
  { text: 'a=1\nlink-workspace-packages=true\r\n  link-workspace-packages=${X}\n[s]\nb=2\n', variant: 'ini', bom: true },
];

describe('a data extraction on the parse pool', () => {
  it('answers exactly what the extractor computes in-process', async () => {
    const pool = limitedPool();
    for (const { text, variant, bom } of DOCUMENTS) {
      const inProcess = extractDataRows({ text, variant, bom }, TIGHT_LIMITS);
      expect(inProcess.outcome).toBe('rows');
      await expect(dataOnPool(pool, text, variant, bom)).resolves.toStrictEqual(inProcess);
    }
  });

  it('answers a job of two consumers once for each, and each one past an output cap as a counted refusal', async () => {
    const text = '{"a":[1,2]}';
    const job: RowSetJob = { parser: 'data', variant: 'json', consumers: ['data', 'data'] };
    const alone = extractDataRows({ text, variant: 'json', bom: false }, TIGHT_LIMITS);
    await expect(limitedPool().rowSets(job, text, text.length, false)).resolves.toStrictEqual([alone, alone]);

    const capped = limitedPool({ outputRows: 3 });
    const refused = { outcome: 'refused', error: { limit: 'outputRows' } };
    let answers: unknown;
    const moved = await countersMoved(['parse.refused.keyDetermined'], async () => { answers = await capped.rowSets(job, text, text.length, false); });
    expect(answers).toMatchObject([refused, refused]);
    expect(moved).toStrictEqual({ 'parse.refused.keyDetermined': 2 });
  });

  it('answers a parse error as the document\'s defect, not a rejection', async () => {
    const pool = limitedPool();
    await expect(dataOnPool(pool, '{"a": // no\n1}')).resolves.toStrictEqual({
      outcome: 'defect',
      code: 'DATA_PARSE_ERROR',
      message: 'InvalidCommentToken at line 1, column 7',
      at: { line: 1, column: 7 },
    });
  });

  it('answers a %YAML 1.1 stream as the document\'s DATA_YAML_VERSION defect, as the extractor does in-process', async () => {
    const pool = limitedPool();
    const text = '%YAML 1.1\n---\na: 1\n';
    const inProcess = extractDataRows({ text, variant: 'yaml', bom: false }, TIGHT_LIMITS);
    expect(inProcess).toMatchObject({ outcome: 'defect', code: 'DATA_YAML_VERSION' });
    await expect(dataOnPool(pool, text, 'yaml')).resolves.toStrictEqual(inProcess);
  });

  it('is stopped at its row cap by aliases that expand past it', async () => {
    const pool = limitedPool({ outputRows: 8 });
    await expect(limitStoppedAt(dataOnPool(pool, 'a: &a [1, 2, 3]\nb: [*a, *a, *a]\n', 'yaml'))).resolves.toBe('outputRows');
  });

  it('is stopped at outputDepth by a 100k-deep array, and the pool still extracts', async () => {
    const pool = limitedPool();
    const depth = 100_000;
    await expect(limitStoppedAt(dataOnPool(pool, `${'['.repeat(depth)}${']'.repeat(depth)}`))).resolves.toBe('outputDepth');
    await expect(dataOnPool(pool, '[1]')).resolves.toMatchObject({ outcome: 'rows' });
  });

  it('answers mismatched closers as the document\'s defect, not a stack limit', async () => {
    const pool = limitedPool();
    await expect(dataOnPool(pool, '[},'.repeat(100_000))).resolves.toStrictEqual({
      outcome: 'defect',
      code: 'DATA_PARSE_ERROR',
      message: 'CloseBracketExpected at line 1, column 2',
      at: { line: 1, column: 2 },
    });
  });

  it('is stopped at its row cap over the whole row set', async () => {
    const pool = limitedPool({ outputRows: 4 });
    await expect(limitStoppedAt(dataOnPool(pool, '[1, 2]'))).resolves.toBe('outputRows');
  });

  it('is refused before dispatch when the file is past the input cap', async () => {
    const pool = limitedPool({ inputBytes: 8 });
    await expect(limitStoppedAt(dataOnPool(pool, '[1, 2, 3, 4]'))).resolves.toBe('inputBytes');
  });
});
