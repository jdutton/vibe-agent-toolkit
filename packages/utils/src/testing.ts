/**
 * Fixture primitives shared by suites in more than one package.
 *
 * Deliberately framework-free: nothing here imports `vitest`, so this module
 * stays a plain function library rather than something that registers hooks as a
 * side effect of being imported. Each suite owns its own `beforeEach`/
 * `afterEach` and calls these from inside them — two lines, which is below
 * anything worth sharing, while the part that is genuinely identical (mkdtemp,
 * write the literal, remove the tree) lives here once.
 *
 * It earned a home in `utils` the ordinary way: two packages needed it, not one
 * package speculating that a second might.
 *
 * ⛔ **Do not import `vitest` here to share the hook wrapper itself.**
 * `subpath-purity.test.ts` pins this entry at an EMPTY third-party set, and that
 * pin is load-bearing: `./testing` is a published subpath, so a test framework
 * reached from it becomes a runtime requirement for every adopter who imports
 * it. {@link replantableCorpus} exists precisely so the per-test wrapper each
 * suite still writes is three lines rather than twelve.
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { normalizedTmpdir } from './io/fs/path-io.js';
import type { UnreadablePolicy } from './listing-refusal.js';
import { safePath } from './path-core.js';

// The test-helpers module's surface: the git-environment detachment (`detachGitEnv`,
// `INHERITED_GIT_ENV`), the fs-refusal fakes (`refuseSyncFs` and siblings) and `errnoError`. This
// subpath is their ONE home; the `.` barrel does not carry them. Symlink creation
// (`createSymlink`, `symlinkCapability`) lives on `./io`, not here.
export * from './test-helpers.js';
// The crawl-timing recorder's test seams: read the snapshot, point it at a
// directory, flush a dump. Test scaffolding, so they live on this subpath and
// not on the runtime barrel that publishes the recorder itself.
export {
  __readCrawlTimingSnapshot,
  __setCrawlTimingForTest,
  __writeCrawlTimingDumpForTest,
} from './crawl-timing.js';
// The work counters' test seams: zero every counter (and lift a forbid), read
// the dump body the exit write would file, and make a forbidden count throw.
export { __readWorkCounterDumpForTest, __resetWorkCountersForTest, __timeIoForTest, __workerIoTimedForTest } from './exit-dumps.js';
export { __throwOnForbiddenWorkCountForTest } from './work-counters.js';
// The three fixture modules the sinks' suites share: the ONE temp-dir family,
// the host gates, and the hostile tree every sink is tested against.
// The absence-cause signature, shared by the CLI's I0 census and every test that plants a cause.
export * from './testing/absence-cause.js';
export * from './testing/archive-fixtures.js';
export * from './testing/executables.js';
export * from './testing/fault-fs.js';
// By name: the harness's vocabulary, not its op table (`OPS`, `OpSpec`, `PathShape` are `fault-fs.ts`'s
// own wiring, and an `export *` here made them this subpath's API). Pinned by `module-subpaths.test.ts`.
export { faultFsSpecOf, faultRuleOf, INJECTED_ERRNOS, injectedErrnoError } from './testing/fault-spec.js';
export type { FaultFsSpec, FaultRule, FaultSpec, FsApi, FsOpFamily, InjectedErrno } from './testing/fault-spec.js';
export * from './testing/git-members-fixture.js';
export * from './testing/hostile-tree.js';
export * from './testing/impersonated-host.js';
export * from './testing/io-moved.js';
export * from './testing/lfs-fixture.js';
export * from './testing/parse-limit-fixtures.js';
export * from './testing/plant-files.js';
export * from './testing/platform-gates.js';
export * from './testing/seeded-random.js';
export * from './testing/self-signed-cert.js';
export * from './testing/temp-dir.js';
export * from './testing/tier-timeout.js';
export * from './testing/tree-snapshot.js';
export * from './testing/verdict-normalize.js';
export * from './testing/work-spent.js';
export * from './testing/worker-io-fixture.js';

/** A planted fixture tree and the means to remove it. */
export interface TempCorpus {
  /** Absolute path to the tree's root. */
  root: string;
  /** Remove the tree. Safe to call when it is already gone. */
  cleanup: () => void;
}

/**
 * Write a literal corpus into a fresh temp directory.
 *
 * 🪤 Fixture files must NOT be byte-identical to each other when the suite is
 * about content-addressed behaviour: VAT's blobs are keyed on their bytes plus
 * the parser kind, so two files with the same content collapse into ONE blob and
 * assertions then describe whichever path sorted first. Give each fixture a
 * distinguishing marker line.
 *
 * ⚠️ The root is minted per call, so a suite that plants per test must call this
 * per test — a root captured once and reused across tests survives its own
 * `cleanup`.
 *
 * @param prefix - `mkdtemp` prefix, so a leaked directory names its own suite
 * @param corpus - Fixture name to file content; written verbatim as UTF-8.
 *   Names may include forward-slash subpaths only if their parents already exist
 * @returns The tree's root and its teardown
 */
export function createTempCorpus(
  prefix: string,
  corpus: Readonly<Record<string, string>>,
): TempCorpus {
  const root = mkdtempSync(safePath.join(normalizedTmpdir(), prefix));
  for (const [name, content] of Object.entries(corpus)) {
    writeFileSync(safePath.join(root, name), content, 'utf8');
  }
  return { root, cleanup: () => rmSync(root, { recursive: true, force: true }) };
}

/** A corpus that can be planted and cleared repeatedly — one tree per test. */
export interface ReplantableCorpus {
  /** Plant a fresh tree. Drive from the suite's `beforeEach`. */
  plant: () => void;
  /** Remove the current tree, if any. Drive from the suite's `afterEach`. */
  clear: () => void;
  /** The root minted by the most recent {@link plant}. */
  root: () => string;
}

/**
 * Hold a per-test corpus root, so a suite's hook wrapper is three lines.
 *
 * ⚠️ **The root comes back through a GETTER, never as a value.** A per-test
 * fixture is reminted for every test, so a root captured at registration time is
 * `undefined` in the first test and stale in every one after it. That mistake is
 * the reason this holder exists rather than each suite keeping its own `let`.
 *
 * ⭐ Framework-free on purpose: it takes no hooks and registers none, so the
 * suite still owns its own `beforeEach`/`afterEach` and this module keeps the
 * empty third-party set its purity pin asserts. See the module docstring.
 *
 * 🪤 `root()` before the first `plant()` THROWS by name. The shape it replaced
 * read an uninitialised `let` and raised `Cannot read properties of undefined`
 * from inside the fixture, which names neither the suite nor the missing hook.
 *
 * @param prefix - `mkdtemp` prefix, so a leaked directory names its own suite
 * @param corpus - Fixture name to file content, as {@link createTempCorpus} takes it
 * @returns Plant/clear/root, to be driven from the caller's own hooks
 */
export function replantableCorpus(
  prefix: string,
  corpus: Readonly<Record<string, string>>,
): ReplantableCorpus {
  let planted: TempCorpus | undefined;
  return {
    plant: () => {
      // 🪤 Removes any tree still standing FIRST. Nested `describe` blocks each
      // get their own `beforeEach` and vitest runs outer-then-inner before a
      // single `afterEach`, so a double plant is ordinary rather than exotic.
      // Overwriting the handle without this would leak the first tree for the
      // process's lifetime, silently and only on the suites that nest.
      planted?.cleanup();
      planted = createTempCorpus(prefix, corpus);
    },
    clear: () => {
      planted?.cleanup();
      planted = undefined;
    },
    root: () => {
      if (planted === undefined) {
        throw new Error(
          `replantableCorpus('${prefix}'): root() before plant() — the suite is missing its beforeEach`,
        );
      }
      return planted.root;
    },
  };
}

/**
 * The `unreadable` policy a FIXTURE crawl states: refuse, against the fixture
 * root, with a remedy that names the fixture rather than an adopter knob.
 *
 * A suite that is not ABOUT refusals still has to say what one would mean —
 * the policy is required, with no default, and test files are not typechecked
 * — and the honest answer for a planted tree is that a directory it cannot
 * list is a broken fixture, not a case to degrade around. A suite that IS
 * about refusals spells its own policy inline, because the policy is the
 * subject.
 *
 * @param root - The fixture root the refused directory is expressed against
 * @returns A `refuse` policy for `crawlDirectory` and the git listings
 */
export function refuseUnreadableFixture(root: string): UnreadablePolicy {
  return { refuse: { root, remedy: 'A test fixture must be listable in full; fix the fixture, not the walk.', side: 'source' } };
}
