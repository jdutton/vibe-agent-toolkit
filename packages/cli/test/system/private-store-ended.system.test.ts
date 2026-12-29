/**
 * The private file of a run its store pushed rows out of is gone when the run is ended half way
 * through computing them again or copying them out: by the run's own handlers, and, under a
 * supervisor, which ends the run with a SIGKILL that lets none of its code run, by the supervisor's.
 */

import { TEST_EVICT_ROW_SET_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, expect, it } from 'vitest';

import { DATA_CONFIG, NODES_SQL, writeCleanCorpus } from '../helpers/data-rows.js';
import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';
import { commitTestFixture } from '../test-helpers.js';

import { createSuiteContext, fs, safePath } from './test-common.js';
import { preload } from './test-helpers/checks-phase.js';
import { childEndedWithin, killStillRunning, type LiveVat, pidWrittenTo, startVat, within } from './test-helpers/live-vat.js';

/** How long a run the supervisor SIGKILLs may take to be gone: headroom for a loaded runner. */
const KILL_BOUND_MS = 5000;

const context = createSuiteContext('vat-private-store-ended-', import.meta.url);
const scratch = useScratchTmpdir('vat-scratch-private-store-');
let cwd = '';
let running: LiveVat | undefined;
let asking: number | undefined;

beforeAll(() => {
  context.setup();
  cwd = safePath.join(context.createTempDir(), 'corpus');
  writeCleanCorpus(cwd, DATA_CONFIG);
  commitTestFixture(cwd);
});

afterEach(() => {
  killStillRunning(running, asking);
  running = undefined;
  asking = undefined;
});

afterAll(() => context.cleanup());

/** Every private store directory under this case's temporary directory, at any depth. */
function privateStores(): string[] {
  return fs.readdirSync(scratch(), { recursive: true }).map(String).filter((name) => /vat-private-store-[^/\\]*$/u.test(name));
}

/** Start a query whose store pushes its rows out, under a preload. */
function startEvictedQuery(args: readonly string[], preloaded: string, env: NodeJS.ProcessEnv = {}): LiveVat {
  return startVat(cwd, ['resources', 'query', ...args, NODES_SQL], {
    nodeOptions: [preload(preloaded)],
    env: { ...env, VAT_CACHE_DIR: safePath.join(scratch(), 'cache'), [TEST_EVICT_ROW_SET_ENV]: '1' },
  });
}

/** What a supervised run has written to its progress log so far. */
function progressSoFar(): string {
  const log = fs.readdirSync(scratch(), { recursive: true }).map(String).find((name) => name.endsWith('progress.jsonl'));
  return log === undefined ? '' : fs.readFileSync(safePath.join(scratch(), log), 'utf-8');
}

// Not on Windows, where a signal sent to a pid is a TerminateProcess that runs no handler.
it.skipIf(process.platform === 'win32').each([
  ['by the run itself', []],
  ['by its supervisor', ['--budget', '600']],
])('removed %s, which dies of the SIGTERM', async (_by, budget) => {
  const supervised = budget.length > 0;
  const pidFile = safePath.join(scratch(), 'asking.pid');
  running = startEvictedQuery(budget, 'stall-in-private-store.mjs', { TEST_CHILD_PID_FILE: pidFile, TEST_CHILD_MAX_STALL_MS: '60000' });
  asking = await pidWrittenTo(pidFile);
  expect(asking === running.process.pid, 'the premise: only a supervised run asks in a child').toBe(!supervised);
  expect(privateStores(), 'the premise: the private file exists now').toHaveLength(1);
  // The preload parks the run once its first file is computed again.
  if (supervised) expect(await within(KILL_BOUND_MS, () => progressSoFar().includes('"recomputed"')), progressSoFar()).toBe(true);

  running.process.kill('SIGTERM');

  const ending = await running.ended;
  expect(await childEndedWithin(KILL_BOUND_MS, running, asking)).toBe(true);
  expect(ending.signal, ending.stderr).toBe('SIGTERM');
  expect(privateStores()).toEqual([]);
});

// The copy into the run database is synchronous, so a signal during it waits for the event loop.
it.skipIf(process.platform === 'win32')('dies of a SIGTERM that comes during the copy out of the private file, before it answers', async () => {
  running = startEvictedQuery([], 'end-in-private-copy.mjs', { TEST_COPY_ENDING: 'SIGTERM' });

  const ending = await running.ended;
  expect(ending.signal, ending.stdout).toBe('SIGTERM');
  expect(ending.stdout).toBe('');
  expect(privateStores()).toEqual([]);
});

it('is removed when the process exits during the copy', async () => {
  running = startEvictedQuery([], 'end-in-private-copy.mjs', { TEST_COPY_ENDING: 'exit' });

  const ending = await running.ended;
  expect(ending.code, ending.stderr).toBe(70);
  expect(privateStores()).toEqual([]);
});
