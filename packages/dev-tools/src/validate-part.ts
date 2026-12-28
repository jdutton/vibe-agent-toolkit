#!/usr/bin/env tsx
/**
 * Run one part of the full gate: the phases `gate-parts.ts` gives it, read from
 * `vibe-validate.config.yaml`.
 *
 * vibe-validate 0.20's command line runs every phase or none, but the runner behind it is a public
 * export (`runValidation` in `@vibe-validate/core`) that takes the phases to run. So a part runs as
 * the gate runs them: in config order, a `parallel` phase side by side, stopping at the first
 * failure, and with a failed step's output captured where `bun run print-failed-step-output` looks.
 * It records no verdict: vibe-validate caches one per tree, and a part's pass is not the gate's.
 *
 * CI only: before pushing, run the whole gate, `bun run validate`.
 *
 * Usage: bun run validate:part <part>
 * Exit 0 = every step passed, 1 = a step failed, 2 = no such part, the parts do not cover the config, or
 * `CI` is unset.
 */

import { ExitCode, type ExitCodeValue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { loadConfigFromFile } from '@vibe-validate/config';
import { isOwnStepFailure, runValidation, stripGitEnv } from '@vibe-validate/core';

import { isEntrypoint, log, PROJECT_ROOT } from './common.js';
import { findPartProblems, GATE_CONFIG_PATH, GATE_PART_GROUPS, type GatePart, type GatePartGroup, type GatePhase, partsOf, TEST_SHARD_ENV } from './gate-parts.js';

// The shapes below are vibe-validate's, as far as this file reads them. Its own types are inferred
// from Zod 3 schemas, which resolve to `any` under the Zod 4 this workspace installs.

/** A config phase, as far as a part changes it. */
interface RunnablePhase extends GatePhase {
  readonly steps: ReadonlyArray<GatePhase['steps'][number] & { readonly env?: Readonly<Record<string, string>> }>;
}

interface GateConfig {
  readonly validation: { readonly phases: readonly RunnablePhase[] };
}

/** The config's phases that `part` runs, in config order, each step told the part's shard. */
export function phasesOfPart(phases: readonly RunnablePhase[], part: GatePart): RunnablePhase[] {
  const { shard } = part;
  const mine = phases.filter((phase) => part.phases.includes(phase.name));
  if (shard === undefined) return mine;
  return mine.map((phase) => ({
    ...phase,
    steps: phase.steps.map((step) => ({ ...step, env: { ...step.env, [TEST_SHARD_ENV]: shard } })),
  }));
}

/** What the runner reports of a run. */
interface GateRun {
  readonly passed: boolean;
  readonly phases?: ReadonlyArray<{
    readonly steps: ReadonlyArray<{
      readonly name: string;
      readonly command: string;
      readonly passed: boolean;
      readonly stoppedByFailFast?: boolean;
      readonly extraction?: { readonly summary?: string; readonly errorSummary?: string };
    }>;
  }>;
}

function reportFailure(result: GateRun): void {
  for (const step of (result.phases ?? []).flatMap((phase) => phase.steps)) {
    if (!isOwnStepFailure({ passed: step.passed, stoppedByFailFast: step.stoppedByFailFast === true })) continue;
    log(`\n✗ ${step.name} (${step.command}): ${step.extraction?.summary ?? 'failed'}`, 'red');
    if (step.extraction?.errorSummary !== undefined) console.log(step.extraction.errorSummary);
  }
  log('\nEach failed step\'s whole output: bun run print-failed-step-output', 'yellow');
}

/** Run the part named `name` of the gate `configPath` declares. */
export async function runGatePart(
  configPath: string,
  name: string | undefined,
  groups: readonly GatePartGroup[] = GATE_PART_GROUPS,
): Promise<ExitCodeValue> {
  if (!process.env['CI']) {
    log('✗ CI is unset: vibe-validate would skip every `runScope: ci` step and count it as passed.', 'red');
    return ExitCode.ERROR;
  }
  const { validation: { phases } } = await loadConfigFromFile(configPath) as GateConfig;
  const problems = findPartProblems(phases, groups);
  if (problems.length > 0) {
    for (const problem of problems) log(`✗ ${problem}`, 'red');
    return ExitCode.ERROR;
  }
  const parts = partsOf(groups);
  const part = parts.find((candidate) => candidate.name === name);
  if (part === undefined) {
    log(`✗ No part "${name ?? ''}". The parts: ${parts.map((candidate) => candidate.name).join(', ')}`, 'red');
    return ExitCode.ERROR;
  }
  const result = await runValidation({ phases: phasesOfPart(phases, part), enableFailFast: true, env: stripGitEnv(process.env) }) as GateRun;
  if (result.passed) {
    log(`\n✓ Part "${part.name}" passed`, 'green');
    return ExitCode.OK;
  }
  reportFailure(result);
  return ExitCode.FINDINGS;
}

if (isEntrypoint(import.meta.url)) {
  // Not `process.exit()`: stdout is a pipe in CI, and exiting drops what it has not taken yet.
  process.exitCode = await runGatePart(safePath.join(PROJECT_ROOT, GATE_CONFIG_PATH), process.argv[2]);
}
