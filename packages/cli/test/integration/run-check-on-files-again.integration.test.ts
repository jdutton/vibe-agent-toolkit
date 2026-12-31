/**
 * `runCheckOnFiles` called again and again in one process, as a test file of an adopter's calls it: what a later call may
 * keep of an earlier one, and what it must see anew. Integration tier: each call is over real repositories.
 */

import { spawnSync } from 'node:child_process';
import { rmSync, writeFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { type CheckResult, runCheckOnFiles } from '../../src/testing.js';
import { queryLaneDirs } from '../helpers/query-lane-asks.js';

const CONFIG = 'vibe-agent-toolkit.config.yaml';
const PROJECT = {
  [CONFIG]: JSON.stringify({ resources: {
    maps: { raw_words: { module: './tools/words.ts', include: ['**/*.txt'] } },
    reduces: { word_count: { module: './tools/count.ts', rows: { of: 'SELECT root, path, word FROM raw_words__words' } } },
    checks: { counted: { description: 'counted', sql: 'SELECT path, word, n, turn FROM word_count__counts ORDER BY path, word' } },
  } }),
  // Each keeps a count for as long as its module lives.
  'tools/words.ts': `import { defineMap } from 'vibe-agent-toolkit/authoring';
import { spelled } from './spelled.ts';
let turn = 0;
export default defineMap({ input: { kinds: ['raw'] }, tables: { words: { word: { type: 'text', max: 40 } } }, map: ({ text }) => { turn += 1; return { words: text.trim().split(' ').map((word) => ({ word: spelled(word) + String(turn) })) }; } });\n`,
  'tools/spelled.ts': 'export const spelled = (word: string): string => word.toUpperCase();\n',
  'tools/count.ts': `import { defineReduce } from 'vibe-agent-toolkit/authoring';
let turn = 0;
export default defineReduce({
  input: { rows: { of: { path: { type: 'text' }, word: { type: 'text' } } } },
  tables: { counts: { path: { type: 'text', max: 200 }, word: { type: 'text', max: 40 }, n: { type: 'integer' }, turn: { type: 'integer' } } },
  reduce: ({ rows: { of } }) => { turn += 1; return { counts: of.map(({ path, word }) => ({ path, word, n: of.length, turn })) }; },
});\n`,
};
const NOTES = { 'a.txt': 'one two\n', 'b.txt': 'three\n' };

const dirs = queryLaneDirs();
let project = '';
beforeEach(() => { project = dirs.plantTree(PROJECT); });
afterAll(() => { dirs.removeAll(); });

const run = (files: Readonly<Record<string, string>> = NOTES): Promise<CheckResult> => runCheckOnFiles({ config: pathToFileURL(safePath.join(project, CONFIG)), check: 'counted', files });
const edit = (path: keyof typeof PROJECT, from: string, to: string): void => {
  const text = PROJECT[path];
  expect(text).toContain(from);
  writeFileSync(safePath.join(project, path), text.replace(from, to));
};
const restore = (path: keyof typeof PROJECT): void => { writeFileSync(safePath.join(project, path), PROJECT[path]); };
const wordsOf = ({ rows }: CheckResult): unknown[] => rows.map(({ word }) => word);

/** What `work` started and asked git for. */
async function spent<Answer>(work: () => Promise<Answer>): Promise<{ answer: Answer; threads: number; snapshots: number }> {
  let threads = 0;
  const started = (): void => { threads += 1; };
  const before = readWorkCounters()['git.snapshots'];
  process.on('worker', started);
  try {
    const answer = await work();
    return { answer, threads, snapshots: readWorkCounters()['git.snapshots'] - before };
  } finally {
    process.off('worker', started);
  }
}

describe('the same check, called again', () => {
  // Nothing here shows that a module is compiled once: a thread is used again if it compiled anew too. `compiled-modules.test.ts` in resources does.
  it('uses the threads of the call before, takes a snapshot of the few files alone, and gives what it gave, whatever a module kept', async () => {
    // A thread that waits for the next call closes itself after five seconds. By this clock none pass, however slow the machine is.
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { answer: first } = await spent(run);
    expect(first.rows).toEqual([
      { path: 'a.txt', word: 'ONE1', n: 3, turn: 1 }, { path: 'a.txt', word: 'TWO1', n: 3, turn: 1 }, { path: 'b.txt', word: 'THREE1', n: 3, turn: 1 },
    ]);
    expect(await spent(run)).toEqual({ answer: first, threads: 0, snapshots: 1 });
  });

  it('sees an edited module, an edited import, and each taken back', async () => {
    expect(wordsOf(await run())).toEqual(['ONE1', 'TWO1', 'THREE1']);
    edit('tools/spelled.ts', 'toUpperCase()', 'slice(0, 2)');
    expect(wordsOf(await run())).toEqual(['on1', 'tw1', 'th1']);
    edit('tools/words.ts', "split(' ')", "split('t')");
    expect(wordsOf(await run())).toEqual(['on1', 'wo1', '1', 'hr1']);
    restore('tools/spelled.ts');
    restore('tools/words.ts');
    expect(wordsOf(await run())).toEqual(['ONE1', 'TWO1', 'THREE1']);
  });

  it('sees a module that git ignores since, and one that is gone', async () => {
    expect((await run()).outcome).not.toBe('broken');
    writeFileSync(safePath.join(project, 'tools/new.ts'), 'export const spelled = (word: string): string => word;\n');
    edit('tools/words.ts', './spelled.ts', './new.ts');
    expect(wordsOf(await run())).toEqual(['one1', 'two1', 'three1']);
    writeFileSync(safePath.join(project, '.gitignore'), 'new.ts\n');
    expect(JSON.stringify(await run())).toContain('tools/new.ts: There is no such file, or git ignores it');
    restore('tools/words.ts');
    rmSync(safePath.join(project, 'tools/spelled.ts'));
    expect(JSON.stringify(await run())).toContain('tools/spelled.ts: There is no such file, or git ignores it');
  });

  it('is right beside others that run at once', async () => {
    const others = { 'a.txt': 'five six seven\n', 'c.txt': 'four\n' };
    const [notes, other] = [await run(NOTES), await run(others)];
    expect(await Promise.all([NOTES, others, NOTES].map(run))).toEqual([notes, other, notes]);
  });
});

it('leaves nothing that keeps a process alive', () => {
  const script = safePath.join(project, 'calls.mjs');
  const built = pathToFileURL(safePath.resolve(import.meta.dirname, '../../dist/testing.js')).href;
  // An idle thread closes itself after a few seconds, so a process that waited for its threads has none at its end.
  writeFileSync(script, `const threads = [];
process.on('worker', (worker) => { threads.push(worker); });
const { runCheckOnFiles } = await import(${JSON.stringify(built)});
const call = () => runCheckOnFiles({ config: new URL('./${CONFIG}', import.meta.url), check: 'counted', files: ${JSON.stringify(NOTES)} });
const rows = [(await call()).rows.length, (await call()).rows.length];
process.on('exit', () => { process.stdout.write(JSON.stringify([rows, threads.some(({ threadId }) => threadId !== -1)])); });\n`);
  const { status, stdout, stderr } = spawnSync(NODE_EXECUTABLE, [script], { encoding: 'utf-8', timeout: 60_000 });
  expect({ status, stdout, stderr }).toEqual({ status: 0, stdout: '[[3,3],true]', stderr: '' });
});
