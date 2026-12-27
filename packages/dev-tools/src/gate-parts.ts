/**
 * How CI splits the full gate into jobs that run side by side.
 *
 * `vibe-validate.config.yaml` stays the only list of steps: this file says which of its PHASES
 * each CI job runs, never what a phase does. `bun run validate` runs every phase in one process;
 * `bun run validate:part <part>` (`validate-part.ts`) runs one part of them on one runner.
 *
 * A split that loses a phase would be a green pull request that skipped it, so
 * {@link findPartProblems} (the split against the config) and {@link findWorkflowPartProblems} (a
 * workflow's matrix against the split) fail closed. `validate-structure` runs both, and
 * `validate-part.ts` runs the first before any step, so a bad split reds every part.
 */

import { readFileSync } from 'node:fs';

import { appendAll, safePath } from '@vibe-agent-toolkit/utils';
import picomatch from 'picomatch';
import { parse as parseYaml } from 'yaml';

import { SYSTEM_TEST_GLOBS } from './test-tier-budget-allowlist.js';

/** The one list of the gate's steps. */
export const GATE_CONFIG_PATH = 'vibe-validate.config.yaml';

/**
 * The shard a system-tier vitest runs, as `<index>/<count>`; unset, it runs every file.
 * `createSystemTestConfig` (vitest.shared.ts) reads it, and `turbo.json` HASHES it on every
 * `test:system` task, so one shard's cached pass is never replayed for another.
 *
 * Not `turbo run test:system -- --shard=1/2`: turbo hands those arguments to every task in the run,
 * the `build` tasks the tests depend on included.
 */
export const TEST_SHARD_ENV = 'VAT_TEST_SHARD';

/** The only step a sharded phase may hold: the only one that reads {@link TEST_SHARD_ENV}. */
const SHARDABLE_COMMAND = 'bun run test:system';

/** Some phases of the gate, run by one CI job per platform, or by one job per shard of their files. */
export interface GatePartGroup {
  readonly name: string;
  readonly phases: readonly string[];
  readonly shards: number;
}

/**
 * The split. The system tier is sharded by FILE, not by package: `cli` alone is about 80 % of its
 * time. vitest splits by file count, and the halves came out within 3 % of each other: 906 s and
 * 884 s, summed from one coverage job's per-file durations.
 */
export const GATE_PART_GROUPS: readonly GatePartGroup[] = [
  { name: 'checks', phases: ['Build', 'Checks', 'VAT dogfood', 'Unit Tests'], shards: 1 },
  { name: 'integration', phases: ['Integration Tests'], shards: 1 },
  { name: 'system', phases: ['System Tests'], shards: 2 },
];

/** What one CI job runs. */
export interface GatePart {
  readonly name: string;
  readonly phases: readonly string[];
  /** `<index>/<count>`, or `undefined` for a part that runs its phases whole. */
  readonly shard: string | undefined;
}

/** One part per group, or `<group>-1` to `<group>-<n>` for a sharded one. */
export function partsOf(groups: readonly GatePartGroup[]): GatePart[] {
  return groups.flatMap<GatePart>(({ name, phases, shards }) =>
    shards === 1
      ? [{ name, phases, shard: undefined }]
      : Array.from({ length: shards }, (_, i) => ({
          name: `${name}-${String(i + 1)}`,
          phases,
          shard: `${String(i + 1)}/${String(shards)}`,
        })),
  );
}

/** What the split needs to know of a config phase. */
export interface GatePhase {
  readonly name: string;
  readonly steps: ReadonlyArray<{ readonly command: string }>;
}

/**
 * The phases `vibe-validate.config.yaml` declares.
 *
 * @throws When it declares none
 */
export function readGatePhases(repoRoot: string): readonly GatePhase[] {
  const raw = parseYaml(readFileSync(safePath.join(repoRoot, GATE_CONFIG_PATH), 'utf8')) as {
    validation?: { phases?: readonly GatePhase[] };
  } | null;
  const phases = raw?.validation?.phases;
  if (!Array.isArray(phases) || phases.length === 0) throw new Error(`${GATE_CONFIG_PATH} declares no validation.phases`);
  return phases as readonly GatePhase[];
}

/** Each distinct name, with how often it occurs. */
function tally(names: readonly string[]): Array<[name: string, times: number]> {
  return [...new Set(names)].map((name) => [name, names.filter((other) => other === name).length]);
}

/** `names` that occur more than once, with how often. */
const repeated = (names: readonly string[]): Array<[name: string, times: number]> => tally(names).filter(([, times]) => times > 1);

function findGroupProblems(group: GatePartGroup, phases: readonly GatePhase[]): string[] {
  const { name, shards } = group;
  const problems: string[] = [];
  if (group.phases.length === 0) problems.push(`Part "${name}" runs no phase.`);
  if (!Number.isInteger(shards) || shards < 1) problems.push(`Part "${name}" has ${String(shards)} shards; it needs at least 1.`);
  for (const wanted of group.phases) {
    const phase = phases.find((candidate) => candidate.name === wanted);
    if (phase === undefined) {
      problems.push(`Part "${name}" names phase "${wanted}", which ${GATE_CONFIG_PATH} does not declare.`);
      continue;
    }
    if (shards === 1) continue;
    for (const { command } of phase.steps) {
      if (command === SHARDABLE_COMMAND) continue;
      problems.push(`Phase "${wanted}" is sharded, but its step "${command}" would run whole in every shard: only "${SHARDABLE_COMMAND}" reads ${TEST_SHARD_ENV}.`);
    }
  }
  return problems;
}

/** Every way the split fails to run each phase of the config exactly once. Empty means it does. */
export function findPartProblems(phases: readonly GatePhase[], groups: readonly GatePartGroup[] = GATE_PART_GROUPS): string[] {
  const problems = groups.flatMap((group) => findGroupProblems(group, phases));
  const assigned = groups.flatMap((group) => group.phases);
  for (const { name } of phases) {
    const times = assigned.filter((phase) => phase === name).length;
    if (times === 0) problems.push(`Phase "${name}" belongs to no part, so CI would not run it.`);
    if (times > 1) problems.push(`Phase "${name}" belongs to ${String(times)} parts, so CI would run it more than once.`);
  }
  for (const [name, times] of repeated(phases.map((phase) => phase.name))) {
    problems.push(`Phase name "${name}" is declared ${String(times)} times; a part names a phase by its name.`);
  }
  for (const [name, times] of repeated(partsOf(groups).map((part) => part.name))) {
    problems.push(`Part name "${name}" is declared ${String(times)} times.`);
  }
  return problems;
}

/**
 * Every package whose system tier has fewer files than the widest split has shards: vitest refuses
 * such a shard in CI, where a whole run passes locally. `files` are repo-relative paths.
 */
export function findShardFileProblems(files: readonly string[], groups: readonly GatePartGroup[] = GATE_PART_GROUPS): string[] {
  const shards = Math.max(...groups.map((group) => group.shards));
  const isSystemTest = picomatch(SYSTEM_TEST_GLOBS.map((glob) => `packages/*/${glob}`));
  const packages = files.filter((file) => isSystemTest(file)).map((file) => file.slice(0, file.indexOf('/', 'packages/'.length)));
  return tally(packages)
    .filter(([, count]) => count < shards)
    .map(([name, count]) => `${name} has ${String(count)} system test file(s) for ${String(shards)} shards: vitest fails a shard count above the file count.`);
}

interface WorkflowStep {
  readonly run?: string;
}

interface WorkflowJob {
  readonly strategy?: { readonly 'fail-fast'?: unknown; readonly matrix?: Readonly<Record<string, unknown>> };
  readonly steps?: readonly WorkflowStep[];
}

const RUNS_PART = 'bun run validate:part';
const GATE_RUN = `${RUNS_PART} \${{ matrix.part }}`;

/**
 * Keys that let GitHub skip a job or step, or pass it when it failed: a `shell` can swallow the exit
 * code, and `defaults` sets one for every step of a job or of the workflow.
 */
function escapesOf(label: string, node: object): string[] {
  return ['if', 'continue-on-error', 'needs', 'shell', 'defaults']
    .filter((key) => key in node)
    .map((key) => `${label} carries \`${key}\`, so a part could go unrun or fail unseen.`);
}

function findMatrixProblems(strategy: WorkflowJob['strategy'], parts: readonly GatePart[]): string[] {
  const matrix = strategy?.matrix ?? {};
  const listed = Array.isArray(matrix['part']) ? matrix['part'].map(String) : [];
  const names = parts.map((part) => part.name);
  const problems = names.filter((name) => !listed.includes(name)).map((name) => `The matrix does not run part "${name}".`);
  for (const name of listed) if (!names.includes(name)) problems.push(`The matrix names "${name}", which is no part.`);
  for (const [name] of repeated(listed)) problems.push(`The matrix lists part "${name}" more than once.`);
  for (const key of ['include', 'exclude']) {
    if (key in matrix) problems.push(`matrix.${key} can add or drop a part this check does not see; list the parts under \`part\` alone.`);
  }
  if (strategy?.['fail-fast'] !== false) problems.push('strategy.fail-fast must be false: one red part would cancel the others unread.');
  return problems;
}

/** Every way a workflow fails to run each part once, unconditionally. Empty means it does. */
export function findWorkflowPartProblems(text: string, parts: readonly GatePart[] = partsOf(GATE_PART_GROUPS)): string[] {
  const workflow = parseYaml(text) as { jobs: Readonly<Record<string, WorkflowJob>> };
  const { jobs } = workflow;
  const isGateStep = (step: WorkflowStep): boolean => step.run?.includes(RUNS_PART) === true;
  const gateJobs = Object.entries(jobs).filter(([, job]) => job.steps?.some(isGateStep) === true);
  const [gate] = gateJobs;
  if (gate === undefined || gateJobs.length > 1) {
    return [`${String(gateJobs.length)} jobs run \`${RUNS_PART}\`; exactly one must, over the matrix of parts.`];
  }
  const [id, job] = gate;
  const problems = [...escapesOf('The workflow', workflow), ...escapesOf(`The job "${id}"`, job), ...findMatrixProblems(job.strategy, parts)];
  const gateSteps = (job.steps ?? []).filter(isGateStep);
  if (gateSteps.length > 1) problems.push(`The job "${id}" runs \`${RUNS_PART}\` ${String(gateSteps.length)} times.`);
  for (const step of gateSteps) {
    appendAll(problems, escapesOf('The gate step', step));
    if (step.run !== GATE_RUN) problems.push(`The gate step must run the part of its matrix, not \`${String(step.run)}\`.`);
  }
  // A step conditioned on a part that was renamed away would never run again, and nothing would say so.
  for (const [, name] of text.matchAll(/matrix\.part\s*[!=]=\s*'([^']*)'/gu)) {
    if (!parts.some((part) => part.name === name)) problems.push(`A condition names "${String(name)}", which is no part.`);
  }
  return problems;
}
