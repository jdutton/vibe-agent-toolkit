/**
 * A claimed data file's extraction for its data-schema verdict: the data stage's own extraction,
 * kept to the failure's state, code and position, and to whether the bytes or the run decided it.
 * Only a failure the bytes decide may reach the verdict seam as the row set's own; a run's is raised
 * in front of it, so a wrong `decidedBy` would let a stored verdict hold a run's refusal. In-memory
 * reader, real extractor in-thread. Expected wall time: under 1 s.
 */

import { describe, expect, it } from 'vitest';

import { ParseLimitError } from '../src/parse-limits.js';
import { rowSetIdOf } from '../src/projection/row-set-id.js';
import { extractClaimedFile } from '../src/resource-registry.js';
import { testKeyed } from '../src/testing/test-content-key.js';

import { contentOf, extractorOf, ROOT } from './helpers/data-stage-fixture.js';
import { rootAt } from './helpers/run-root.js';

const PATH = 'config/a.json';

/** Extract `text` at {@link PATH}, recorded under `recorded`'s key (its own by default). */
function extracted(text: string, recorded = text): ReturnType<typeof extractClaimedFile> {
  const contentKey = testKeyed(recorded, 'none').key;
  const file = { absolutePath: `${ROOT}/${PATH}`, root: rootAt(ROOT), relativePath: PATH, contentKey, claims: [] };
  const extractor = extractorOf((_variant, input) => (input.content.includes('"heapMb"') ? new ParseLimitError('heapMb', 1) : undefined));
  return extractClaimedFile(file, rowSetIdOf(contentKey, 'data', 'json'), contentOf([{ path: PATH, text }]), extractor);
}

describe('extractClaimedFile', () => {
  it('answers a malformed file as the bytes\' defect, placed', async () => {
    expect(await extracted('{\n  "a": \n')).toStrictEqual({ failure: { state: 'defective', code: 'DATA_PARSE_ERROR', at: { line: 3, column: 1 }, cause: 'malformed', decidedBy: 'bytes' } });
  });

  it('answers a file changed under the run as the run\'s refusal', async () => {
    expect(await extracted('{"is": 2}', '{"was": 1}')).toStrictEqual({ failure: { state: 'refused', code: 'BLOB_CONTENT_CHANGED', cause: 'changed', decidedBy: 'run' } });
  });

  it('answers a parse past the heap cap as the run\'s: the cap is the machine\'s, not the bytes\'', async () => {
    expect(await extracted('{"heapMb": 1}')).toStrictEqual({ failure: { state: 'refused', code: 'PARSE_LIMIT_EXCEEDED', cause: 'memory-cap', decidedBy: 'run' } });
  });

  it('answers a read refused permission with its filesystem fault, the run\'s', async () => {
    const contentKey = testKeyed('{}', 'none').key;
    const file = { absolutePath: `${ROOT}/${PATH}`, root: rootAt(ROOT), relativePath: PATH, contentKey, claims: [] };
    const answer = await extractClaimedFile(file, rowSetIdOf(contentKey, 'data', 'json'), contentOf([{ path: PATH, fault: 'EACCES' }]), extractorOf(() => undefined));
    expect(answer).toStrictEqual({ failure: { state: 'defective', code: 'BLOB_UNREADABLE', fault: 'refused', cause: 'fs', decidedBy: 'run' } });
  });

  it('answers a well-formed file with its documents, nodes and conditions', async () => {
    const answer = await extracted('{"a": 1, "a": 2}');
    if (!('rows' in answer)) throw new Error(`expected rows, got ${JSON.stringify(answer)}`);
    expect(answer.rows.documents).toHaveLength(1);
    expect(answer.rows.nodes.map(({ pointer }) => pointer)).toStrictEqual(['', '/a', '/a']);
    expect(answer.rows.conditions.map(({ code }) => code)).toStrictEqual(['DATA_DUPLICATE_KEY']);
  });
});
