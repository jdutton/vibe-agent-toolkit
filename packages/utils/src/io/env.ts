/**
 * The environment variable naming VAT's persistable cache directory. Declared here, in the layer-0
 * package, so the cache root that reads it (`vatCacheRoot` in `@vibe-agent-toolkit/utils/io`) and
 * the test scratch that unsets it (`scratchTmpdirEnv` in `@vibe-agent-toolkit/utils/testing`)
 * spell it once.
 */
export const VAT_CACHE_DIR_ENV = 'VAT_CACHE_DIR';

/** The variable naming the directory a process writes its dump to. Counting does not depend on it. */
export const WORK_COUNTERS_ENV = 'VAT_WORK_COUNTERS';

/**
 * The variable naming the directory a process writes its git spawn log to: every git process the
 * process started, in order, with its arguments, working directory and phase. Counting `git.calls`
 * does not depend on it, as counting does not depend on {@link WORK_COUNTERS_ENV}; recording each
 * spawn's details does, so a process with no log holds none.
 */
export const GIT_SPAWNS_ENV = 'VAT_GIT_SPAWNS';

/**
 * The variable naming the directory a process writes its io times to. Unset, no io call is timed: a
 * count repeats exactly and costs nothing to keep, a time never repeats and is a contributor's question.
 */
export const IO_TIMING_ENV = 'VAT_IO_TIMING';

/**
 * The variable naming the directory a process writes its stored-reduce outcomes dump to. Named here, beside
 * {@link WORK_COUNTERS_ENV}, so the CLI's startup check, which must not load the
 * resources package to read it, and the dump that obeys it spell it once.
 */
export const REDUCE_OUTCOMES_ENV = 'VAT_REDUCE_OUTCOMES';

/**
 * The env var that selects `vat inventory`'s crawler.
 *
 * An environment switch rather than a config field, for the same reason
 * `VAT_CRAWL_TIMING` is one: this selects which INSTRUMENT runs, not what the
 * project means. It is also what makes the choice reachable from the lab, which
 * spawns the binary and controls its environment — a config field would put the
 * A and B arms in the subject's own tree, where a measurement would be editing
 * the thing it measures.
 */
export const INVENTORY_CRAWL_ENV = 'VAT_INVENTORY_CRAWL';

/**
 * The env var that selects — or now, DESELECTS — a projection store for this
 * process.
 *
 * 🔑 **The store is on by default, so this is the escape hatch rather than the
 * selector.** Any value the
 * off-parser does not read as false leaves the store selected, including the
 * historical `sqlite`, so every script and lab arm that names it explicitly
 * keeps working and keeps MEANING the same thing. See
 * `PROJECTION_STORE_OFF` for the one way out.
 *
 * An environment switch rather than a config field, for the same reason
 * `VAT_INVENTORY_CRAWL` and `VAT_EXTENT_SOURCE` are: it selects which
 * INSTRUMENT runs, not what the project means, and it has to be reachable from
 * the lab, which spawns the binary and controls its environment. A config field
 * would put the A and B arms inside the subject's own tree, where a measurement
 * edits the thing it measures.
 *
 * 🔑 It is read from the environment, and **every phase now runs in the process
 * that read it**, so `vat validate`'s phases cannot fail to see the selection
 * their orchestrator did. Which lanes share a store within one verb and across
 * invocations, with the measurements, and the ⚠️ one packaging enumeration still
 * on the walk: `docs/architecture/resource-scanning-and-caching.md` §3.7.
 */
export const PROJECTION_STORE_ENV = 'VAT_PROJECTION_STORE';

/**
 * The env var that turns VAT's disk caches off for a run.
 *
 * Not this module's invention — `ParseCache` has read it since the parse cache
 * shipped, and `vat`'s root `--no-cache` exports it from a `preAction` hook so
 * the decision reaches every spawned phase. Named here rather than spelled
 * inline so the projection store is visibly the same tenant as the caches the
 * flag was written for.
 */
export const CACHE_ENV = 'VAT_CACHE';

/**
 * The variable a TEST names a file with: while the file exists, the store is keyed with the hash
 * it holds in place of the snapshot's. Honoured only in a test process (`TEST_USER_STATE_UNDER`
 * set); no user sets either.
 *
 * It exists for one proof, the edit oracle's red seed (`cache-differential.ts`): a run made to key
 * the pre-edit tree after an edit is served the pre-edit extent, and the oracle must name the
 * edited path. The stale key cannot come from the environment instead: `runGit` scrubs an inherited
 * `GIT_INDEX_FILE`, so a test cannot point the snapshot at another index. A file, not a value, so
 * one cell's environment can prime on the real key (no file yet) and measure on the primed one.
 *
 * ⚠️ Under the seam a run can be served but never file an extent: `treeUnchanged` compares a fresh
 * snapshot's hash with the seamed one, which never agree, so every miss is `skipped-tree-changed`.
 * No seed may rely on a write made under the seam. An empty (whitespace-only) file throws.
 */
export const TEST_TREE_HASH_FILE_ENV = 'VAT_TEST_TREE_HASH_FILE';

/**
 * The variable a TEST sets to `1`: at the data stage's write point, the run's first `facts` row set is evicted from the store, as the row-set
 * budget would, so the copy that follows finds it gone. Honoured only in a test process
 * (`TEST_USER_STATE_UNDER` set); no user sets it.
 */
export const TEST_EVICT_ROW_SET_ENV = 'VAT_TEST_EVICT_ROW_SET';

/** As {@link TEST_EVICT_ROW_SET_ENV}, at the point just before a resolve step's declared read reads the store. */
export const TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV = 'VAT_TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ';

/**
 * The test seam for a reduce-tier eviction between validation and copy: set to `1`, the first
 * stored answer a step is about to read the rows of is evicted from the store first, as the reduce budget would.
 */
export const TEST_EVICT_REDUCE_BEFORE_COPY_ENV = 'VAT_TEST_EVICT_REDUCE_BEFORE_COPY';

/**
 * The test seam for a failed reduce write: set to `1`, the run's write of reduce answers (and
 * its re-stamp of the keys it holds) throws before it reaches the store.
 */
export const TEST_FAIL_REDUCE_WRITE_ENV = 'VAT_TEST_FAIL_REDUCE_WRITE';

/**
 * The variable a TEST that plants a store fault sets, to how many milliseconds the run then waits on
 * a lock (`0` for none). Without it a store failure in a test process is not forgiven: it is thrown,
 * so a statement of VAT's own that no longer runs fails the repository's tests instead of shipping
 * as a cache that never works. Honoured only in a test process (`TEST_USER_STATE_UNDER` set).
 */
export const TEST_STORE_FAULT_ENV = 'VAT_TEST_STORE_FAULT_MS';

/** The variable naming the directory the dump is written to. */
export const VALIDATE_DEBUG_FACTS_ENV = 'VAT_VALIDATE_DEBUG_FACTS';

/**
 * The env var selecting which implementation enumerates the `filesystem` extent.
 *
 * An environment switch rather than a config field: it selects which INSTRUMENT
 * runs, not what the project means, and it has to be reachable from the lab, which spawns the binary
 * and controls its environment. A config field would put the A and B arms inside
 * the subject's own tree, where a measurement edits the thing it measures.
 */
export const EXTENT_SOURCE_ENV = 'VAT_EXTENT_SOURCE';

/** The variable that turns the parse-timing split probe on and picks its order (`before` or `after`). */
export const PARSE_TIMING_SPLIT_ENV = 'VAT_PARSE_TIMING_SPLIT';

/**
 * The variable a test process sets to the tree its user state may be in: the OS temp directory, in
 * each spelling it has (`path.delimiter`-separated — on macOS `/var/…` and the `/private/var/…` it
 * links to). The repo's shared vitest setup arms it in every tier, and every `vat` child a test
 * spawns inherits it.
 */
export const TEST_USER_STATE_UNDER = 'VAT_TEST_USER_STATE_UNDER';

/**
 * Every environment variable VAT names, in code-unit order. Closed: a variable VAT reads or writes
 * by name is listed here, so {@link readEnv} and {@link setEnv} refuse a name nobody declared at
 * compile time. Seeded from every literal `process.env` read and write in shipping source, every
 * name read off a copy of it, and every constant above. A variable the operator names (a token
 * source, npm's lifecycle config) is not VAT's name: read it with {@link readOperatorEnv}.
 */
export const ENV_NAMES = [
  'ANTHROPIC_ADMIN_API_KEY',
  'ANTHROPIC_API_KEY',
  'ANTHROPIC_AUTH_TOKEN',
  'CLAUDE_CONFIG_DIR',
  'GH_TOKEN',
  'GITHUB_TOKEN',
  'GIT_CONFIG_COUNT',
  'NODE_OPTIONS',
  'OPENAI_API_KEY',
  'OPENAI_BASE_URL',
  'OPENAI_ORG_ID',
  'OPENAI_PROJECT_ID',
  'SystemRoot',
  'USER',
  'USERNAME',
  'VAT_BIN',
  'VAT_CACHE',
  'VAT_CACHE_DIR',
  'VAT_CONTEXT',
  'VAT_CONTEXT_PATH',
  'VAT_CRAWL_TIMING',
  'VAT_DEBUG',
  'VAT_EXTENT_SOURCE',
  'VAT_GIT_SPAWNS',
  'VAT_INVENTORY_CRAWL',
  'VAT_IO_TIMING',
  'VAT_LINKAUTH_ALLOW_COMMAND',
  'VAT_PARSE_LOOK_AHEAD',
  'VAT_PARSE_POOL_MIN_MISSES',
  'VAT_PARSE_POOL_SIZE',
  'VAT_PARSE_TIMING',
  'VAT_PARSE_TIMING_SPLIT',
  'VAT_PARSE_TRANSPORT',
  'VAT_PROJECTION_STORE',
  'VAT_REDUCE_OUTCOMES',
  'VAT_ROOT_DIR',
  'VAT_TEST_CONFIG',
  'VAT_TEST_EVICT_REDUCE_BEFORE_COPY',
  'VAT_TEST_EVICT_ROW_SET',
  'VAT_TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ',
  'VAT_TEST_FAIL_REDUCE_WRITE',
  'VAT_TEST_ROOT',
  'VAT_TEST_STORE_FAULT_MS',
  'VAT_TEST_TREE_HASH_FILE',
  'VAT_TEST_USER_STATE_UNDER',
  'VAT_VALIDATE_DEBUG_FACTS',
  'VAT_WORK_COUNTERS',
] as const;

/** One variable VAT names. */
export type EnvName = (typeof ENV_NAMES)[number];

/**
 * Why code reads a variable whose name the operator chose rather than VAT:
 * - `linkAuthToken`: the variable a link-auth token source names; read by its exact name.
 * - `npmConfig`: an npm lifecycle variable (`npm_config_*`); read case-insensitively, because npm
 *   sets them lowercase and Windows may hand a child the uppercase spelling.
 */
export type OperatorEnvPurpose = 'linkAuthToken' | 'npmConfig';

/**
 * The value of the variable whose name matches `name` in any casing, the first in the environment's
 * own order. Windows environment names are case-insensitive, and a shell can hand a child either
 * spelling (Git Bash passes `SYSTEMROOT`), so a lookup that must find the variable however it was
 * spelled goes through here.
 */
function anyCasingValue(name: string): string | undefined {
  const lower = name.toLowerCase();
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toLowerCase() === lower) return value;
  }
  return undefined;
}

/**
 * The variable's own value, never one inherited from `Object.prototype` (`__proto__`). On Windows a
 * name is found in any casing, as Windows itself finds it; elsewhere only by its exact name.
 */
function ownValue(name: string): string | undefined {
  if (Object.hasOwn(process.env, name)) return process.env[name];
  return process.platform === 'win32' ? anyCasingValue(name) : undefined;
}

/** Reads a variable VAT names. */
export function readEnv(name: EnvName): string | undefined {
  return ownValue(name);
}

/** The one writer of the environment: later code in this process and every child it spawns see it. */
export function setEnv(name: EnvName, value: string): void {
  process.env[name] = value;
}

/** Reads a variable the operator named, as its purpose requires. */
export function readOperatorEnv(name: string, purpose: OperatorEnvPurpose): string | undefined {
  const direct = ownValue(name);
  if (direct !== undefined || purpose === 'linkAuthToken') return direct;
  // npmConfig: a child may have received the name in another casing on any host (npm sets them
  // lowercase, Windows may hand a child the uppercase spelling, and a merged env object can carry both).
  return anyCasingValue(name);
}

/**
 * A frozen copy of the whole environment, for a spawned child's `env` or a cache key. Never look a
 * name up in it: the copy is a plain object, so it loses Windows' case-insensitive lookup. Read a
 * name with {@link readEnv} or {@link readOperatorEnv}, or look it up in {@link operatorEnvironment}.
 */
export function envSnapshot(): Readonly<Record<string, string | undefined>> {
  return Object.freeze({ ...process.env });
}

/**
 * The live environment itself, for code that looks up names the operator chose and only knows at
 * run time. On Windows its lookups ignore case, as Windows does: `PATH` finds `Path`, which it does not in an
 * {@link envSnapshot}. Changes show in it, so take a snapshot where the values must hold still.
 */
export function operatorEnvironment(): Readonly<NodeJS.ProcessEnv> {
  return process.env;
}
