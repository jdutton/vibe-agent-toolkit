/**
 * Which stored per-file rows each verb reads when nothing it runs names one, asked through the
 * command: `query`, and `check` narrowed by `--check`, leave them in the store; a full `check` reads
 * them all, so only it notices a lost one. What the two reads are is
 * `projection-query-path-hit.integration.test.ts`.
 */

import { VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as YAML from 'yaml';

import { checkCommand } from '../../src/commands/resources/check.js';
import { queryCommand } from '../../src/commands/resources/query.js';
import { ask, onStore, PATHS, queryLaneDirs, TREE_A } from '../helpers/query-lane-asks.js';
import { captureCommand } from '../helpers/stdout-capture.js';

const CHECK_NAME = 'no-such-path';

/** The one check the project declares: over paths alone, and finding nothing. */
const CONFIG = YAML.stringify({
  resources: { checks: { [CHECK_NAME]: { description: 'No file of this name', sql: "SELECT path FROM resource_realizations WHERE path = 'absent.md'" } } },
});

const dirs = queryLaneDirs();
let cache = '';
let tree = '';

beforeAll(async () => {
  cache = dirs.freshCache();
  tree = dirs.plantTree({ ...TREE_A, 'vibe-agent-toolkit.config.yaml': CONFIG });
  await ask(tree, PATHS);
});
beforeEach(() => {
  vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
  onStore(cache, (database) => database.exec('DELETE FROM "skill_text_facts"'));
});
afterAll(() => {
  vi.unstubAllEnvs();
  dirs.removeAll();
});

/** Run a verb in this process and read where its document says the population came from. */
async function populationOf(run: () => Promise<void>): Promise<unknown> {
  const { exited, stdout } = await captureCommand(run);
  // The first document is the command's: the stubbed exit throws into its catch, which writes another.
  const document = YAML.parseAllDocuments(stdout)[0]?.toJS() as { status: string; data: { population: unknown } };
  expect({ exited, status: document.status }).toEqual({ exited: 0, status: 'ok' });
  return document.data.population;
}

describe('a verb whose statements name paths alone, over a store that lost its skill-text rows', () => {
  it('query is served from the store', async () => {
    expect(await populationOf(() => queryCommand(PATHS, tree, {}))).toBe('store');
  });

  it('check --check is served from the store', async () => {
    expect(await populationOf(() => checkCommand(tree, { check: [CHECK_NAME], budget: '0' }))).toBe('store');
  });

  it('a full check populates again', async () => {
    expect(await populationOf(() => checkCommand(tree, { budget: '0' }))).toBe('derived');
  });
});
