/** A link with `%00` in it names a file that cannot be there: every command says it is not found, and finishes. */

import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, expect, it } from 'vitest';

import { type Run, runVat, skillText } from '../helpers/shipped-bytes.js';
import { commitTestFixture } from '../test-helpers.js';

import { writeFileTree } from './test-common.js';

const scratch = tempDirTracker('vat-link-to-a-null-byte-');
const SKILLS = { skills: { include: ['skills/*/SKILL.md'] }, resources: { collections: { all: { include: ['skills/**/*.md'] } } } };
let temp = '';
const vat = (project: string, ...args: string[]): Promise<Run> => runVat(args, { cwd: safePath.join(temp, project), out: safePath.join(temp, project, 'dist'), cache: safePath.join(temp, 'cache') });

beforeAll(() => {
  temp = scratch.create();
  for (const [project, config] of [['declared', SKILLS], ['plain', {}]] as const) {
    writeFileTree(safePath.join(temp, project), {
      'vibe-agent-toolkit.config.yaml': JSON.stringify(config),
      '.gitignore': 'dist/\n',
      'skills/one/SKILL.md': skillText('one', '[it](x%00.md)'),
    });
    commitTestFixture(safePath.join(temp, project));
  }
});
afterAll(() => { scratch.cleanupAll(); });

it.each([
  ['declared', 'LINK_BROKEN_FILE', 'resources', 'validate'],
  ['declared', 'LINK_MISSING_TARGET', 'skills', 'validate'],
  ['declared', 'LINK_MISSING_TARGET', 'skills', 'build'],
  ['declared', 'LINK_MISSING_TARGET', 'audit', '.'],
  ['plain', 'LINK_INTEGRITY_BROKEN', 'audit', '.'],
])('%s project: %s from %s %s', async (project, code, ...args) => {
  const { status, said, findings } = await vat(project, ...args);
  expect(status, said).toBe(1);
  expect(findings).toContainEqual(expect.objectContaining({ severity: 'error', code, link: 'x%00.md' }));
});
