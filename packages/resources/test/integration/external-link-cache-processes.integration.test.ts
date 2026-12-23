/** Two processes that check links at the same time share one cache file, and neither loses the other's results. */

import { type ChildProcess, fork } from 'node:child_process';
import { once } from 'node:events';

import { safePath } from '@vibe-agent-toolkit/utils';
import { atLeastTierTimeout } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, expect, inject, it } from 'vitest';

import { ExternalLinkCache } from '../../src/external-link-cache.js';
import { setupTempDirTestSuite } from '../test-helpers.js';

const CHILD_SCRIPT = safePath.join(import.meta.dirname, '..', 'helpers', 'external-link-cache-child.ts');
const PACKAGE_DIR = safePath.resolve(import.meta.dirname, '..', '..');
const NAMES = ['one', 'two'];
const RESULTS_EACH = 40;
/** Only stops a runaway child: its end is then what the test reports. */
const CHILD_BOUND_MS = 25_000;

/** The child's next message; its end without one is a failure, never a wait. */
async function heard(child: ChildProcess, expected: string): Promise<void> {
  const ended = new AbortController();
  try {
    const [message] = (await Promise.race([
      once(child, 'message', { signal: ended.signal }),
      once(child, 'exit', { signal: ended.signal }).then(() => ['its end']),
    ])) as [unknown];
    if (message !== expected) throw new Error(`expected "${expected}" from the child, got ${String(message)}`);
  } finally {
    ended.abort();
  }
}

const suite = setupTempDirTestSuite('link-cache-processes-');
beforeEach(suite.beforeEach);
afterEach(suite.afterEach);

it('keeps every result of two processes that store at the same time', async () => {
  const children = NAMES.map((name) =>
    fork(CHILD_SCRIPT, [suite.tempDir, name, String(RESULTS_EACH)], {
      cwd: PACKAGE_DIR,
      execArgv: ['--import', 'tsx'],
      timeout: CHILD_BOUND_MS,
    }),
  );
  try {
    await Promise.all(children.map((child) => heard(child, 'ready')));
    const stored = children.map((child) => heard(child, 'stored'));
    for (const child of children) child.send('go');
    await Promise.all(stored);
    // One after the other: only a write that overlaps another process's can still be lost.
    for (const child of children) {
      const ended = once(child, 'exit');
      child.send('go');
      expect(await ended).toEqual([0, null]);
    }
  } finally {
    for (const child of children) child.kill();
  }

  const { total } = await new ExternalLinkCache(suite.tempDir).getStats();
  expect(total).toBe(NAMES.length * (RESULTS_EACH + 1));
}, atLeastTierTimeout(inject('tierTestTimeout'), CHILD_BOUND_MS + 5000));
