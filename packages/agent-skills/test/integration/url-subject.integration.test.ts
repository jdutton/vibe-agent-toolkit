/**
 * A skill under test named by a url whose query VAT hides. Two such urls have one name, and what a
 * run finds or keeps by that name must not go from one to the other.
 */
import { existsSync, readdirSync } from 'node:fs';

import { SKILL_TEST_REFUSAL_BY_ERROR_CODE } from '@vibe-agent-toolkit/schema';
import { hideUrlSecrets, safePath } from '@vibe-agent-toolkit/utils';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { BootstrapNeededError } from '../../src/skill-test/failure-reason.js';
import { runSkillTestHarness, type RunHarnessOptions, type RunHarnessResult } from '../../src/skill-test/run-harness.js';
import { makeBareRepoWithSkill, rejectionOf, setupSkillSourceTestSuite, stubGitUrls } from '../skill-source/test-helpers.js';
import { skillMd, writeEvalSuite } from '../skill-test/eval-fixture.js';
import { makeHarnessFakeSpawn } from '../skill-test/spawn-stub.js';
import { useScratchTmpdir } from '../test-helpers.js';

// ⛔ Disposal paths: TMPDIR / TEMP / TMP point at a scratch tree for every test (and every child
// a test spawns), so neither the run nor a mutation of its cleanup can reach the real temp dir.
useScratchTmpdir('vat-scratch-url-subject-');

vi.mock('../../src/skill-test/preflight.js', async (io) => (await import('../skill-test/preflight-stub.js')).passingPreflight(io));

const suite = setupSkillSourceTestSuite('vat-url-subject-');
const urlOf = (name: string): string => `https://host.invalid/get?token=${name}&file=skill.git`;
const PLAIN = 'https://host.invalid/team/skill.git';
const suiteFor = (name: string): unknown[] => [{ id: `eval-of-${name}`, prompt: 'Say hello.', expectations: ['Says hello.'] }];

/** Two repositories that ship no eval suite, and one that ships its own. */
let repos: Record<'alpha' | 'beta' | 'shipping', ReturnType<typeof makeBareRepoWithSkill>>;

beforeAll(() => {
  const skillContent = skillMd('skill', 'A skill named by a url.');
  repos = {
    alpha: makeBareRepoWithSkill({ skillContent }),
    beta: makeBareRepoWithSkill({ skillContent: `${skillContent}\nBeta.\n` }),
    shipping: makeBareRepoWithSkill({ skillContent, beforeCommit: (work) => writeEvalSuite(safePath.join(work, 'evals', 'evals.json'), 'skill', suiteFor('shipping')) }),
  };
});
afterAll(() => {
  for (const { cleanup } of Object.values(repos)) cleanup();
});

beforeEach(() => {
  suite.beforeEach();
  stubGitUrls(safePath.join(suite.root, 'home'), [
    ...Object.entries(repos).map(([name, { bareUrl }]) => [urlOf(name), bareUrl] as const),
    [PLAIN, repos.alpha.bareUrl],
  ]);
});
afterEach(() => {
  vi.unstubAllEnvs();
  suite.afterEach();
});

/** Test the skill at `url`, keeping its harness directory under one base for every run of the test. */
function run(url: string, extra: Partial<RunHarnessOptions> = {}): Promise<RunHarnessResult> {
  return runSkillTestHarness({
    subject: `url:${url}`,
    subjectSource: { url },
    subjectInPlace: false,
    repoRoot: safePath.join(suite.root, 'project'),
    workdir: safePath.join(suite.root, 'work'),
    keep: true,
    acknowledgedRunsSkillCode: true,
    allowUnverifiedSkillSource: true,
    spawn: makeHarnessFakeSpawn().spawn,
    ...extra,
  });
}

const evalsOf = (result: RunHarnessResult): unknown => ('evals' in result ? result.evals?.map(({ id }) => id) : undefined);
/** Every name under the suite root that Windows cannot hold for what stands in for a query. */
const namesWithAQuery = (): string[] => readdirSync(suite.root, { recursive: true, encoding: 'utf8' }).filter((name) => /[?*]/.test(name));

describe('a skill named by a url with a query', () => {
  it.each([['a run', {}], ['a dry run', { dryRun: true }]])('is refused without --evals when it ships no suite, and no suite is started for it: %s', async (_what, extra) => {
    const error = await rejectionOf(() => run(urlOf('alpha'), extra));

    expect(error).toMatchObject({ code: 'SKILL_TEST_EVALS_REQUIRED', message: expect.stringMatching(/--evals/) });
    expect(SKILL_TEST_REFUSAL_BY_ERROR_CODE.SKILL_TEST_EVALS_REQUIRED).toBe('USAGE_INVALID');
    expect(error.message).not.toMatch(/alpha/);
    expect(existsSync(safePath.join(suite.root, 'project'))).toBe(false);
    expect(namesWithAQuery()).toEqual([]);
  });

  it('is graded with the suite --evals names', async () => {
    const evalsSubpath = writeEvalSuite(safePath.join(suite.root, 'mine', 'evals.json'), 'skill', suiteFor('alpha'));
    expect(evalsOf(await run(urlOf('alpha'), { evalsSubpath }))).toEqual(['eval-of-alpha']);
  });

  it('is graded with the suite it ships', async () => {
    expect(evalsOf(await run(urlOf('shipping')))).toEqual(['eval-of-shipping']);
  });

  it('shares no harness directory with another such url', async () => {
    const evalsSubpath = writeEvalSuite(safePath.join(suite.root, 'mine', 'evals.json'), 'skill', suiteFor('either'));

    const alpha = await run(urlOf('alpha'), { evalsSubpath });
    const beta = await run(urlOf('beta'), { evalsSubpath });

    expect(beta.harnessPath).not.toBe(alpha.harnessPath);
    expect(existsSync(alpha.harnessPath)).toBe(true);
    expect(`${alpha.harnessPath}${beta.harnessPath}`).not.toMatch(/token|alpha|beta/);
    expect(namesWithAQuery()).toEqual([]);
  });
});

// `url:https:` cannot be a directory's name on Windows, so no suite can be started there.
it.skipIf(process.platform === 'win32')('starts a suite for a url without one at the path it prints, and uses it from then on', async () => {
  const error = await rejectionOf(() => run(PLAIN));

  expect(error).toBeInstanceOf(BootstrapNeededError);
  const { expectedPath } = error as unknown as BootstrapNeededError;
  // As the CLI prints it.
  expect(hideUrlSecrets(error.message, [PLAIN])).toContain(expectedPath);
  expect(existsSync(expectedPath)).toBe(true);

  writeEvalSuite(expectedPath, 'skill', suiteFor('plain'));
  expect(evalsOf(await run(PLAIN))).toEqual(['eval-of-plain']);
});
