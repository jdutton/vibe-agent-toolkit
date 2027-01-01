/**
 * A link with `%00` in it names a file that cannot be there: a command says it is not found, and finishes. Every command reads a
 * link by one function, and `resolve-local-href.test.ts` in resources has what that makes of it.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, expect, it } from 'vitest';

import { runVat, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

const scratch = tempDirTracker('vat-link-to-a-null-byte-');
afterAll(() => { scratch.cleanupAll(); });

it('is a link whose target is missing', async () => {
  const temp = scratch.create();
  const cwd = safePath.join(temp, 'project');
  writeFileTree(cwd, {
    'vibe-agent-toolkit.config.yaml': JSON.stringify({ skills: { include: ['skills/*/SKILL.md'] } }),
    'skills/one/SKILL.md': skillText('one', '[it](x%00.md)'),
  });
  commitTestFixture(cwd);

  const { status, said, findings } = await runVat(['audit', '.'], { cwd, out: safePath.join(cwd, 'dist'), cache: safePath.join(temp, 'cache') });

  expect(status, said).toBe(1);
  expect(findings).toContainEqual(expect.objectContaining({ severity: 'error', code: 'LINK_MISSING_TARGET', link: 'x%00.md' }));
});
