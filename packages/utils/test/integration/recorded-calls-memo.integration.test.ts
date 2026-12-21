/**
 * The adopter-shaped memo: a whole computation stored under its recorded calls, over two inputs git
 * never sees (a gitignored file and a `node_modules` file written at test time), both answered by
 * `contentAnswer`. Unchanged inputs hit and the computation ran once; either input changed to other
 * bytes of the same length with its mtime put back, or deleted, misses.
 *
 * Planted reds, each seeded once, seen to fail, then reverted:
 * - Answer with `mtimeMs` and `size` instead of the content hash: the `toBe(2)` runs assertion in
 *   "same length, mtime put back" (the memo hits, so the computation runs once). A correct build
 *   answers the bytes, so the same-length edit moves the answer.
 * - Answer with existence only: the same assertion. A correct build moves on the bytes, not on
 *   presence.
 * In both, the unchanged and deleted cases stay green, which is why they are not the red.
 */

import { rmSync, utimesSync, writeFileSync } from 'node:fs';

import { afterAll, beforeEach, describe, expect, it } from 'vitest';

import { contentAnswer } from '../../src/io/fs/content-answer.js';
import { mkdirSyncReal } from '../../src/io.js';
import { safePath } from '../../src/path-core.js';
import {
  type CallAnswers,
  callsDigest,
  createCallRecorder,
  encodeCalls,
  firstChangedCall,
  type RecordedCalls,
} from '../../src/recorded-calls.js';
import { tempDirTracker } from '../../src/testing/temp-dir.js';

const scratch = tempDirTracker('recorded-calls-memo-');
afterAll(() => scratch.cleanupAll());

type Kind = 'input';

const ORIGINAL_TIME = new Date(1_700_000_000_000);

/** The whole-computation memo: the answers a stored result depends on, and the result. */
class Memo {
  runs = 0;
  private stored: { calls: RecordedCalls<Kind>; digest: string; result: string } | undefined;

  constructor(private readonly answers: CallAnswers<Kind>, private readonly inputs: readonly string[]) {}

  get(): string {
    if (this.stored !== undefined && firstChangedCall(this.stored.calls, this.answers) === undefined) {
      return this.stored.result;
    }
    this.runs += 1;
    const recorder = createCallRecorder(this.answers);
    const result = this.inputs.map((path) => recorder.ask('input', path) ?? 'absent').join('|');
    const calls = recorder.calls();
    this.stored = { calls, digest: callsDigest(encodeCalls(calls)), result };
    return result;
  }

  get digest(): string | undefined {
    return this.stored?.digest;
  }
}

describe('a whole-computation memo over inputs outside git content', () => {
  let ignored = '';
  let library = '';
  let memo: Memo;

  beforeEach(() => {
    const root = scratch.create();
    ignored = safePath.join(root, '.env.local');
    library = safePath.join(root, 'node_modules', 'lib', 'index.js');
    mkdirSyncReal(safePath.join(root, 'node_modules', 'lib'), { recursive: true });
    writeFileSync(ignored, 'aaaa');
    writeFileSync(library, 'bbbb');
    for (const path of [ignored, library]) utimesSync(path, ORIGINAL_TIME, ORIGINAL_TIME);
    memo = new Memo({ input: (path) => contentAnswer(path) }, [ignored, library]);
  });

  it('hits when nothing changed, and the computation ran once', () => {
    const first = memo.get();
    expect(memo.get()).toBe(first);
    expect(memo.runs).toBe(1);
  });

  it.each(['ignored', 'library'] as const)(
    'misses when the %s file changes to other bytes of the same length with its mtime put back',
    (which) => {
      memo.get();
      const path = which === 'ignored' ? ignored : library;
      const before = memo.digest;
      memo.get();
      expect(memo.runs).toBe(1);
      writeFileSync(path, 'cccc');
      utimesSync(path, ORIGINAL_TIME, ORIGINAL_TIME);
      memo.get();
      expect(memo.runs).toBe(2);
      expect(memo.digest).not.toBe(before);
    },
  );

  it.each(['ignored', 'library'] as const)('misses when the %s file is deleted', (which) => {
    memo.get();
    rmSync(which === 'ignored' ? ignored : library);
    expect(memo.get()).toContain('absent');
    expect(memo.runs).toBe(2);
  });
});
