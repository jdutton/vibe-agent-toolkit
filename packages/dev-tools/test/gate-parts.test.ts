/**
 * The CI split must fail closed: each case plants one way for a phase, a part or a shard to go
 * unrun and expects a finding that names it.
 */

import { readdirSync, readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';
import { parse as parseYaml } from 'yaml';

import { PROJECT_ROOT } from '../src/common.js';
import {
  findPartProblems,
  findShardFileProblems,
  findSummaryJobProblems,
  findWorkflowPartProblems,
  GATE_PART_GROUPS,
  type GatePartGroup,
  type GatePhase,
  HEAP_GUARD_RUN,
  type PartRun,
  partsOf,
} from '../src/gate-parts.js';
import { renderValidateWorkflow } from '../src/generate-workflow.js';
import { phasesOfPart } from '../src/validate-part.js';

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

describe('phasesOfPart', () => {
  it('tells each shard its own index, keeps a step\'s env, and tells an unsharded part nothing', () => {
    const step = { name: 's', command: SYSTEM_COMMAND, env: { KEPT: 'yes' } };
    const phases = [{ name: 'Build', steps: [step] }, { name: 'System', steps: [step] }] as unknown as Parameters<typeof phasesOfPart>[0];
    const envs = partsOf(GROUPS).map((part) => phasesOfPart(phases, part).flatMap((mine) => mine.steps.map(({ env }) => env)));
    expect(envs).toEqual([
      [{ KEPT: 'yes' }],
      [{ KEPT: 'yes', VAT_TEST_SHARD: '1/2' }],
      [{ KEPT: 'yes', VAT_TEST_SHARD: '2/2' }],
    ]);
  });
});

describe('findShardFileProblems', () => {
  it('names each tier of a package with fewer files than shards, and only those', () => {
    const files = [
      'packages/enough/test/system/a.system.test.ts',
      'packages/enough/src/b.system.test.ts',
      'packages/enough/test/integration/a.integration.test.ts',
      'packages/enough/src/b.integration.test.ts',
      'packages/few/test/system/a.system.test.ts',
      'packages/few/test/a.test.ts',
      'packages/lone/test/a.integration.test.ts',
    ];
    expect(findShardFileProblems(files, GROUPS)).toEqual([
      expect.stringContaining('packages/lone has 1 integration test file'),
      expect.stringContaining('packages/few has 1 system test file'),
    ]);
  });
});

describe('findPartProblems', () => {
  it('passes a split that covers every phase once', () => {
    expect(findPartProblems(PHASES, GROUPS)).toEqual([]);
  });

  it('passes a sharded integration phase: its step reads the shard too', () => {
    const phases = [phase('Build', 'bun run build'), phase('System', 'bun run test:integration')];
    expect(findPartProblems(phases, GROUPS)).toEqual([]);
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
        run: bun run validate:part \${{ matrix.part }}
`;

const RUN: PartRun = { command: 'bun run validate:part', parts: partsOf(GROUPS) };

describe('findWorkflowPartProblems', () => {
  const problems = (from: string, to: string): string => {
    expect(WORKFLOW).toContain(from);
    return findWorkflowPartProblems(WORKFLOW.replace(from, to), RUN).join('\n');
  };

  it('passes a matrix that runs every part and shard', () => {
    expect(findWorkflowPartProblems(WORKFLOW, RUN)).toEqual([]);
  });

  it('holds the heap guard\'s workflow to its own parts', () => {
    const heap = WORKFLOW.replace('checks, system-1, system-2', 'heap-1, heap-2')
      .replace(RUN.command, HEAP_GUARD_RUN.command)
      .replace("matrix.part == 'checks'", "matrix.part == 'heap-1'");
    expect(findWorkflowPartProblems(heap, HEAP_GUARD_RUN)).toEqual([]);
    expect(findWorkflowPartProblems(heap.replace(', heap-2', ''), HEAP_GUARD_RUN)).toEqual(['The matrix does not run part "heap-2".']);
    expect(findWorkflowPartProblems(WORKFLOW, HEAP_GUARD_RUN)).toEqual([expect.stringContaining('0 jobs run `bun run guard:test-heap`')]);
  });

  it.each([
    ['a missing shard', ', system-2]', ']', 'does not run part "system-2"'],
    ['a missing part', '[checks, ', '[', 'does not run part "checks"'],
    ['a part that does not exist', 'system-2]', 'system-2, system-3]', 'names "system-3", which is no part'],
    ['a matrix exclude', 'matrix:', 'matrix:\n        exclude: [{ part: checks }]', 'matrix.exclude'],
    ['a matrix include', 'matrix:', 'matrix:\n        include: [{ part: checks }]', 'matrix.include'],
    ['fail-fast', 'fail-fast: false', 'fail-fast: true', 'fail-fast'],
    ['no gate job', 'validate:part', 'something-else', '0 jobs run'],
    ['a part named by hand', '${{ matrix.part }}', 'checks', 'must run the part of its matrix'],
    ['a conditional gate step', '- name: Gate', '- name: Gate\n        if: matrix.part == \'checks\'', 'gate step carries `if`'],
    ['a gate step that may fail', '- name: Gate', '- name: Gate\n        continue-on-error: true', 'gate step carries `continue-on-error`'],
    ['a conditional gate job', 'gate:\n', 'gate:\n    if: false\n', 'job "gate" carries `if`'],
    ['a gate job that waits on another', 'gate:\n', 'gate:\n    needs: other\n', 'job "gate" carries `needs`'],
    ['a gate step with a shell of its own', '- name: Gate', '- name: Gate\n        shell: bash {0} || true', 'gate step carries `shell`'],
    ['a gate job with a default shell', 'gate:\n', 'gate:\n    defaults: { run: { shell: "bash {0} || true" } }\n', 'job "gate" carries `defaults`'],
    ['a workflow with a default shell', 'jobs:\n', 'defaults: { run: { shell: "bash {0} || true" } }\njobs:\n', 'workflow carries `defaults`'],
    ['a condition on a part that does not exist', "matrix.part == 'checks'", "matrix.part == 'check'", 'condition names "check"'],
  ])('fails %s', (_label, from, to, words) => {
    expect(problems(from, to)).toContain(words);
  });
});

describe('findSummaryJobProblems', () => {
  const SUMMARY = `jobs:
  measure:
    steps: []
  verdict:
    name: Verdict
    needs: [measure]
    if: always()
    steps:
      - name: Check
        run: |
          if [ "\${{ needs.measure.result }}" != "success" ]; then
            exit 1
          fi
`;

  it('passes a job that always runs, waits on every other and reads each result', () => {
    expect(findSummaryJobProblems(SUMMARY, 'Verdict')).toEqual([]);
    expect(findSummaryJobProblems(SUMMARY.replace('[measure]', 'measure'), 'Verdict')).toEqual([]);
  });

  it.each([
    ['a missing summary', 'name: Verdict', 'name: Other', '0 jobs are named "Verdict"'],
    ['a second job of the name', 'measure:\n', 'measure:\n    name: Verdict\n', '2 jobs are named "Verdict"'],
    ['a summary a red part would skip', '    if: always()\n', '', 'must carry `if: always()`'],
    ['a job it does not wait on', 'jobs:\n', 'jobs:\n  extra:\n    steps: []\n', 'does not wait on the job "extra"'],
    ['a result it does not read', 'needs.measure.result', 'needs.other.result', 'does not fail when the job "measure"'],
    ['a result it reads as anything but success', '!= "success"', '== "failure"', 'does not fail when the job "measure"'],
    ['a step that may be skipped', '- name: Check', '- name: Check\n        if: false', 'step carries `if`'],
    ['a step that may fail', '- name: Check', '- name: Check\n        continue-on-error: true', 'step carries `continue-on-error`'],
    ['a job that may fail', 'name: Verdict', 'name: Verdict\n    continue-on-error: true', '"verdict" carries `continue-on-error`'],
  ])('fails %s', (_label, from, to, words) => {
    expect(SUMMARY).toContain(from);
    expect(findSummaryJobProblems(SUMMARY.replace(from, to), 'Verdict').join('\n')).toContain(words);
  });
});

interface Job {
  steps: Array<{ name?: string; if?: string; uses?: string; run?: string }>;
}

describe('the generated workflow', () => {
  const matrix = { nodeVersions: ['24'], os: ['ubuntu-latest', 'windows-latest'], failFast: false };
  const { jobs } = parseYaml(renderValidateWorkflow(matrix)) as { jobs: Record<string, Job> };
  const steps = jobs['validate']?.steps ?? [];

  it('saves the VAT cache from one part only: its key is per commit, so two writers would race', () => {
    const savers = steps.filter((step) => step.uses?.startsWith('actions/cache@') === true);
    expect(savers.map((step) => step.if)).toEqual(["matrix.part == 'checks'"]);
    expect(GATE_PART_GROUPS.find((group) => group.phases.includes('VAT dogfood'))).toMatchObject({ name: 'checks', shards: 1 });
  });

  it('prints a failed step in every part', () => {
    expect(steps.find((step) => step.run === 'bun run print-failed-step-output')?.if).toBe('failure()');
  });
});

describe('superseded pull request pushes', () => {
  it('are cancelled in every workflow a pull request starts, and no other run is', () => {
    const dir = safePath.join(PROJECT_ROOT, '.github/workflows');
    const cancelling = { group: '${{ github.workflow }}-${{ github.event.pull_request.number || github.run_id }}', 'cancel-in-progress': true };
    const seen = readdirSync(dir).map((name) => {
      const { on, concurrency } = parseYaml(readFileSync(safePath.join(dir, name), 'utf8')) as { on: object; concurrency?: unknown };
      const onPullRequest = 'pull_request' in on;
      expect(concurrency, name).toEqual(onPullRequest ? cancelling : undefined);
      return onPullRequest;
    });
    expect(new Set(seen)).toEqual(new Set([true, false]));
  });
});
