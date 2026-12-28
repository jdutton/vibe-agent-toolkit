/**
 * Runs a part of a stub gate for real: the exit code is what CI reads, so each way a step can go
 * wrong must reach it.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { safeExecResult } from '@vibe-agent-toolkit/utils/process';
import { NODE_EXECUTABLE } from '@vibe-agent-toolkit/utils/testing';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { parse as parseYaml, stringify } from 'yaml';

import { PROJECT_ROOT } from '../../src/common.js';
import { type GatePartGroup, HEAP_GUARD_WORKFLOW_PATH } from '../../src/gate-parts.js';
import { renderValidateWorkflow } from '../../src/generate-workflow.js';
import { runGatePart } from '../../src/validate-part.js';
import { cleanupTestTempDir, createTestTempDir } from '../test-helpers.js';

const GROUPS: readonly GatePartGroup[] = [
  { name: 'one', phases: ['First', 'Second'], shards: 1 },
  { name: 'two', phases: ['Other'], shards: 1 },
];

interface StubPhase {
  name: string;
  parallel?: boolean;
  steps: Array<{ name: string; command: string; runScope?: string }>;
}

describe('runGatePart', () => {
  let dir: string;
  let trace: string;

  beforeEach(() => {
    dir = createTestTempDir({ prefix: 'validate-part-' });
    trace = safePath.join(dir, 'trace');
    writeFileSync(
      safePath.join(dir, 'step.mjs'),
      "import { appendFileSync } from 'node:fs';\n" +
        `appendFileSync(${JSON.stringify(trace)}, process.argv[2] + ' ');\n` +
        "if (process.argv[3] === 'kill') process.kill(process.pid, 'SIGKILL');\n" +
        "if (process.argv[3] === 'slow') setTimeout(() => {}, 600_000);\n" +
        "else process.exitCode = Number(process.argv[3] ?? 0);\n" +
        "console.log('output of ' + process.argv[2]);\n",
    );
    // Where vibe-validate writes a failed step's output.
    vi.stubEnv('VV_TEMP_DIR', dir);
    vi.stubEnv('CI', '1');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
    cleanupTestTempDir(dir);
  });

  /** A step that records its name, then exits with `outcome` or kills itself. */
  const step = (name: string, outcome = '0'): StubPhase['steps'][number] => ({
    name,
    command: `"${toForwardSlash(NODE_EXECUTABLE)}" "${safePath.join(dir, 'step.mjs')}" ${name} ${outcome}`,
    runScope: 'ci',
  });
  const run = (part: string | undefined, phases: StubPhase[]): Promise<number> => {
    const config = safePath.join(dir, 'vibe-validate.config.yaml');
    writeFileSync(config, stringify({ validation: { phases } }));
    return runGatePart(config, part, GROUPS);
  };
  const ran = (): string => (existsSync(trace) ? readFileSync(trace, 'utf8').trim() : '');
  const phases = (a: string, b = '0'): StubPhase[] => [
    { name: 'First', steps: [step('a', a), step('b', b)] },
    { name: 'Second', steps: [step('c')] },
    { name: 'Other', steps: [step('d')] },
  ];

  it('runs its own phases in config order and no other part\'s', async () => {
    expect(await run('one', phases('0'))).toBe(ExitCode.OK);
    expect(ran()).toBe('a b c');
  });

  it.each(['3', 'kill'])('stops at a step that ends with %s, and fails', async (outcome) => {
    expect(await run('one', phases(outcome))).toBe(ExitCode.FINDINGS);
    expect(ran()).toBe('a');
  });

  it('blames the step of a parallel phase that failed, not a sibling it stopped, and keeps its output', async () => {
    const logged = vi.spyOn(console, 'log');
    const parallel = [{ name: 'Other', parallel: true, steps: [step('x', 'slow'), step('y', '1')] }, ...phases('0').slice(0, 2)];
    expect(await run('two', parallel)).toBe(ExitCode.FINDINGS);
    const blamed = logged.mock.calls.join('\n').match(/✗ \w+ \(/gu);
    logged.mockRestore();
    expect(blamed).toEqual(['✗ y (']);
    const printed = safeExecResult(
      NODE_EXECUTABLE,
      ['--import', 'tsx', safePath.join(PROJECT_ROOT, 'packages/dev-tools/src/print-failed-step-output.ts')],
      { cwd: PROJECT_ROOT, env: { ...process.env, VV_TEMP_DIR: dir } },
    );
    expect(printed.stdout.toString()).toContain('output of y');
  });

  it('runs nothing outside CI, where the CI-only steps would be skipped as passed', async () => {
    vi.stubEnv('CI', undefined);
    expect(await run('one', phases('0'))).toBe(ExitCode.ERROR);
    expect(ran()).toBe('');
  });

  it('runs nothing for a part that does not exist, or a config the parts do not cover', async () => {
    expect(await run('three', phases('0'))).toBe(ExitCode.ERROR);
    expect(await run(undefined, phases('0'))).toBe(ExitCode.ERROR);
    expect(await run('one', [...phases('0'), { name: 'Stray', steps: [step('s')] }])).toBe(ExitCode.ERROR);
    expect(await run('one', phases('0').slice(1))).toBe(ExitCode.ERROR);
    expect(ran()).toBe('');
  });
});

// win32: the job runs on ubuntu-latest, under bash.
describe.skipIf(process.platform === 'win32').each([
  ['All Validation Passed', 'validate', renderValidateWorkflow({ nodeVersions: ['24'], os: ['ubuntu-latest'], failFast: false })],
  ['Vitest heap-budget guard', 'measure', readFileSync(safePath.join(PROJECT_ROOT, HEAP_GUARD_WORKFLOW_PATH), 'utf8')],
])('the "%s" script', (name, needed, workflow) => {
  const { jobs } = parseYaml(workflow) as { jobs: Record<string, { name: string; steps: Array<{ run?: string }> }> };
  const script = Object.values(jobs).find((job) => job.name === name)?.steps[0]?.run ?? '';

  it.each([
    ['success', 0],
    ['failure', 1],
    ['cancelled', 1],
    ['skipped', 1],
    ['', 1],
  ])('given "%s" exits %i', (result, status) => {
    const rendered = script.replaceAll(`\${{ needs.${needed}.result }}`, result);
    expect(rendered).not.toBe(script);
    expect(rendered).not.toContain('${{');
    expect(safeExecResult('bash', ['-e', '-c', rendered]).status).toBe(status);
  });
});
