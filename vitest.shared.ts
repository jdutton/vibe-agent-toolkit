/**
 * Shared platform-aware vitest settings, and factory functions that build
 * each package's own vitest.config.ts / vitest.integration.config.ts /
 * vitest.system.config.ts `test` block.
 *
 * Unit vs. integration configs have different pool requirements:
 *   - Unit: threads on Mac/Unix (~20% faster collect); forks on Windows (process.chdir + native modules).
 *   - Integration: forks on ALL platforms (native modules like lancedb + process.chdir() don't
 *     survive the threads pool — teardown SIGABRTs on Unix).
 *
 * Both unit and integration pools are capped at `maxWorkers: 2` on ALL platforms (one
 * exception: `cli`'s integration tier, see `cliIntegrationTestWorkers`) — integration
 * test files load native ML models (onnxruntime, transformers) + LanceDB's Arrow engine,
 * each ~1-3GB resident in NATIVE memory (not the JS heap, so provider.close() can't reclaim
 * it — only worker exit does). Leaving this unbounded on Unix once spawned
 * ~availableParallelism (~10) such workers at once, swapping the machine and OOM-killing
 * workers (surfaces as ERR_IPC_CHANNEL_CLOSED, not a test failure) — see commit 9f7ad9c9.
 *
 * 🚨 **`poolOptions` was REMOVED in vitest 4 — the knobs are top-level now.** Every cap in
 * this file used to live under `poolOptions.forks.maxForks` / `poolOptions.threads.maxThreads`
 * / `poolOptions.forks.execArgv`. Vitest 4 replaced all of them with a single top-level
 * `maxWorkers` and a single top-level `execArgv`, and it does NOT error on the old shape — it
 * prints a DEPRECATED line and ignores it. So carrying the v3 spelling across the bump would
 * have silently uncapped every pool and removed the heap ceiling, which is precisely the
 * unbounded-worker OOM commit 9f7ad9c9 exists to prevent. `singleFork`/`singleThread: false`
 * had no replacement because it was already the default; `fileParallelism: false` is the knob
 * if serial execution is ever wanted.
 */

import { fileURLToPath } from 'node:url';

import type { CoverageReporter, TestUserConfig } from 'vitest/node';

import { INTEGRATION_TEST_GLOBS, SYSTEM_TEST_GLOBS } from './packages/dev-tools/src/test-tier-budget-allowlist.js';
import { TestTierBudgetReporter } from './packages/dev-tools/src/test-tier-budget-reporter.js';

/** A mutable array: vitest's `coverage.reporter` rejects a readonly tuple. */
const UNIT_COVERAGE_REPORTERS: CoverageReporter[] = ['text', 'json', 'html'];
/**
 * ['default', { summary: false }] is the vitest v3 replacement for the deprecated 'basic'
 * reporter. Typed as a tuple: inferred, it widens to an array vitest's `reporters` rejects.
 */
const SYSTEM_TIER_REPORTERS: Array<['default', { summary: boolean }]> = [['default', { summary: false }]];

const setupFilePath = fileURLToPath(new URL('./vitest.setup.js', import.meta.url));
const forkRssBudgetSetupPath = fileURLToPath(new URL('./vitest.fork-rss-budget.setup.js', import.meta.url));
const repoRoot = fileURLToPath(new URL('./', import.meta.url));

/** One entry of vitest's own `reporters` list: a name, a `[name, options]` pair or a reporter. */
type ReporterEntry = Extract<NonNullable<TestUserConfig['reporters']>, readonly unknown[]>[number];

/**
 * The reporters of a ROOT config — `vitest.config.ts`, `vitest.integration.config.ts`,
 * `vitest.system.config.ts` — and the ONLY place the per-file duration ratchet
 * is judged. Those configs run the whole repo in one vitest process with
 * `fileParallelism: false`, so a file's duration is its own cost and not the
 * contention of every other package's workers; the allowlist
 * (`packages/dev-tools/src/test-tier-budget-allowlist.ts`) is seeded from that
 * same run on the CI floor and judged there (`coverage.yml`). The per-package
 * factories below attach no budget reporter: under turbo a 200 ms file reads as
 * 1–3 s depending on what else is running that second, and six CI runs each
 * crossed a different handful of files — a turbo-lane duration is load, not a
 * measurement.
 *
 * ⚠️ NOT wired on win32. The allowlist is measured on Linux (and on macOS
 * locally), and this repo's own gate measurements put Windows CI at 6–9×
 * slower, past the 3× headroom a listed file has. A budget never measured on a
 * platform is a coin flip there, not a ratchet.
 */
export function rootSerialReporters(base: readonly ReporterEntry[]): ReporterEntry[] {
  return process.platform === 'win32' ? [...base] : [...base, new TestTierBudgetReporter({ repoRoot })];
}

/**
 * What a root config of the integration or system tier sets over that tier's own block: the whole
 * repo's files (`globs` are package-relative), one at a time, since a duration is a measurement only
 * when nothing else is running, and every one of them, whatever shard the shell carries: a judge
 * that ran half would pass the rest unread.
 */
export function rootSerialTier(
  globs: readonly string[],
  reporters: readonly ReporterEntry[],
): { include: string[]; shard: string; fileParallelism: boolean; reporters: ReporterEntry[] } {
  return {
    include: globs.map((glob) => `packages/*/${glob}`),
    shard: '',
    fileParallelism: false,
    reporters: rootSerialReporters(reporters),
  };
}

/**
 * Clear every mock's CALL HISTORY before each test, in all three tiers.
 *
 * 🚨 Restores the pre-vitest-4 hygiene these suites were written against. In
 * vitest 3 `vi.restoreAllMocks()` also cleared the call history of mocks made
 * with `vi.fn()`; in vitest 4 it only restores originals for `vi.spyOn` spies,
 * so a module mock's `mock.calls` now ACCUMULATES across tests in one file.
 * Three suites went red on exactly that — counts reading 2 and 3 where they
 * asserted 1, and "expected not to be called, called 6 times".
 *
 * `clearMocks` calls `.mockClear()`, which clears calls WITHOUT touching
 * implementations, so a mock configured in `beforeAll` still works. Set here
 * rather than at the 55 individual `restoreAllMocks()` sites, so the next suite
 * to hit this does not have to rediscover it.
 *
 * ⚠️ One constant rather than the same comment in three factories: the comment
 * IS the reason, and three copies of a reason drift. `duplication-check` caught
 * the first attempt at exactly that.
 */
const CLEAR_MOCKS_BEFORE_EACH_TEST = true;

/**
 * Per-TEST timeout for the integration tier (and the root config's coverage run).
 * 15 min on Windows, 1 min on Unix. The unit tier has its own, tighter value below.
 */
export const platformTestTimeout = process.platform === 'win32' ? 900_000 : 60_000;

/**
 * How much longer a unit-tier test or hook may run on Windows — one factor, so the
 * two timeouts cannot drift apart. Windows is UNMEASURED for the unit tier; 10×
 * Unix follows the 6–9× gate ratio this repo has recorded (CLAUDE.md: 4,750 s
 * against 528–771 s) with margin.
 */
const WINDOWS_UNIT_FACTOR = 10;

/** @returns {@link WINDOWS_UNIT_FACTOR} on Windows, 1 elsewhere. */
function unitPlatformFactor(): number {
  return process.platform === 'win32' ? WINDOWS_UNIT_FACTOR : 1;
}

/**
 * Per-TEST timeout for the UNIT tier.
 *
 * Measured, not guessed: across one uncached run of all 697 unit files the
 * slowest single test was 4.8 s (`resources` filesystem-arm enumeration
 * positive control), and every test over 1 s lives in a file already on the
 * duration-budget allowlist. 15 s is ~3× that ceiling. The previous 60 s was
 * the integration tier's value applied by default, and it let a unit test hang
 * for a minute before anything said so.
 *
 * Windows gets {@link WINDOWS_UNIT_FACTOR}.
 */
const unitTestTimeout = 15_000 * unitPlatformFactor();

/**
 * Per-HOOK timeout for the UNIT tier: vitest's own 10 s default on Unix, and the
 * same {@link WINDOWS_UNIT_FACTOR} as {@link unitTestTimeout}. A flat 10 s gave a hook a
 * fifteenth of its test's Windows allowance, so a hook building a small git
 * fixture timed out on windows-latest while every test it fed had 150 s.
 */
const unitHookTimeout = 10_000 * unitPlatformFactor();

/**
 * Per-TEST timeout for the SYSTEM tier: 120 s (the value this tier always had),
 * floored at the integration tier's platform allowance — so 120 s on Unix and
 * 15 min on Windows. A floor, not a multiple: a multiple scaled by the Windows
 * factor turns a hang into half an hour that names no test.
 */
const systemTestTimeout = Math.max(120_000, platformTestTimeout);

/** Per-HOOK timeout for the system tier: 5 min, floored the same way (15 min on Windows). */
const systemHookTimeout = Math.max(300_000, platformTestTimeout);

declare module 'vitest' {
  /**
   * What every tier provides its test files, so a test that needs longer than
   * the default passes `atLeastTierTimeout(inject('tierTestTimeout'), budget)`
   * from `@vibe-agent-toolkit/utils/testing`: this machine's allowance is the
   * floor and the measured budget a ceiling over it — never a number that is
   * generous on one runner and the failure on another, never a multiple that
   * scales an hour by the Windows factor (enforced by: `local/no-literal-test-timeout`).
   */
  export interface ProvidedContext {
    tierTestTimeout: number;
    tierHookTimeout: number;
    /** Provided only where `vitest.fork-rss-budget.setup.js` is installed — see {@link forkRssBudgetMb}. */
    forkRssBudgetMb?: number;
  }
}

/**
 * The `provide` block of one tier: its two timeouts, as {@link ProvidedContext}
 * names them. Every config spreads its own, so `inject` is never undefined.
 */
function tierTimeouts(testTimeout: number, hookTimeout: number) {
  return {
    testTimeout,
    hookTimeout,
    provide: { tierTestTimeout: testTimeout, tierHookTimeout: hookTimeout },
  };
}

/** The unit tier's timeouts — see {@link unitTestTimeout} and {@link unitHookTimeout}. */
export const unitTierTimeouts = tierTimeouts(unitTestTimeout, unitHookTimeout);

export const unitPool = process.platform === 'win32' ? 'forks' : 'threads';

/**
 * Worker cap, shared by every tier — the one exception is a package that raises
 * its integration tier's cap ({@link cliIntegrationTestWorkers}).
 *
 * One number now covers both pools. Under vitest 3 this was two knobs
 * (`maxForks` for the Windows fork pool, `maxThreads` for the Unix thread pool)
 * and getting only one of them right left the other silently unbounded — a real
 * defect this file used to carry. `maxWorkers` is pool-agnostic, so that class
 * of mistake is gone.
 */
export const maxTestWorkers = 2;

/**
 * V8 old-space ceiling for a UNIT worker.
 *
 * ⚠️ The unit tier shipped with NO heap ceiling while integration and system
 * both had one, so a unit fork inherited Node's default — which scales with
 * host RAM and therefore never binds on a 16GB CI runner. That is the tier
 * whose worker deaths are hardest to read: a fork that dies takes the run's
 * exit code to 1 while printing no test-level failure, which vibe-validate's
 * extractor then reports as `0 test failure(s)` with an empty error list. A
 * bounded heap turns that into a deterministic, named OOM instead.
 *
 * 🪤 EMPTY on the thread pool, which is not a hedge — `worker_threads` REFUSES
 * this flag outright (`ERR_WORKER_INVALID_EXEC_ARGV`: "Initiated Worker with
 * invalid execArgv flags"), because a thread shares the host process's V8 heap
 * and cannot be given its own. Setting it unconditionally took every Unix unit
 * file to "no tests, 1 error" — which is why this is keyed on `unitPool` rather
 * than on platform: the pool is the thing that decides whether the flag is
 * legal, and a future move of Unix to forks should carry the cap with it.
 *
 * MEASURED, not guessed: `vitest run --pool=forks --logHeapUsage
 * --reporter=verbose` over every unit file on this tree (635 at the time; the
 * tracked count has grown since and nothing here depends on it) put the heaviest
 * at **166MB** (`dev-tools/test/local-eslint-rule-enablement.test.ts`), with the
 * since-split monolithic ESLint rule suite at 152MB and
 * `cli/test/commands/resources-check-payload.test.ts` at 151MB behind it. 512MB
 * is ~3.1x that, which covers the run-to-run variance the heap guard's own
 * budget comment describes. Re-measure with the same
 * command if a suite approaches the cap; the number, not the file names, is
 * what this constant rests on.
 *
 * Deliberately tighter than the 1024MB integration/system cap, because no unit
 * test loads a native ML model — a unit file approaching this ceiling is doing
 * integration-shaped work and should change tier rather than be given more
 * memory.
 */
export const unitExecArgv = unitPool === 'forks' ? ['--max-old-space-size=512'] : [];

/**
 * Dependencies vitest must TRANSFORM rather than externalize.
 *
 * `@vibe-validate/git` owns the `git` spawn that `runGit` wraps. Vitest
 * externalizes `node_modules` by default, and an externalized module never sees
 * `vi.mock('node:child_process')` — so a test that stubs the spawn to inspect
 * what reaches git keeps passing while REAL git runs underneath it. Measured:
 * `git-clone-env.test.ts` (which asserts that a clone of a *shorthand* URL
 * cannot block on a credential prompt) went 2-of-8 green that way, and
 * `git-utils.test.ts` 7-of-10 — in both cases only the call-count assertions
 * noticed, and a suite asserting return values alone would have been fully green
 * while testing a live subprocess.
 *
 * This belongs in all three tiers AND in the root config: a package-level run
 * (`cd packages/x && vitest`) uses the package's own config, so setting it only
 * at the root makes the same test pass from the repo root and fail from the
 * package directory.
 */
const inlineDeps = ['@vibe-validate/git'];

/**
 * The vendored TypeScript, loaded as the shipped code loads it: by Node, not through vitest's
 * transform. It is a 9 MB prebuilt CommonJS file, and vitest would rewrite and recompile it again for
 * every spec file that loads it. A `vi.mock` of it still applies, since what imports it is transformed.
 */
const externalDeps = [/\/resources\/(?:src|dist)\/vendor\/typescript\.cjs$/];

/** What every tier's config, the root's included, gives vitest as `server.deps`. */
export const testDeps = { inline: inlineDeps, external: externalDeps };

export const integrationPool = 'forks' as const;
/**
 * V8 old-space cap — bounds JS-HEAP blowups only. This does NOT bound the
 * native-memory risk (LanceDB's Arrow engine, onnxruntime models each
 * ~1-3GB resident OUTSIDE V8's heap) that `maxTestWorkers` already guards
 * via concurrency. 1024MB gives ~2.5x headroom over the heaviest measured
 * integration file (resource-compiler's language-service/transformer
 * suites, 231-382MB across repeated runs) while staying tight enough to
 * actually terminate a future JS-heap regression — unlike Node's default,
 * which scales with host RAM and never binds.
 */
export const integrationExecArgv = ['--max-old-space-size=1024'];

export interface UnitTestConfigOverrides {
  coverageExclude?: string[];
}

/** Builds the `test` block for a package's own vitest.config.ts (unit tests). */
export function createUnitTestConfig(overrides: UnitTestConfigOverrides = {}) {
  return {
    globals: true,
    environment: 'node' as const,
    setupFiles: [setupFilePath],
    include: ['test/**/*.test.ts', 'src/**/*.test.ts'],
    exclude: [
      '**/node_modules/**',
      '**/dist/**',
      '**/*.integration.test.ts',
      '**/*.system.test.ts',
    ],
    server: { deps: testDeps },
    // Hooks keep vitest's 10s default on purpose. Unit hooks should fail fast —
    // a unit hook that needs longer is doing real I/O and belongs in the
    // integration or system tier instead.
    ...unitTierTimeouts,
    clearMocks: CLEAR_MOCKS_BEFORE_EACH_TEST,
    pool: unitPool,
    maxWorkers: maxTestWorkers,
    execArgv: unitExecArgv,
    reporters: ['default'],
    coverage: {
      provider: 'v8' as const,
      reporter: UNIT_COVERAGE_REPORTERS,
      // Mirrors the root config's list minus the repo-wide paths; a per-package
      // run is a convenience, the root `test:coverage` run is the gate.
      exclude: [
        '**/*.d.ts',
        '**/dist/**',
        '**/node_modules/**',
        '**/test/**',
        '**/tests/**',
        '**/*.test.ts',
        '**/*.spec.ts',
        '**/types.ts',
        ...(overrides.coverageExclude ?? []),
      ],
    },
  };
}

/**
 * Integration-tier worker count for a package whose forks hold NO native memory
 * and whose suite is the tier's long pole: today, only `cli`.
 *
 * {@link maxTestWorkers} is 2 because a fork in `rag`, `rag-lancedb` or
 * `resource-compiler` holds 1-3 GB of native memory. `cli` is about 60 % of the
 * tier's test time (three serial `coverage.yml` runs: 383-402 s of 654-673 s, nearly
 * half of it the fault matrix) and almost four times the next longest package,
 * `resources` (103 s in one of them), so at 2 workers the whole `test:integration`
 * step waits on `cli` alone, on 2 of a 4-vCPU CI runner's cores, once the other
 * packages finish. A CI shard halves every package, so it holds in each half.
 *
 * Raising the cap is only safe while every fork stays small, and that is
 * checked, not asserted: a config that raises it gets
 * `vitest.fork-rss-budget.setup.js`, which fails a test file whose fork's peak
 * RSS passes {@link forkRssBudgetMb}. RSS, not "no native addon": `vat rag clear`
 * loads LanceDB's binding (~110 MB) to remove a directory, which is harmless —
 * the 1-3 GB is the engine or a model at WORK. The check sees the fork's own
 * process only. That no `cli` integration test spawns a model-loading `vat`
 * (those runs are in the system tier, which keeps its own cap) is an assumption
 * nothing enforces (not enforced); with 4 workers, up to 4 such children could
 * run at once where 2 could before.
 *
 * 4 is the vCPU count of the GitHub-hosted ubuntu-latest and windows-latest
 * runners the gate runs on — not `availableParallelism()`, which on a
 * developer machine would fork a dozen at once beside the rest of the tier.
 */
export const cliIntegrationTestWorkers = 4;

/**
 * Peak resident memory one fork of a raised-cap integration tier may reach, in MB.
 *
 * Measured on macOS on `cli`'s heaviest integration files (a fault-matrix
 * `top-level-build` shard, `projection-skill-extent-corpus`, `cli-basics`,
 * `rag clear`): 93-389 MB per fork; not yet sampled on Windows. 1536 MB is the
 * 1024 MB V8 heap cap ({@link integrationExecArgv}) plus 512 MB for everything
 * outside it, so four in-budget forks come to at most 6 GB of a 16 GB runner.
 * Beside them, under turbo's `--concurrency=4`, run up to three other packages'
 * 2 forks each — at most one of them from the native-memory chain (2 x 1-3 GB):
 * 10 forks on 4 vCPU at worst, where the cap of 2 everywhere allowed 8. A
 * detector, not a limit: a file past it fails, named, after it ran.
 *
 * The system tier carries the same budget on every fork (see
 * `createSystemTestConfig`): its in-process model holders, `rag-lancedb`'s forks,
 * peaked at 412-476 MB on macOS.
 */
export const forkRssBudgetMb = 1536;

/**
 * One CI job's share of an integration or system tier's files (`TEST_SHARD_ENV` in
 * packages/dev-tools/src/gate-parts.ts); unset, every file. Neither tier sets `passWithNoTests`:
 * vitest then fails a package with fewer files than there are shards, where it would run one of them
 * on nothing and pass.
 */
function shardFromEnvironment(): { shard?: string } {
  const shard = process.env['VAT_TEST_SHARD'];
  return shard === undefined || shard === '' ? {} : { shard };
}

export interface IntegrationTestConfigOverrides {
  exclude?: string[];
  /**
   * Raise the worker cap above {@link maxTestWorkers}. Doing so also installs the
   * per-fork RSS budget ({@link forkRssBudgetMb}), so a package can only raise it
   * while its forks stay small.
   */
  maxWorkers?: number;
}

/** Builds the `test` block for a package's own vitest.integration.config.ts. */
export function createIntegrationTestConfig(overrides: IntegrationTestConfigOverrides = {}) {
  const maxWorkers = overrides.maxWorkers ?? maxTestWorkers;
  const raised = maxWorkers > maxTestWorkers;
  const timeouts = tierTimeouts(platformTestTimeout, platformTestTimeout);
  return {
    globals: true,
    environment: 'node' as const,
    setupFiles: raised ? [setupFilePath, forkRssBudgetSetupPath] : [setupFilePath],
    include: [...INTEGRATION_TEST_GLOBS],
    exclude: ['**/node_modules/**', '**/dist/**', ...(overrides.exclude ?? [])],
    server: { deps: testDeps },
    // Integration hooks legitimately do real I/O (git subprocesses, fixture
    // hydration, temp-tree setup), so vitest's 10s default is too tight —
    // especially on slow Windows CI runners. Share the same platform-aware
    // ceiling the tests use.
    ...timeouts,
    provide: raised ? { ...timeouts.provide, forkRssBudgetMb } : timeouts.provide,
    ...shardFromEnvironment(),
    clearMocks: CLEAR_MOCKS_BEFORE_EACH_TEST,
    pool: integrationPool,
    maxWorkers,
    execArgv: integrationExecArgv,
    reporters: ['default'],
  };
}

/**
 * CLI system-test files that do not run on Windows, package-relative.
 *
 * They need symlinks (elevated privileges there), the bun wrapper (null exit
 * status), MCP package resolution, or a whole-project scan (10–20× slower on the
 * Windows runner). `skills-list-fixture` and `skills-validate-fixture` provide
 * the Windows coverage for the two `skills` verbs instead.
 *
 * ONE list, consumed by both `packages/cli/vitest.system.config.ts` (as is) and
 * the root `vitest.system.config.ts` (prefixed with the package path) — the two
 * used to carry their own copies of these six paths.
 */
export const WINDOWS_EXCLUDED_CLI_SYSTEM_TESTS: readonly string[] = [
  'test/system/bin-wrapper.system.test.ts',
  'test/system/mcp-stdio-protocol.system.test.ts',
  'test/system/skills-install-dev.system.test.ts',
  'test/system/skills-list.system.test.ts',
  'test/system/skills-uninstall.system.test.ts',
  'test/system/skills-validate.system.test.ts',
];

/** The Windows exclusions for `packages/cli`, or nothing elsewhere. */
export function windowsExcludedCliSystemTests(prefix = ''): string[] {
  return process.platform === 'win32' ? WINDOWS_EXCLUDED_CLI_SYSTEM_TESTS.map((p) => `${prefix}${p}`) : [];
}

export interface SystemTestConfigOverrides {
  exclude?: string[];
  /**
   * Lower the worker cap below {@link maxTestWorkers}, for a package whose system files each carry
   * a whole-repository proof: two of them side by side contend for the same cores and each takes
   * several times its own cost. Only `dev-tools` does; `turbo-test-concurrency.test.ts` pins which.
   */
  maxWorkers?: number;
}

/** Builds the `test` block for a package's own vitest.system.config.ts. */
export function createSystemTestConfig(overrides: SystemTestConfigOverrides = {}) {
  const timeouts = tierTimeouts(systemTestTimeout, systemHookTimeout);
  return {
    globals: true,
    environment: 'node' as const,
    // The per-fork RSS detector on every system fork — see the memory note at `maxWorkers`.
    setupFiles: [setupFilePath, forkRssBudgetSetupPath],
    include: [...SYSTEM_TEST_GLOBS],
    exclude: ['**/node_modules/**', '**/dist/**', ...(overrides.exclude ?? [])],
    // Hooks run expensive setup (vat build, git init, fixture hydration), so
    // vitest's 10s default is far too short. Both scale with the platform, as
    // the integration tier's do: a flat value is the slow runner's failure.
    ...timeouts,
    provide: { ...timeouts.provide, forkRssBudgetMb },
    server: { deps: testDeps },
    // Windows rmSync on large fixture trees can take significant time.
    teardownTimeout: 120_000,
    // Skipping the per-test streaming summary reduces main<->worker RPC pressure.
    reporters: SYSTEM_TIER_REPORTERS,
    // Tests emitting verbose console output pile RPC traffic onto the channel
    // every task update rides; write worker stdout directly instead.
    disableConsoleIntercept: true,
    clearMocks: CLEAR_MOCKS_BEFORE_EACH_TEST,
    pool: 'forks' as const,
    // The shared cap on EVERY platform. Windows ran serially (`singleFork`,
    // then `maxForks: 1` from #92) because under vitest 3 a worker whose event
    // loop a `spawnSync` blocked missed birpc's 60 s call deadline ("Timeout
    // calling onTaskUpdate"). Vitest 4 creates the runtime RPC with no call
    // deadline (`createRuntimeRpc`, `timeout: -1`; only worker start and stop
    // are timed), and turbo already ran up to four packages' system forks side
    // by side there, so the serial cap only slowed `cli`, the tier's long pole.
    //
    // Memory, measured (macOS, peak RSS sampled per process): the system tier's
    // model holders are `rag-lancedb`'s forks (LanceDB + ONNX in-process,
    // 412-476 MB) and the `vat rag` children they and `cli`'s rag files spawn
    // (377-481 MB) — not the 1-3 GB of the integration tier's native-memory
    // chain, which is why the system tier is not chained. Worst case under
    // `--concurrency=4`: 8 forks, each with one such child at a time, ~8 GB of a
    // 16 GB runner. Windows memory is NOT measured: no per-process sample, and
    // the detector above is no stand-in for one — it sees no `vat` child, and
    // there it reads the peak working set, which Windows trims (reads low) under
    // the very pressure in question; what fails there is commit charge. That a
    // system file loads no bigger model, and spawns no more than one
    // model-loading `vat` at a time, is an assumption (not enforced).
    maxWorkers: overrides.maxWorkers ?? maxTestWorkers,
    ...shardFromEnvironment(),
    // Same V8 old-space cap as `integrationExecArgv` — see its comment.
    // Heaviest measured system-test file: cli/inventory-parity.system.test.ts, ~196MB.
    execArgv: integrationExecArgv,
  };
}
