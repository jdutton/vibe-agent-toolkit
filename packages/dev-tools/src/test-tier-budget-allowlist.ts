/**
 * Per-tier test FILE duration budgets, and the ratchet allowlist of the files
 * that exceed their tier's budget today.
 *
 * `docs/writing-tests.md` promises unit < 100 ms, integration < 5 s, system
 * < 30 s. Those are per-TEST aspirations that nothing enforced; the enforceable
 * unit is the spec FILE, whose duration vitest already reports. The budgets
 * below are per file. `test-tier-budget-reporter.ts` reads them at the end of
 * every vitest run and fails the run when:
 *
 *   - a file NOT listed here runs over `UNLISTED_NOISE_FACTOR` × its tier's budget
 *     (over the budget but within that, it is printed as a warning);
 *   - a file listed here runs over `max(UNLISTED_NOISE_FACTOR × budget,
 *     LISTED_HEADROOM_FACTOR × measuredMs)` — an entry buys HEADROOM over the file's measurement,
 *     never exemption. Without this bound a listed file had no ceiling
 *     at all: it could take a minute and the reporter said nothing;
 *   - a file listed here runs under `STALE_FRACTION` of its OWN `measuredMs` —
 *     it is ten times faster than it measured, the entry is stale and
 *     must be deleted, so the list can only shrink.
 *
 * ⚠️ WHERE a duration is taken decides whether it is a measurement. Under
 * turbo (two workers per package, packages in parallel) the same file reads
 * 3–20× its own cost depending on what its neighbours are doing that second —
 * MEASURED on this tree and on CI: 120–540 ms files at 1 000–3 055 ms, a
 * different handful crossing on each of six consecutive runs. So the ratchet
 * is judged ONLY by the three root configs, which run one file at a time
 * (`fileParallelism: false`; `rootSerialReporters` in vitest.shared.ts), and
 * in CI by the coverage job, which is also where the entries are seeded from.
 *
 * Every `measuredMs` has ONE basis: the file's lowest time across the logs of
 * four CI coverage jobs, scaled by the measured gain where the file was made
 * faster after them (`parse-pool.test.ts`, 0.64). An entry off that basis says so in its `note`.
 * What the factors absorb is therefore the spread between serial runs:
 *
 *   - `UNLISTED_NOISE_FACTOR` covers a slow runner against a fast one;
 *   - `LISTED_HEADROOM_FACTOR` covers the same from a file's lowest time, and the
 *     ceiling never drops below an unlisted file's;
 *   - `STALE_FRACTION` covers a machine faster than the runner. A budget-relative
 *     stale line was tried first and flapped on the small entries.
 *
 * `measuredMs` is therefore a live input on both sides; `mechanisms` names the
 * integration-shaped work the file does, which is why it is listed. A file belongs
 * here only when some CI run measured it over an unlisted file's ceiling: any other
 * passes unlisted, and an entry could only widen its ceiling. The seed script prints
 * `DELIST` for a listed file that one log measured within it.
 *
 * To re-seed a tier, save the serial root run's output and feed it in:
 *
 *     gh api repos/<owner>/<repo>/actions/jobs/<coverage job id>/logs > cov.log
 *     bun run seed:test-tier-budget unit cov.log   # or integration / system
 *
 * (locally, `bun run test:<tier>:serial > <log>` — but
 * the floor's numbers are the ones judged, so prefer the CI log). The seed
 * script prints, in this file's shape, every file that measured over an
 * unlisted file's ceiling,
 * classifying each file's reason by what its source does. It never proposes an
 * entry for a file within that ceiling, and never reads a turbo log.
 * Review before pasting: the list may only shrink, so a re-seed is for
 * REPLACING entries that moved, never for adding a new slow file without a
 * reason. One log only ever lowers a `measuredMs`; to raise one, give the reason.
 */

export type TestTier = 'unit' | 'integration' | 'system';

/** Per-FILE wall-clock budget for each tier, in milliseconds. */
export const TIER_BUDGET_MS: Readonly<Record<TestTier, number>> = {
  unit: 1_000,
  integration: 5_000,
  system: 30_000,
};

/**
 * An UNLISTED file over its tier budget is a warning up to this many times the
 * budget, and fails the run beyond it. The runner's speed moves a whole run:
 * between two coverage jobs whose files were nearly all unchanged, the median
 * file took 1.6 to 1.7 times as long, and nine in ten took under 1.85 times.
 * Over four such runs 77 unlisted files crossed a budget, 16 of them every time.
 */
export const UNLISTED_NOISE_FACTOR = 2;

/** @returns The duration over which an unlisted file fails the run, for its tier's budget */
export function unlistedCeilingMs(budgetMs: number): number {
  return budgetMs * UNLISTED_NOISE_FACTOR;
}

/**
 * A LISTED file may run up to this many times its own `measuredMs` (never
 * less than {@link unlistedCeilingMs}) before the reporter fails the run.
 *
 * The smallest whole number at which no entry fails in the four logs it was
 * measured from. The widest spreads, slowest over lowest, are 2.84 times
 * (`subject.test.ts`, `projection-crawl-source-refused-listing.test.ts`); most are under 1.9.
 */
export const LISTED_HEADROOM_FACTOR = 3;

/**
 * A LISTED file that runs under this fraction of its own `measuredMs` is a
 * stale entry: the reporter fails the run until the entry is deleted. On a fast
 * laptop a subset run read two unchanged files at 0.17 of their lowest CI time
 * (`parse-failure-classifier`, `eslint-allowlist-ratchets`), so the line is below that.
 */
export const STALE_FRACTION = 0.1;

/**
 * The integration-shaped mechanisms a spec file can be slow for. The seed
 * script classifies a file by matching its source against one signature per
 * mechanism; `unclassified` is an honest "measured only" and a prompt for the
 * person listing the file to say why.
 */
export const MECHANISM = {
  tempTree: 'real temp tree',
  git: 'git subprocess',
  refusal: 'permission-refusal fixture',
  spawn: 'spawns a process',
  nativeModel: 'native model or vector store',
  network: 'network',
  workerPool: 'worker pool',
  projection: 'projection population',
  eslint: 'in-process ESLint',
  symlinks: 'real symlinks',
  unclassified: 'unclassified — measured only',
} as const;

export type Mechanism = (typeof MECHANISM)[keyof typeof MECHANISM];

export interface TestTierBudgetEntry {
  /** Repo-relative, forward-slash path of the spec file. */
  readonly file: string;
  /**
   * The file's lowest serial CI time, in milliseconds (the header's basis). The file's ceiling is `LISTED_HEADROOM_FACTOR`
   * times this number and its stale line `STALE_FRACTION` of it.
   */
  readonly measuredMs: number;
  /** The integration-shaped work that makes the file slow — the reason it is listed. */
  readonly mechanisms: readonly Mechanism[];
  /** Free-text reason where the mechanism list does not say enough. */
  readonly note?: string;
}

/** The integration tier's files, from a package's own directory: what every integration config collects. */
export const INTEGRATION_TEST_GLOBS: readonly string[] = ['test/**/*.integration.test.ts', 'src/**/*.integration.test.ts'];

/** The system tier's, likewise. */
export const SYSTEM_TEST_GLOBS: readonly string[] = ['test/**/*.system.test.ts', 'src/**/*.system.test.ts'];

/** Tier a spec file belongs to, by its filename suffix; `undefined` for a non-spec file. */
export function tierOf(file: string): TestTier | undefined {
  if (file.endsWith('.system.test.ts')) return 'system';
  if (file.endsWith('.integration.test.ts')) return 'integration';
  if (file.endsWith('.test.ts')) return 'unit';
  return undefined;
}

/**
 * Seeded from the SERIAL root-config runs — one vitest process, one file at a
 * time — the same runs that judge the ratchet (see `rootSerialReporters` in
 * vitest.shared.ts), from the CI coverage job's log (Linux, the Node floor).
 * Re-seed with
 * `bun run seed:test-tier-budget <tier> <log>` from the coverage job's log.
 * Unit entries first, then integration, then system; slowest first within a tier.
 */
export const TEST_TIER_BUDGET_ALLOWLIST: readonly TestTierBudgetEntry[] = [
  { file: 'packages/resources/test/parse-pool.test.ts', measuredMs: 21903, mechanisms: [MECHANISM.tempTree, MECHANISM.workerPool] },
  { file: 'packages/dev-tools/test/eslint-allowlist-ratchets.test.ts', measuredMs: 7089, mechanisms: [MECHANISM.eslint] },
  { file: 'packages/claude-marketplace/test/permission-matcher.test.ts', measuredMs: 5586, mechanisms: [MECHANISM.tempTree, MECHANISM.git] },
  { file: 'packages/lab/test/io-capture.test.ts', measuredMs: 4277, mechanisms: [MECHANISM.tempTree, MECHANISM.git] },
  { file: 'packages/lab/test/perf-capture.test.ts', measuredMs: 3430, mechanisms: [MECHANISM.unclassified], note: 'repeats real child-process runs to build the statistic under test' },
  { file: 'packages/resources/test/projection-blob-population-pool.test.ts', measuredMs: 3212, mechanisms: [MECHANISM.workerPool, MECHANISM.projection] },
  { file: 'packages/lab/test/parse-capture.test.ts', measuredMs: 2595, mechanisms: [MECHANISM.tempTree, MECHANISM.workerPool] },
  { file: 'packages/lab/test/instrument.test.ts', measuredMs: 2065, mechanisms: [MECHANISM.tempTree, MECHANISM.git, MECHANISM.spawn] },
  { file: 'packages/cli/test/commands/audit/distributed-tree.test.ts', measuredMs: 1866, mechanisms: [MECHANISM.tempTree, MECHANISM.git], note: 'off the common basis: its lowest log reads 739 ms, under half of any other, so this is its second lowest' },
  { file: 'packages/agent-skills/test/validators/in-process-parse-overflow.test.ts', measuredMs: 1772, mechanisms: [MECHANISM.tempTree], note: 'drives real parse overflows (frontmatter, linked and packaged documents) through the validator over a temp skill tree' },
  { file: 'packages/cli/test/commands/resources-check-payload.test.ts', measuredMs: 1713, mechanisms: [MECHANISM.unclassified], note: 'import of the resources command module dominates; the 56 cases touch no disk' },
  { file: 'packages/lab/test/population-capture.test.ts', measuredMs: 1691, mechanisms: [MECHANISM.unclassified], note: 'captures a real projection population' },
  { file: 'packages/agent-skills/test/skill-packager.test.ts', measuredMs: 1614, mechanisms: [MECHANISM.tempTree, MECHANISM.refusal] },
  { file: 'packages/resources/test/projection-filesystem-extent.test.ts', measuredMs: 1592, mechanisms: [MECHANISM.tempTree, MECHANISM.git, MECHANISM.refusal] },
  { file: 'packages/lab/test/subject.test.ts', measuredMs: 1540, mechanisms: [MECHANISM.tempTree, MECHANISM.git, MECHANISM.refusal] },
  { file: 'packages/resources/test/projection-crawl-source-refused-listing.test.ts', measuredMs: 1536, mechanisms: [MECHANISM.tempTree, MECHANISM.git, MECHANISM.refusal] },
  { file: 'packages/dev-tools/test/parse-failure-classifier.test.ts', measuredMs: 1459, mechanisms: [MECHANISM.unclassified], note: 'reads every packages/*/src file from the git index and builds a TypeScript AST of each that may call the parse route; measured before its prefilter stopped admitting every JSON.parse caller' },
  { file: 'packages/dev-tools/test/local-eslint-rule-enablement.test.ts', measuredMs: 1369, mechanisms: [MECHANISM.eslint] },
  { file: 'packages/resources/test/parse-timing.test.ts', measuredMs: 1293, mechanisms: [MECHANISM.tempTree], note: 'runs the real markdown and HTML parsers and writes timing dumps to a temp dir' },
  { file: 'packages/resources/test/frontmatter-codec.test.ts', measuredMs: 1282, mechanisms: [MECHANISM.unclassified], note: 'round-trips 200,000- and 2,000,000-element collections and a 50,000-deep nesting: the volume is the assertion that no spread, argument-count or stack limit sits on the decode path' },
  { file: 'packages/cli/test/skill-test-run.test.ts', measuredMs: 1270, mechanisms: [MECHANISM.tempTree, MECHANISM.refusal] },
  { file: 'packages/resources/test/projection-resource-population.test.ts', measuredMs: 1265, mechanisms: [MECHANISM.git, MECHANISM.projection] },
  { file: 'packages/cli/test/integration/module-load-budget.integration.test.ts', measuredMs: 23745, mechanisms: [MECHANISM.tempTree, MECHANISM.spawn] },
  { file: 'packages/claude-marketplace/test/integration/inventory-extent-corpus.integration.test.ts', measuredMs: 18131, mechanisms: [MECHANISM.tempTree, MECHANISM.git, MECHANISM.projection] },
  { file: 'packages/cli/test/integration/projection-skill-extent-corpus.integration.test.ts', measuredMs: 11906, mechanisms: [MECHANISM.git, MECHANISM.projection] },
  { file: 'packages/cli/test/integration/cli-basics.integration.test.ts', measuredMs: 11781, mechanisms: [MECHANISM.tempTree, MECHANISM.spawn] },
  { file: 'packages/cli/test/integration/audit-unreadable-path.integration.test.ts', measuredMs: 7619, mechanisms: [MECHANISM.tempTree, MECHANISM.refusal] },
  { file: 'packages/cli/test/integration/audit-git-url.integration.test.ts', measuredMs: 5992, mechanisms: [MECHANISM.tempTree, MECHANISM.git, MECHANISM.spawn], note: 'a real bare repo cloned by the audit pipeline' },
  // The dev-tools system tier runs one file at a time (`packages/dev-tools/vitest.system.config.ts`). Each file's cost is the whole repository's: no part repeats, and the CI runner is about twice a local machine.
  { file: 'packages/dev-tools/test/system/ts-resolve-repository.system.test.ts', measuredMs: 38625, mechanisms: [MECHANISM.spawn], note: 'a cold built `vat resources query` over the repository, then a warm `vat` run over the same store (about 1 s locally: every subject served), then the compiler oracle builds every demanded config\'s program' },
];
