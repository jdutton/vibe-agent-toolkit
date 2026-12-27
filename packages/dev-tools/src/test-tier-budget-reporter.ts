/**
 * test-tier-budget-reporter — a vitest reporter that fails the run when a
 * spec FILE runs past its tier's duration budget and the noise allowance over
 * it (a warning within the allowance), unless the file is on the ratchet
 * allowlist; and fails it the other way when a listed file has become
 * fast enough that its entry is stale.
 *
 * Wired ONLY into the three root configs through `rootSerialReporters` in
 * `vitest.shared.ts` — one vitest process, one file at a time — and NOT on
 * win32; see the comment at the wiring site for both. The per-package turbo
 * lanes carry no reporter: a duration measured beside every other package's
 * workers is contention, not the file's cost. The budgets, the allowlist and
 * the factors that make the check tolerate noise live in
 * `test-tier-budget-allowlist.ts`; this file only measures and judges.
 *
 * ⚠️ A reporter cannot mark a test failed after the fact. It fails the run by
 * setting `process.exitCode`, which vitest never resets to 0 — it only ever
 * sets it to 1 on a failure of its own. vibe-validate's vitest extractor will
 * then report "0 test failures" with a non-zero exit, so the verdict printed
 * here is the whole explanation; it is written to stderr, unbuffered, once.
 *
 * The judgement is pure and exported (`judgeSamples`) so it is unit-tested
 * without a vitest run inside a vitest run. The reporter class is thin.
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { toForwardSlash } from '@vibe-agent-toolkit/utils/path';
import type { Reporter, TestModule } from 'vitest/node';

import {
  LISTED_HEADROOM_FACTOR,
  STALE_FRACTION,
  TEST_TIER_BUDGET_ALLOWLIST,
  TIER_BUDGET_MS,
  tierOf,
  type TestTier,
  type TestTierBudgetEntry,
  UNLISTED_NOISE_FACTOR,
  unlistedCeilingMs,
} from './test-tier-budget-allowlist.js';

/** The three module states the judgement distinguishes; anything else is "not measured". */
export type ModuleState = 'passed' | 'failed' | 'skipped' | 'pending' | 'queued';

/** What the reporter reads off a vitest `TestModule` — duck-typed so tests can fake it. */
export interface ModuleLike {
  readonly moduleId: string;
  state: () => ModuleState;
  diagnostic: () => { readonly duration: number };
}

export interface DurationSample {
  /** Repo-relative, forward-slash path. */
  readonly file: string;
  readonly durationMs: number;
  readonly state: ModuleState;
}

/** The one kind of verdict that is a warning: every other fails the run. */
const WITHIN_NOISE = 'within-noise';

export interface BudgetVerdict {
  readonly kind: typeof WITHIN_NOISE | 'over-budget' | 'listed-over-headroom' | 'stale-entry';
  readonly file: string;
  readonly tier: TestTier;
  readonly durationMs: number;
  /** The tier budget for an unlisted file; the entry's headroom ceiling for a listed one. */
  readonly budgetMs: number;
  /** The entry's stale line (`STALE_FRACTION` × its `measuredMs`); 0 for an unlisted file. */
  readonly staleBelowMs: number;
}

function withTrailingSlash(p: string): string {
  return p.endsWith('/') ? p : `${p}/`;
}

const DRIVE_LETTER_RE = /^[a-z]:\//i;

/**
 * The module id relative to the repo root, forward-slashed.
 *
 * Vitest hands over an absolute, forward-slashed id; on Windows its drive letter
 * may differ in case from the one `fileURLToPath` produced for the root, so a
 * drive-lettered pair is compared case-insensitively (keyed on the path shape,
 * not on `process.platform`, so the unit test exercises it on every host). A
 * module outside the root comes back unchanged — a visibly absolute path in a
 * verdict is the honest failure.
 */
export function repoRelative(moduleId: string, repoRoot: string): string {
  const id = toForwardSlash(moduleId);
  const root = withTrailingSlash(toForwardSlash(repoRoot));
  const driveLettered = DRIVE_LETTER_RE.test(id) && DRIVE_LETTER_RE.test(root);
  const matches = driveLettered ? id.toLowerCase().startsWith(root.toLowerCase()) : id.startsWith(root);
  return matches ? id.slice(root.length) : id;
}

function judgeOne(
  sample: DurationSample,
  listed: ReadonlyMap<string, TestTierBudgetEntry>,
  budgets: Readonly<Record<TestTier, number>>,
): BudgetVerdict | undefined {
  const tier = tierOf(sample.file);
  if (tier === undefined || sample.state === 'skipped' || sample.state === 'pending' || sample.state === 'queued') {
    return undefined;
  }
  const budgetMs = budgets[tier];
  const entry = listed.get(sample.file);
  if (entry) {
    // Stale is relative to the entry's own measurement — see the allowlist
    // header for the measured noise that rules out a budget-relative line. A
    // failed module's duration is partial: it says nothing about staleness.
    const staleBelowMs = entry.measuredMs * STALE_FRACTION;
    if (sample.state === 'passed' && sample.durationMs < staleBelowMs) {
      return { kind: 'stale-entry', file: sample.file, tier, durationMs: sample.durationMs, budgetMs, staleBelowMs };
    }
    // An entry buys headroom over its own measurement, never exemption.
    const ceilingMs = Math.max(unlistedCeilingMs(budgetMs), entry.measuredMs * LISTED_HEADROOM_FACTOR);
    if (sample.durationMs > ceilingMs) {
      return { kind: 'listed-over-headroom', file: sample.file, tier, durationMs: sample.durationMs, budgetMs: ceilingMs, staleBelowMs };
    }
    return undefined;
  }
  if (sample.durationMs > budgetMs) {
    const kind = sample.durationMs > unlistedCeilingMs(budgetMs) ? 'over-budget' : WITHIN_NOISE;
    return { kind, file: sample.file, tier, durationMs: sample.durationMs, budgetMs, staleBelowMs: 0 };
  }
  return undefined;
}

/**
 * Judge every measured file against its tier budget and the allowlist.
 *
 * Pure: the reporter feeds it what vitest reported, the unit test feeds it
 * literals. Both directions of the ratchet live here and nowhere else.
 */
export function judgeSamples(
  samples: readonly DurationSample[],
  allowlist: readonly TestTierBudgetEntry[],
  budgets: Readonly<Record<TestTier, number>>,
): BudgetVerdict[] {
  const listed = new Map(allowlist.map((e) => [e.file, e]));
  const verdicts: BudgetVerdict[] = [];
  for (const sample of samples) {
    const verdict = judgeOne(sample, listed, budgets);
    if (verdict) verdicts.push(verdict);
  }
  return verdicts;
}

const ALLOWLIST_FILE = 'packages/dev-tools/src/test-tier-budget-allowlist.ts';

function describeVerdict(v: BudgetVerdict): string {
  if (v.kind === WITHIN_NOISE) {
    return `  WARNING  ${v.file}\n`
      + `           ${Math.round(v.durationMs)} ms is over the ${v.tier} tier's ${v.budgetMs} ms per-file budget, within the ${UNLISTED_NOISE_FACTOR}× a slow runner accounts for.`;
  }
  if (v.kind === 'over-budget') {
    return `  OVER BUDGET  ${v.file}\n`
      + `               ${Math.round(v.durationMs)} ms against the ${v.tier} tier's ${v.budgetMs} ms per-file budget: past the ${UNLISTED_NOISE_FACTOR}× a slow runner accounts for.\n`
      + `               Either the file does integration-shaped work and belongs in a slower tier, or add it to\n`
      + `               ${ALLOWLIST_FILE} with the reason it is slow (the list may only shrink).`;
  }
  if (v.kind === 'listed-over-headroom') {
    return `  OVER HEADROOM  ${v.file}\n`
      + `               ${Math.round(v.durationMs)} ms against this entry's ${Math.round(v.budgetMs)} ms ceiling (${LISTED_HEADROOM_FACTOR}× its measuredMs, never under an unlisted ${v.tier} file's).\n`
      + `               The file regressed past the noise an entry covers: fix it, or re-measure and update its measuredMs in\n`
      + `               ${ALLOWLIST_FILE} with the reason the new number is right.`;
  }
  return `  STALE ENTRY  ${v.file}\n`
    + `               ${Math.round(v.durationMs)} ms is under this entry's ${Math.round(v.staleBelowMs)} ms stale line (${STALE_FRACTION}× its measuredMs) — the file is fast now.\n`
    + `               Delete its entry from ${ALLOWLIST_FILE}.`;
}

function failsTheRun(verdict: BudgetVerdict): boolean {
  return verdict.kind !== WITHIN_NOISE;
}

/** How many files the closing summary names. */
const SUMMARY_FILES = 3;

/** One line that closes a passing job's output, where the warnings above it scroll past; empty without a warning. */
function summarizeWarnings(warnings: readonly BudgetVerdict[]): string {
  if (warnings.length === 0) return '';
  const timesBudget = (v: BudgetVerdict): number => v.durationMs / v.budgetMs;
  const furthest = warnings
    .toSorted((a, b) => timesBudget(b) - timesBudget(a))
    .slice(0, SUMMARY_FILES)
    .map((v) => `${v.file} (${timesBudget(v).toFixed(2)}x)`);
  return `\ntest-tier-budget: ${warnings.length} warning(s); furthest over budget: ${furthest.join(', ')}\n`;
}

/** What the reporter prints: a paragraph per warning, a paragraph per finding that fails the run, then one summary line. */
export function formatVerdicts(verdicts: readonly BudgetVerdict[]): string {
  const block = (found: readonly BudgetVerdict[], what: string): string =>
    found.length === 0 ? '' : `\ntest-tier-budget: ${found.length} spec file(s) ${what}\n${found.map((v) => describeVerdict(v)).join('\n')}\n`;
  const warnings = verdicts.filter((v) => !failsTheRun(v));
  return block(warnings, 'over budget within the noise allowance')
    + block(verdicts.filter((v) => failsTheRun(v)), 'violate the per-file duration ratchet')
    + summarizeWarnings(warnings);
}

export interface TestTierBudgetReporterOptions {
  /** Absolute repo root; module ids are made relative to it. */
  readonly repoRoot: string;
  /** Defaults to the committed allowlist; injectable for tests. */
  readonly allowlist?: readonly TestTierBudgetEntry[];
  /** Defaults to stderr; injectable for tests. */
  readonly write?: (text: string) => void;
}

export class TestTierBudgetReporter implements Reporter {
  private readonly repoRoot: string;
  private readonly allowlist: readonly TestTierBudgetEntry[];
  private readonly write: (text: string) => void;
  private samples: DurationSample[] = [];

  constructor(options: TestTierBudgetReporterOptions) {
    this.repoRoot = options.repoRoot;
    this.allowlist = options.allowlist ?? TEST_TIER_BUDGET_ALLOWLIST;
    this.write = options.write ?? ((text) => process.stderr.write(text));
  }

  onTestModuleEnd(testModule: ModuleLike | TestModule): void {
    this.samples.push({
      file: repoRelative(testModule.moduleId, this.repoRoot),
      durationMs: testModule.diagnostic().duration,
      state: testModule.state(),
    });
  }

  onTestRunEnd(): Promise<void> {
    const verdicts = judgeSamples(this.samples, this.allowlist, TIER_BUDGET_MS);
    // Each run is judged on its own: watch mode calls this once per re-run.
    this.samples = [];
    if (verdicts.length > 0) {
      this.write(formatVerdicts(verdicts));
    }
    if (verdicts.some((v) => failsTheRun(v))) process.exitCode = ExitCode.FINDINGS;
    return Promise.resolve();
  }
}
