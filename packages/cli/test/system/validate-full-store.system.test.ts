/**
 * `vat validate` over a store that pushes out the rows its checks count on, whose bound is 300 s
 * without progress and cannot be raised: it finishes, though computing the rows again takes far
 * longer, because it reports each file. The clock is `slow-recompute-clock.mjs`'s, never real time.
 */

import { TEST_EVICT_ROW_SET_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { DEFAULT_BUDGET_SECONDS } from '../../src/commands/resources/check-supervisor.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { createSuiteContext, fs, safePath } from './test-common.js';
import { checksPhase, preload, vat, writeConfig } from './test-helpers/checks-phase.js';

/** One file's time: inside the bound, two of them past it. */
const FILE_MS = DEFAULT_BUDGET_SECONDS * 1000 - 10_000;

const context = createSuiteContext('vat-validate-full-store-', import.meta.url);
beforeAll(() => context.setup());
afterAll(() => context.cleanup());

it('finishes with its checks run, each file computed again inside the bound and all of them past it', () => {
  const cwd = safePath.join(context.createTempDir(), 'tree');
  writeCorpus(cwd, {
    'README.md': '# Tree\n',
    'package.json': '{"name": "tree", "private": true}\n',
    'packages/a/package.json': '{"name": "a", "private": true}\n',
  });
  writeConfig(cwd, [['named', "SELECT path FROM data__values WHERE pointer = '/name' AND value = 'a'", 'warning']]);
  commitTestFixture(cwd);
  const steps = context.createTempDir();

  const run = vat(cwd, ['validate'], {
    NODE_OPTIONS: preload('slow-recompute-clock.mjs'),
    TEST_STEP_DIR: steps,
    TEST_FILE_MS: String(FILE_MS),
    VAT_CACHE_DIR: context.createTempDir(),
    [TEST_EVICT_ROW_SET_ENV]: '1',
  });

  expect(run.error, run.stderr).toBeUndefined();
  expect(run.findings.filter(({ code }) => code === 'CUSTOM:named'), run.stderr).toHaveLength(1);
  expect(checksPhase(run).status).toBe('findings');
  expect(run.status).toBe(0);
  expect(fs.readFileSync(safePath.join(steps, 'started'), 'utf-8').length * FILE_MS, 'the premise: past the bound').toBeGreaterThan(DEFAULT_BUDGET_SECONDS * 1000);
});
