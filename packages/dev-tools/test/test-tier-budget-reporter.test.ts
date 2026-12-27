/**
 * Unit tests for the per-tier duration budget: the pure judgement, the path
 * normalisation, and the reporter's two side effects (a printed verdict and a
 * non-zero exit code).
 */
import { sep } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  LISTED_HEADROOM_FACTOR,
  MECHANISM,
  STALE_FRACTION,
  TIER_BUDGET_MS,
  UNLISTED_NOISE_FACTOR,
  type TestTierBudgetEntry,
} from '../src/test-tier-budget-allowlist.js';
import {
  TestTierBudgetReporter,
  formatVerdicts,
  judgeSamples,
  repoRelative,
  type BudgetVerdict,
  type DurationSample,
  type ModuleLike,
  type ModuleState,
} from '../src/test-tier-budget-reporter.js';

const REPO_ROOT = '/repo';

function entry(file: string, measuredMs = 2_000): TestTierBudgetEntry {
  return { file, measuredMs, mechanisms: [MECHANISM.tempTree] };
}

function sample(file: string, durationMs: number, state: DurationSample['state'] = 'passed'): DurationSample {
  return { file, durationMs, state };
}

function judge(samples: DurationSample[], allowlist: TestTierBudgetEntry[] = []): BudgetVerdict[] {
  return judgeSamples(samples, allowlist, TIER_BUDGET_MS);
}

describe('repoRelative', () => {
  it('strips the repo root and keeps forward slashes', () => {
    expect(repoRelative('/repo/packages/x/test/a.test.ts', '/repo')).toBe('packages/x/test/a.test.ts');
  });

  it('tolerates a root given with a trailing slash', () => {
    expect(repoRelative('/repo/packages/x/test/a.test.ts', '/repo/')).toBe('packages/x/test/a.test.ts');
  });

  // Gated: the input is a NATIVE path, and a backslash is a separator only on win32 (a filename character on POSIX).
  it.skipIf(sep !== '\\')('normalises a Windows root and compares the drive letter case-insensitively', () => {
    expect(repoRelative('c:/repo/packages/x/test/a.test.ts', 'C:\\repo\\')).toBe('packages/x/test/a.test.ts');
  });

  it('returns a module outside the root unchanged, so it is visibly wrong rather than silently trimmed', () => {
    expect(repoRelative('/elsewhere/a.test.ts', '/repo')).toBe('/elsewhere/a.test.ts');
  });
});

describe('judgeSamples', () => {
  it('passes an unlisted file under its tier budget', () => {
    expect(judge([sample('packages/x/test/fast.test.ts', 999)])).toEqual([]);
  });

  it.each([
    ['packages/x/test/a.test.ts', 1_000, 2_000],
    ['packages/x/test/integration/a.integration.test.ts', 5_000, 10_000],
    ['packages/x/test/system/a.system.test.ts', 30_000, 60_000],
  ])('warns for unlisted %s over its %i ms budget, and fails it over %i ms', (file, budgetMs, ceilingMs) => {
    const kindAt = (durationMs: number): string | undefined => judge([sample(file, durationMs)])[0]?.kind;
    expect(kindAt(budgetMs)).toBeUndefined();
    expect(kindAt(budgetMs + 1)).toBe('within-noise');
    expect(kindAt(ceilingMs)).toBe('within-noise');
    expect(kindAt(ceilingMs + 1)).toBe('over-budget');
  });

  it('holds a LISTED file to LISTED_HEADROOM_FACTOR × its own measurement — an entry buys headroom, not exemption', () => {
    // 140 of 186 seeded entries were UNDER budget, and a listed file had no
    // upper bound at all: it could take 60 s and the reporter said nothing.
    const file = 'packages/x/test/slow.test.ts';
    const ceiling = 2_000 * LISTED_HEADROOM_FACTOR;
    expect(judge([sample(file, ceiling)], [entry(file, 2_000)])).toEqual([]);
    const verdicts = judge([sample(file, ceiling + 1)], [entry(file, 2_000)]);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ kind: 'listed-over-headroom', file, tier: 'unit', budgetMs: ceiling });
  });

  it('never holds a listed file tighter than an unlisted one: an entry measured at 120 ms is bounded at 2 s, not 360 ms', () => {
    const file = 'packages/x/test/small.test.ts';
    expect(judge([sample(file, 2_000)], [entry(file, 120)])).toEqual([]);
    expect(judge([sample(file, 2_001)], [entry(file, 120)])).toMatchObject([{ kind: 'listed-over-headroom', budgetMs: 2_000 }]);
    expect(judge([sample(file, 2_001)])).toMatchObject([{ kind: 'over-budget' }]);
  });

  it('fails a listed file that runs under a tenth of its own measurement, naming the entry to delete', () => {
    const file = 'packages/x/test/fixed.test.ts';
    const verdicts = judge([sample(file, 199)], [entry(file, 2_000)]);
    expect(verdicts).toHaveLength(1);
    expect(verdicts[0]).toMatchObject({ kind: 'stale-entry', file, tier: 'unit', staleBelowMs: 200 });
  });

  it('passes a listed file anywhere from its stale line up to its headroom — a fast laptop is not a fix', () => {
    const file = 'packages/x/test/small.test.ts';
    expect(judge([sample(file, 200)], [entry(file, 2_000)])).toEqual([]);
    // Two unchanged files as a subset run on a fast laptop read them.
    expect(judge([sample(file, 249)], [entry(file, 1_459)])).toEqual([]);
    expect(judge([sample(file, 1_240)], [entry(file, 7_089)])).toEqual([]);
    expect(judge([sample(file, 900)], [entry(file, 2_000)])).toEqual([]);
    expect(judge([sample(file, 5_999)], [entry(file, 2_000)])).toEqual([]);
  });

  it('measures the stale line against the entry, not the budget: an entry measured at 120 ms is stale under 12 ms', () => {
    const file = 'packages/x/test/small.test.ts';
    expect(judge([sample(file, 12)], [entry(file, 120)])).toEqual([]);
    expect(judge([sample(file, 11)], [entry(file, 120)])).toHaveLength(1);
  });

  it('judges both sides in one pass — a stale entry and a headroom breach in the same run are both verdicts', () => {
    const fast = 'packages/x/test/fast.test.ts';
    const slow = 'packages/x/test/slow.test.ts';
    const verdicts = judgeSamples(
      [sample(fast, 550), sample(slow, 70_000)],
      [entry(fast, 7_600), entry(slow, 7_600)],
      TIER_BUDGET_MS,
    );
    expect(verdicts.map((v) => [v.kind, v.file])).toEqual([['stale-entry', fast], ['listed-over-headroom', slow]]);
  });

  it('never calls a FAILED module stale — its duration is partial', () => {
    const file = 'packages/x/test/red.test.ts';
    expect(judge([sample(file, 1, 'failed')], [entry(file)])).toEqual([]);
  });

  it('still calls a FAILED module over budget — a red slow file is two findings, not one', () => {
    const file = 'packages/x/test/red-slow.test.ts';
    expect(judge([sample(file, 5_000, 'failed')])).toHaveLength(1);
  });

  it('ignores a SKIPPED module in both directions — a platform gate is not a measurement', () => {
    const file = 'packages/x/test/gated.test.ts';
    expect(judge([sample(file, 0, 'skipped')], [entry(file)])).toEqual([]);
    expect(judge([sample(file, 0, 'skipped')])).toEqual([]);
  });

  it('ignores a file that is not a spec file at all', () => {
    expect(judge([sample('packages/x/test/helpers.ts', 99_999)])).toEqual([]);
  });

  it('uses the exact budgets and factors the documentation states', () => {
    // Pinned here so a drift in either file reads as a failing test rather
    // than a quietly moved goalpost.
    expect(TIER_BUDGET_MS).toEqual({ unit: 1_000, integration: 5_000, system: 30_000 });
    expect(STALE_FRACTION).toBeCloseTo(0.1);
    expect(LISTED_HEADROOM_FACTOR).toBe(3);
    expect(UNLISTED_NOISE_FACTOR).toBe(2);
  });
});

describe('formatVerdicts', () => {
  it('names the file, the tier, the measured and budget durations, and the remedy for each kind', () => {
    const text = formatVerdicts([
      { kind: 'over-budget', file: 'packages/x/test/slow.test.ts', tier: 'unit', durationMs: 2_345, budgetMs: 1_000, staleBelowMs: 0 },
      { kind: 'stale-entry', file: 'packages/x/test/fixed.test.ts', tier: 'unit', durationMs: 12, budgetMs: 1_000, staleBelowMs: 200 },
    ]);
    expect(text).toContain('packages/x/test/slow.test.ts');
    expect(text).toContain('2345 ms');
    expect(text).toContain('1000 ms');
    expect(text).toContain('unit');
    expect(text).toContain('test-tier-budget-allowlist.ts');
    expect(text).toContain('packages/x/test/fixed.test.ts');
    expect(text).toMatch(/delete/i);
  });
});

describe('the closing summary', () => {
  const lastLine = (text: string): string | undefined => text.trimEnd().split('\n').at(-1);
  // Furthest over is a multiple of the budget, not milliseconds: the system file is the slowest and the least over.
  const WARNED = [
    sample('packages/x/test/system/s.system.test.ts', 33_000),
    sample('packages/x/test/b.test.ts', 1_500),
    sample('packages/x/test/a.test.ts', 1_900),
    sample('packages/x/test/integration/i.integration.test.ts', 6_000),
  ];

  it('ends with one line: how many files warned, and the three furthest over their budget', () => {
    const text = formatVerdicts(judge(WARNED));
    expect(lastLine(text)).toBe('test-tier-budget: 4 warning(s); furthest over budget: packages/x/test/a.test.ts (1.90x), packages/x/test/b.test.ts (1.50x), packages/x/test/integration/i.integration.test.ts (1.20x)');
    expect(text.split('\n').filter((line) => line.includes('WARNING'))).toHaveLength(4);
  });

  it('stays last when something else fails the run, and does not count the failure as a warning', () => {
    const text = formatVerdicts(judge([sample('packages/x/test/slow.test.ts', 5_000), sample('packages/x/test/a.test.ts', 1_900)]));
    expect(text).toContain('OVER BUDGET');
    expect(lastLine(text)).toBe('test-tier-budget: 1 warning(s); furthest over budget: packages/x/test/a.test.ts (1.90x)');
  });

  it('is absent when no file warned', () => {
    expect(formatVerdicts(judge([sample('packages/x/test/slow.test.ts', 5_000)]))).not.toContain('furthest over');
  });
});

/** A duck-typed vitest TestModule: only what the reporter reads. */
function fakeModule(moduleId: string, durationMs: number, state: ModuleState = 'passed'): ModuleLike {
  return {
    moduleId,
    state: () => state,
    diagnostic: () => ({ duration: durationMs }),
  };
}

/** Feed one module through a fresh reporter and finish the run. */
async function runReporter(
  options: { repoRoot: string; allowlist: TestTierBudgetEntry[] },
  moduleId: string,
  durationMs: number,
): Promise<{ reporter: TestTierBudgetReporter; write: ReturnType<typeof vi.fn> }> {
  const write = vi.fn();
  const reporter = new TestTierBudgetReporter({ ...options, write });
  reporter.onTestModuleEnd(fakeModule(moduleId, durationMs));
  await reporter.onTestRunEnd();
  return { reporter, write };
}

const A_FILE = 'packages/x/test/a.test.ts';

describe('TestTierBudgetReporter', () => {
  const originalExitCode = process.exitCode;

  afterEach(() => {
    process.exitCode = originalExitCode;
    vi.restoreAllMocks();
  });

  it('leaves the exit code alone and prints nothing when every file is within budget', async () => {
    const { write } = await runReporter({ repoRoot: REPO_ROOT, allowlist: [] }, `${REPO_ROOT}/${A_FILE}`, 10);
    expect(write).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(originalExitCode);
  });

  it('prints a warning and leaves the exit code alone when a file is over budget within the noise allowance', async () => {
    const { write } = await runReporter({ repoRoot: REPO_ROOT, allowlist: [] }, `${REPO_ROOT}/${A_FILE}`, 2_000);
    expect(process.exitCode).toBe(originalExitCode);
    expect(write).toHaveBeenCalledTimes(1);
    const text = String(write.mock.calls[0]?.[0]);
    expect(text).toContain('WARNING');
    expect(text).toContain(A_FILE);
    expect(text).not.toContain('violate');
  });

  it('sets a non-zero exit code and prints the verdict when a file is over the allowance', async () => {
    const { write } = await runReporter({ repoRoot: REPO_ROOT, allowlist: [] }, `${REPO_ROOT}/${A_FILE}`, 2_001);
    expect(process.exitCode).toBe(1);
    expect(write).toHaveBeenCalledTimes(1);
    expect(String(write.mock.calls[0]?.[0])).toContain(A_FILE);
  });

  it('resolves module ids against the repo root so allowlist entries match', async () => {
    // 5 000 ms: over the unit budget (so an unmatched id would red) and under
    // the entry's 6 000 ms headroom ceiling (so a matched one passes).
    const { write } = await runReporter({ repoRoot: `${REPO_ROOT}/`, allowlist: [entry(A_FILE)] }, `${REPO_ROOT}/${A_FILE}`, 5_000);
    expect(write).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(originalExitCode);
  });

  it('fails a listed file on the stale side as well as the headroom side — the reporter has no half-judging mode', async () => {
    const listed = [entry(A_FILE, 7_600)];
    const stale = await runReporter({ repoRoot: REPO_ROOT, allowlist: listed }, `${REPO_ROOT}/${A_FILE}`, 550);
    expect(process.exitCode).toBe(1);
    expect(String(stale.write.mock.calls[0]?.[0])).toContain('STALE ENTRY');
    process.exitCode = originalExitCode;
    const over = await runReporter({ repoRoot: REPO_ROOT, allowlist: listed }, `${REPO_ROOT}/${A_FILE}`, 70_000);
    expect(process.exitCode).toBe(1);
    expect(String(over.write.mock.calls[0]?.[0])).toContain('OVER HEADROOM');
  });

  it('forgets the previous run between runs, so watch mode judges each run on its own', async () => {
    const { reporter, write } = await runReporter({ repoRoot: REPO_ROOT, allowlist: [] }, `${REPO_ROOT}/${A_FILE}`, 2_001);
    process.exitCode = originalExitCode;
    write.mockClear();
    await reporter.onTestRunEnd();
    expect(write).not.toHaveBeenCalled();
    expect(process.exitCode).toBe(originalExitCode);
  });
});
