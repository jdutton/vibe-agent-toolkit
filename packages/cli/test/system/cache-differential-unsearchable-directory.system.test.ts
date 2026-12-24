/**
 * A tracked directory the run may list but not search (mode 444): `git add` still exits 0 with the
 * tree unchanged, so only opening each file says it cannot be read. A rebuild over a store primed
 * while the directory was open, a cold run and the warm run after the rebuild say so alike, for
 * `vat resources validate` and `vat resources check`, and `check` as a store-off run does.
 */

import { appendFileSync, chmodSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { PROJECTION_STORE_ENV, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { GATE_FIXTURE, restoreDirectoryModes, VERBS } from '../helpers/cache-differential.js';
import { commitTestFixture, writeCorpus } from '../test-helpers.js';

import { createSuiteContext, executeCli } from './test-common.js';

const SHUT = 'docs/shut';
const context = createSuiteContext('vat-unsearchable-', import.meta.url);

/** The files a report says could not be read. */
function unreadableIn(document: unknown): (string | undefined)[] {
  const { findings } = document as { findings: { code: string; location?: string }[] };
  return findings.filter(({ code }) => code === 'RESOURCE_UNREADABLE').map(({ location }) => location);
}

beforeAll(context.setup);
afterAll(context.cleanup);

describe('a tracked directory that cannot be searched', () => {
  // Windows has no mode bits to clear, and root searches a 444 directory anyway.
  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0).each([
    // Store-off, `validate` drops the file without a word (docs/contributing/known-defects.md).
    { name: 'validate', offAgrees: false },
    { name: 'check', offAgrees: true },
  ] as const)('is reported alike cold, rebuilt and warm: resources $name', async ({ name, offAgrees }) => {
    const verb = VERBS[name];
    const root = writeCorpus(context.createTempDir(), {
      ...GATE_FIXTURE,
      [`${SHUT}/inside.md`]: '# Inside\n\nSee [one](../one.md).\n',
      'vibe-agent-toolkit.config.yaml': 'resources:\n  checks:\n    states:\n      description: What each file is held as\n      sql: "SELECT path, contentState FROM resource_realizations WHERE isDirectory = 0 AND path LIKE \'docs/%\' ORDER BY path"\n',
    });
    commitTestFixture(root);
    const store = context.createTempDir();
    const run = async (cache: string, selection: string): Promise<{ status: number | null; document: unknown }> => {
      const result = await executeCli(context.binPath, [...verb.args], { cwd: root, env: { [VAT_CACHE_DIR_ENV]: cache, [PROJECTION_STORE_ENV]: selection } });
      return { status: result.status, document: verb.normalize(verb.parse(result.stdout) as Record<string, unknown>) };
    };
    try {
      await run(store, 'sqlite');
      appendFileSync(safePath.join(root, 'docs/two.md'), '\nEdited.\n');
      const edited = await run(context.createTempDir(), 'sqlite');
      chmodSync(safePath.join(root, SHUT), 0o444);

      const rebuilt = await run(store, 'sqlite');
      const warm = await run(store, 'sqlite');
      const cold = await run(context.createTempDir(), 'sqlite');
      const off = await run(context.createTempDir(), 'off');

      expect(unreadableIn(edited.document), 'the edit alone').toEqual([]);
      expect(unreadableIn(cold.document), 'the shut directory').toEqual([`${SHUT}/inside.md`]);
      expect(rebuilt, 'rebuilt').toEqual(cold);
      expect(warm, 'warm').toEqual(cold);
      if (offAgrees) expect(cold, 'cold').toEqual(off);
    } finally {
      restoreDirectoryModes(root);
    }
  });
});
