/**
 * The uses of the I/O set that stay outside the io module. Written by hand, held both ways by
 * `entries.ts`: an entry needs its use, and a "(permanent exception)" heading in
 * `docs/contributing/debt.md`. An entry may be added: its written reason is judged in review, not by a
 * check. What is only waiting to move is in `temporary-entries.generated.ts`.
 */

import type { PermanentEntry } from './entries.js';

const HOOKS = 'Process-wide hooks reached through globalThis or process (permanent exception)';
const CODE_LOADING = 'Code loading by createRequire beside io/resolve (permanent exception)';
const WORKERS = 'Worker threads outside the io module (permanent exception)';
const SQLITE = 'SQLite files opened outside the io module (permanent exception)';
const OUTPUT = 'Output written by writeSync outside the io module (permanent exception)';
const LANCEDB = "LanceDB's native addon does its own I/O (permanent exception)";

const RESOURCES = 'packages/resources/src';
const PARSE_WORKER = 'parse-worker';
const VAT_BIN = 'packages/vibe-agent-toolkit/bin/vat';

function loads(file: string, reason: string): PermanentEntry {
  return { file, kind: 'builtin', member: 'node:module#createRequire', reason, debt: CODE_LOADING };
}

function thread(module: string, binding: string, reason: string): PermanentEntry {
  return { file: `${RESOURCES}/${module}.ts`, kind: 'builtin', member: `node:worker_threads#${binding}`, reason, debt: WORKERS };
}

function database(module: string, reason: string): PermanentEntry {
  return { file: `packages/projection-sqlite/src/${module}.ts`, kind: 'builtin', member: 'node:sqlite#DatabaseSync', reason, debt: SQLITE };
}

function onGlobalThis(file: string, reason: string): PermanentEntry {
  return { file, kind: 'value', member: 'globalThis', reason, debt: HOOKS };
}

export const IO_BOUNDARY_PERMANENT: readonly PermanentEntry[] = [
  loads(`${RESOURCES}/projection/data-extractor.ts`, 'loads `jsonc-parser` on first use'),
  loads(`${RESOURCES}/projection/data-ini.ts`, 'loads `ini` on first use'),
  loads(VAT_BIN, 'finds the installed cli before any of VAT is loaded'),
  { file: VAT_BIN, kind: 'load', member: 'import()', reason: 'runs the cli it found, whose path is known only then', debt: CODE_LOADING },

  thread('parse-cache', 'threadId', 'keeps two threads from writing one temporary file name'),
  thread('parse-collector', 'threadId', 'names the thread that holds the pool lock'),
  thread('parse-pool', 'Worker', 'starts the parse threads'),
  thread('parse-timing', 'isMainThread', 'only the main thread writes the timing dump'),
  thread('parse-timing', 'threadId', 'labels a thread in the timing dump'),
  thread(PARSE_WORKER, 'parentPort', 'receives documents and returns facts'),
  thread(PARSE_WORKER, 'resourceLimits', 'reads the heap this thread was given'),
  thread(PARSE_WORKER, 'workerData', 'reads the limits the pool set'),

  database('run-database', 'opens the in-memory database a run queries'),
  database('store', 'opens the stored projection; `store.*` counts it'),

  { file: 'packages/cli/src/utils/output.ts', kind: 'builtin', member: 'node:fs#writeSync', reason: 'stdout must be drained before `process.exit`', debt: OUTPUT },

  { file: 'packages/rag-lancedb/src/lancedb-rag-provider.ts', kind: 'package', member: '@lancedb/lancedb', reason: 'the addon opens its own files', debt: LANCEDB },

  onGlobalThis('packages/utils/src/work-counters.ts', 'reads the flag the shared test setup leaves, which imports no package'),
  onGlobalThis('packages/utils/src/errors/suppressed-faults.ts', 'one registry for a `src` and a `dist` copy of the module'),
  onGlobalThis('packages/utils/src/io/place/counting-window.ts', 'one window for a `src` and a `dist` copy of the module'),
  onGlobalThis(`${RESOURCES}/projection/io-window.ts`, 'finds the window function the lab installs'),
  onGlobalThis(`${RESOURCES}/parse-collector.ts`, 'finds the `gc` that --expose-gc adds'),
  { file: 'packages/utils/src/terminating-signals.ts', kind: 'process', member: 'kill', reason: 'raises the received signal again on this process', debt: HOOKS },
  { file: 'packages/cli/src/bin.ts', kind: 'process', member: 'chdir', reason: 'applies --cwd before any command runs', debt: HOOKS },
  { file: 'packages/cli/src/utils/sqlite-experimental-warning.ts', kind: 'value', member: 'process', reason: 'patches `process.emitWarning` to drop one warning', debt: HOOKS },
];
