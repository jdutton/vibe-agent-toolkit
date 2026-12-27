/**
 * The CI split must fail closed: each case plants one way for a phase, a part or a shard to go
 * unrun and expects a finding that names it.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { PROJECT_ROOT } from '../src/common.js';
import {
  findPartProblems,
  findWorkflowPartProblems,
  GATE_PART_GROUPS,
  type GatePartGroup,
  type GatePhase,
  partsOf,
  readGatePhases,
} from '../src/gate-parts.js';
import { renderValidateWorkflow } from '../src/generate-workflow.js';

const phase = (name: string, ...commands: string[]): GatePhase => ({ name, steps: commands.map((command) => ({ command })) });

const SYSTEM_COMMAND = 'bun run test:system';
const PHASES = [phase('Build', 'bun run build'), phase('System', SYSTEM_COMMAND)];
const GROUPS: readonly GatePartGroup[] = [
  { name: 'checks', phases: ['Build'], shards: 1 },
  { name: 'system', phases: ['System'], shards: 2 },
];
const [CHECKS, SYSTEM] = GROUPS as [GatePartGroup, GatePartGroup];

describe('partsOf', () => {
  it('names one part per shard, covering every index once', () => {
    expect(partsOf(GROUPS).map(({ name, shard }) => [name, shard])).toEqual([
      ['checks', undefined],
      ['system-1', '1/2'],
      ['system-2', '2/2'],
    ]);
  });
});

describe('findPartProblems', () => {
  it('passes a split that covers every phase once', () => {
    expect(findPartProblems(PHASES, GROUPS)).toEqual([]);
  });

  it.each<[string, readonly GatePhase[], readonly GatePartGroup[], string]>([
    ['a config phase in no part', [...PHASES, phase('New', 'x')], GROUPS, 'Phase "New" belongs to no part'],
    ['a phase in two parts', PHASES, [{ ...CHECKS, phases: ['Build', 'System'] }, SYSTEM], 'Phase "System" belongs to 2 parts'],
    ['a part naming a phase that does not exist', PHASES, [{ ...CHECKS, phases: ['Build', 'Gone'] }, SYSTEM], 'Part "checks" names phase "Gone"'],
    ['a part with no phases', PHASES, [...GROUPS, { name: 'idle', phases: [], shards: 1 }], 'Part "idle" runs no phase'],
    ['two phases of one name', [...PHASES, phase('Build', 'y')], GROUPS, 'Phase name "Build" is declared 2 times'],
    ['two parts of one name', PHASES, [...GROUPS, { name: 'system-1', phases: ['Build'], shards: 1 }], 'Part name "system-1" is declared 2 times'],
    ['a group with no shard', PHASES, [CHECKS, { ...SYSTEM, shards: 0 }], 'Part "system" has 0 shards'],
    ['a sharded step that does not read the shard', [PHASES[0] as GatePhase, phase('System', SYSTEM_COMMAND, 'bun run other')], GROUPS, '"bun run other"'],
  ])('fails %s', (_label, phases, groups, words) => {
    expect(findPartProblems(phases, groups).join('\n')).toContain(words);
  });

  it('passes on the real config', () => {
    expect(findPartProblems(readGatePhases(PROJECT_ROOT))).toEqual([]);
  });
});

/** The shape both workflows share. */
const WORKFLOW = `jobs:
  gate:
    strategy:
      fail-fast: false
      matrix:
        part: [checks, system-1, system-2]
    steps:
      - name: Cache
        if: matrix.part == 'checks'
        run: 'true'
      - name: Gate
        run: bun run validate:part "$PART"
        env:
          PART: \${{ matrix.part }}
`;

describe('findWorkflowPartProblems', () => {
  const problems = (from: string, to: string): string => {
    expect(WORKFLOW).toContain(from);
    return findWorkflowPartProblems(WORKFLOW.replace(from, to), partsOf(GROUPS)).join('\n');
  };

  it('passes a matrix that runs every part and shard, by either spelling of the part', () => {
    expect(findWorkflowPartProblems(WORKFLOW, partsOf(GROUPS))).toEqual([]);
    expect(problems('"$PART"', '${{ matrix.part }}')).toBe('');
  });

  it.each([
    ['a missing shard', ', system-2]', ']', 'does not run part "system-2"'],
    ['a missing part', '[checks, ', '[', 'does not run part "checks"'],
    ['a part that does not exist', 'system-2]', 'system-2, system-3]', 'names "system-3", which is no part'],
    ['a matrix exclude', 'matrix:', 'matrix:\n        exclude: [{ part: checks }]', 'matrix.exclude'],
    ['a matrix include', 'matrix:', 'matrix:\n        include: [{ part: checks }]', 'matrix.include'],
    ['fail-fast', 'fail-fast: false', 'fail-fast: true', 'fail-fast'],
    ['no gate job', 'validate:part', 'something-else', '0 jobs run'],
    ['a part named by hand', '"$PART"', 'checks', 'must run the part of its matrix'],
    ['a PART that is not the matrix part', 'PART: ${{ matrix.part }}', 'PART: checks', 'must run the part of its matrix'],
    ['a conditional gate step', '- name: Gate', '- name: Gate\n        if: matrix.part == \'checks\'', 'gate step carries `if`'],
    ['a gate step that may fail', '- name: Gate', '- name: Gate\n        continue-on-error: true', 'gate step carries `continue-on-error`'],
    ['a conditional gate job', 'gate:\n', 'gate:\n    if: false\n', 'job "gate" carries `if`'],
    ['a condition on a part that does not exist', "matrix.part == 'checks'", "matrix.part == 'check'", 'condition names "check"'],
  ])('fails %s', (_label, from, to, words) => {
    expect(problems(from, to)).toContain(words);
  });

  it.each(['validate.yml', 'node-floor.yml'])('passes on the real %s', (name) => {
    expect(findWorkflowPartProblems(readFileSync(safePath.join(PROJECT_ROOT, '.github/workflows', name), 'utf8'))).toEqual([]);
  });
});

interface Job {
  name: string;
  if?: string;
  needs?: string[];
  steps: Array<{ name?: string; if?: string; uses?: string; run?: string }>;
}

describe('the generated workflow', () => {
  const matrix = { nodeVersions: ['24'], os: ['ubuntu-latest', 'windows-latest'], failFast: false };
  const { jobs } = parseYaml(renderValidateWorkflow(matrix)) as { jobs: Record<string, Job> };
  const steps = jobs['validate']?.steps ?? [];

  it('has "All Validation Passed" wait on every other job and always report', () => {
    const [aggregator, ...rest] = Object.entries(jobs).filter(([, job]) => job.name === 'All Validation Passed');
    expect(rest).toEqual([]);
    expect(aggregator?.[1].if).toBe('always()');
    expect(aggregator?.[1].needs).toEqual(Object.keys(jobs).filter((id) => id !== aggregator?.[0]));
  });

  it('saves the VAT cache from one part only: its key is per commit, so two writers would race', () => {
    const savers = steps.filter((step) => step.uses?.startsWith('actions/cache@') === true);
    expect(savers.map((step) => step.if)).toEqual(["matrix.part == 'checks'"]);
    expect(GATE_PART_GROUPS.find((group) => group.phases.includes('VAT dogfood'))).toMatchObject({ name: 'checks', shards: 1 });
  });

  it('prints a failed step in every part', () => {
    expect(steps.find((step) => step.run === 'bun run print-failed-step-output')?.if).toBe('failure()');
  });

  it('refuses a runner no part has a measured timeout for', () => {
    expect(() => renderValidateWorkflow({ ...matrix, os: ['macos-latest'] })).toThrow('macos-latest');
  });
});
