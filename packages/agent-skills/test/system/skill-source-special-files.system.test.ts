/**
 * A skill source holding a named pipe: refused as the source's, never waited on and never left out
 * of the staged copy in silence.
 *
 * System tier: the pipe is made by spawning `mkfifo`. POSIX only.
 */
import { execFileSync } from 'node:child_process';
import { readdirSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { resolveExecutable } from '@vibe-agent-toolkit/utils/testing';
import { expect, it } from 'vitest';

import { resolvePathSource } from '../../src/skill-source/sources/path-source.js';
import { SKILL_SOURCE_UNREADABLE_CODE } from '../../src/skill-source/stage.js';
import { useSkillSourceSuite } from '../skill-source/test-helpers.js';
import { useScratchTmpdir } from '../test-helpers.js';

useScratchTmpdir('vat-scratch-pipe-');
const suite = useSkillSourceSuite('vat-source-pipe-');

it.skipIf(process.platform === 'win32')('refuses a skill source holding a named pipe, naming it, and stages nothing', async () => {
  const source = safePath.join(suite.root, 'plugin');
  mkdirSyncReal(source);
  writeFileSync(safePath.join(source, 'SKILL.md'), '# skill');
  execFileSync(resolveExecutable('mkfifo'), [safePath.join(source, 'pipe')]);

  await expect(resolvePathSource('./plugin', suite.ctx)).rejects.toMatchObject({
    code: SKILL_SOURCE_UNREADABLE_CODE,
    message: expect.stringContaining('/plugin/pipe') as unknown,
  });
  expect(readdirSync(suite.ctx.stagingRoot)).toEqual([]);
});
