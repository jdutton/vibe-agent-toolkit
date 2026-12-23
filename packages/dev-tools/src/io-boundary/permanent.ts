/**
 * The uses of the I/O set that stay outside the io module. Written by hand, held both ways by
 * `entries.ts`: an entry needs its use, and a "(permanent exception)" heading in
 * `docs/contributing/debt.md`. An entry may be added: its written reason is judged in review, not by a
 * check. What is only waiting to move is in `temporary-entries.generated.ts`.
 */

import type { PermanentEntry } from './entries.js';

const HOOKS = 'The warning filter patches process.emitWarning (permanent exception)';
const SQLITE = 'SQLite files opened outside the io module (permanent exception)';
const LANCEDB = "LanceDB's native addon does its own I/O (permanent exception)";

function database(module: string, reason: string): PermanentEntry {
  return { file: `packages/projection-sqlite/src/${module}.ts`, kind: 'builtin', member: 'node:sqlite#DatabaseSync', reason, debt: SQLITE };
}

export const IO_BOUNDARY_PERMANENT: readonly PermanentEntry[] = [
  database('run-database', 'opens the in-memory database a run queries'),
  database('store', 'opens the stored projection; `store.*` counts it'),

  { file: 'packages/rag-lancedb/src/lancedb-rag-provider.ts', kind: 'package', member: '@lancedb/lancedb', reason: 'the addon opens its own files', debt: LANCEDB },

  { file: 'packages/cli/src/utils/sqlite-experimental-warning.ts', kind: 'value', member: 'process', reason: 'patches `process.emitWarning` to drop one warning', debt: HOOKS },
];
