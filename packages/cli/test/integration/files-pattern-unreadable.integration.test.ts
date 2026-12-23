/**
 * A directory a skill's `files:` pattern must search and the OS will not list.
 *
 * A build must stop: the skill would ship without files nobody could name. `vat skills validate`
 * already stops at any directory it cannot list, so it stops here too. `vat audit` reads trees it
 * does not own, so there it is one finding on the skill that names the pattern, and every other
 * finding of the run stays.
 */

import fs from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { CANNOT_DENY_READS } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { executeCli } from '../system/test-helpers/cli-runner.js';
import { binPath, runAudit, writerUnder } from '../test-helpers.js';

const UNREADABLE_CODE = 'SCAN_PATH_UNREADABLE';
/** Filed on `description: Short.` by the config-aware lane only. */
const OTHER_CODE = 'DESCRIPTION_TOO_VAGUE';
const SHIPPER = 'skills/shipper/SKILL.md';
const NEIGHBOUR = 'skills/neighbour/SKILL.md';

const skillMd = (name: string): string => `---\nname: ${name}\ndescription: Short.\n---\n\n# ${name}\n\nBody.\n`;

/** A project where each of `shippers` has a pattern over `base`, whose `locked/` nobody may list. */
function lockedProject(base: string, shippers: readonly string[]): string {
  const root = fs.mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-files-unreadable-'));
  const files: Record<string, string> = {
    'vibe-agent-toolkit.config.yaml': [
      'skills:',
      '  include:',
      '    - "skills/*/SKILL.md"',
      '  config:',
      '    unused: {}',
      ...shippers.flatMap((name) => [`    ${name}:`, '      files:', `        - source: "${base}/**/*"`, '          dest: data']),
      '',
    ].join('\n'),
    [SHIPPER]: skillMd('shipper'),
    [NEIGHBOUR]: skillMd('neighbour'),
    [`${base}/seen.json`]: '{}\n',
    [`${base}/locked/unseen.json`]: '{}\n',
  };
  const write = writerUnder(root);
  for (const [rel, body] of Object.entries(files)) write(rel, body);
  fs.chmodSync(safePath.join(root, base, 'locked'), 0o000);
  return root;
}

function removeProject(root: string, base: string): void {
  // The mode first: a directory nobody may list cannot be emptied.
  fs.chmodSync(safePath.join(root, base, 'locked'), 0o755);
  fs.rmSync(root, { recursive: true, force: true });
}

/** The exit code of `vat skills <verb>` in `cwd`, and the code of its refusal. */
function skillsVerb(verb: string, cwd: string): { status: number | null; refusal: string | undefined } {
  const { status, stdout } = executeCli(binPath, ['skills', verb], { cwd });
  return { status, refusal: (parseYaml(stdout) as { error?: { code?: string } }).error?.code };
}

const STOPPED = { status: 2, refusal: 'INPUT_UNREADABLE' };

// `dist/` is build output, which the link-graph crawl never enters, so for the skills verbs only the
// pattern meets it. `assets/` is project content, which that crawl lists as well.
describe.skipIf(CANNOT_DENY_READS).each(['dist/gen', 'assets/gen'])('an unreadable directory under a files: pattern over %s', (base) => {
  const lockedRel = `${base}/locked`;
  let projectDir: string;

  beforeAll(() => {
    projectDir = lockedProject(base, ['shipper']);
  });

  afterAll(() => {
    removeProject(projectDir, base);
  });

  it('vat audit files it once, on that directory, and keeps every other finding', async () => {
    const results = await runAudit(projectDir);

    const issues = results.flatMap((result) => result.issues);
    expect(issues.filter(({ code }) => code === UNREADABLE_CODE).map(({ location, severity }) => ({ location, severity })))
      .toEqual([{ location: lockedRel, severity: 'warning' }]);
    expect(issues.filter(({ code }) => code === OTHER_CODE).map(({ location }) => location).sort((a, b) => String(a).localeCompare(String(b))))
      .toEqual([NEIGHBOUR, SHIPPER]);
  });

  it('vat audit files it on the skill whose pattern it is, naming the pattern and no absolute path', async () => {
    const results = await runAudit(projectDir);

    const holder = results.find((result) => result.issues.some(({ code }) => code === UNREADABLE_CODE));
    expect(holder?.type).toBe('agent-skill');
    expect(holder?.path.endsWith(SHIPPER)).toBe(true);
    const message = holder?.issues.find(({ code }) => code === UNREADABLE_CODE)?.message ?? '';
    expect(message).toContain(`${base}/**/*`);
    expect(message).toContain('EACCES');
    expect(message).not.toContain(projectDir);
  });

  it.each(['validate', 'build'])('vat skills %s stops', (verb) => {
    expect(skillsVerb(verb, projectDir)).toEqual(STOPPED);
  });
});

describe.skipIf(CANNOT_DENY_READS)('an unreadable directory the skills of a project share', () => {
  const base = 'assets/gen';

  // The rule the pattern's case follows: this verb never judges a project it could not list.
  it('stops vat skills validate with no pattern over it', () => {
    const root = lockedProject(base, []);
    try {
      expect(skillsVerb('validate', root)).toEqual(STOPPED);
    } finally {
      removeProject(root, base);
    }
  });

  it('is one vat audit finding when two skills name it', async () => {
    const root = lockedProject(base, ['shipper', 'neighbour']);
    try {
      const issues = (await runAudit(root)).flatMap((result) => result.issues);
      expect(issues.filter(({ code }) => code === UNREADABLE_CODE).map(({ location }) => location)).toEqual([`${base}/locked`]);
    } finally {
      removeProject(root, base);
    }
  });
});
