/**
 * `--warn-unreferenced-files` asks its question of every skill the audit meets: one a config declares
 * and one it does not, named or found from above.
 */
import { safePath } from '@vibe-agent-toolkit/utils';
import { tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { runAudit, writerUnder } from '../../test-helpers.js';

const scratch = tempDirTracker('audit-unreferenced-');
let root: string;

beforeAll(() => {
  root = scratch.create();
  const write = writerUnder(root);
  write('vibe-agent-toolkit.config.yaml', 'skills:\n  include: ["skills/declared/SKILL.md"]\n');
  for (const name of ['declared', 'other']) {
    write(`skills/${name}/SKILL.md`, `---\nname: ${name}\ndescription: Turns a list of numbers into a table when asked.\n---\n\n# S\n`);
    write(`skills/${name}/orphan.md`, '# Nothing links this\n');
  }
});

afterAll(() => {
  scratch.cleanupAll();
});

/** Where each unreferenced file is, by an audit of `target`. */
async function unreferenced(target: string, warnUnreferencedFiles: boolean): Promise<(string | undefined)[]> {
  const results = await runAudit(safePath.join(root, target), { warnUnreferencedFiles });
  return results.flatMap(({ issues }) => issues).filter(({ code }) => code === 'SKILL_UNREFERENCED_FILE').map(({ location }) => location);
}

describe('vat audit --warn-unreferenced-files', () => {
  it('checks a declared skill and an undeclared one alike, from above', async () => {
    expect(await unreferenced('.', true)).toEqual(['skills/declared/orphan.md', 'skills/other/orphan.md']);
  });

  it.each(['skills/declared/SKILL.md', 'skills/other/SKILL.md'])('checks %s when it is named', async (skill) => {
    expect(await unreferenced(skill, true)).toEqual(['orphan.md']);
  });

  it('says nothing of them unless asked', async () => {
    expect(await unreferenced('.', false)).toEqual([]);
  });
});
