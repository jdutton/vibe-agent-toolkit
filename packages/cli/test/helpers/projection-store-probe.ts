/**
 * Observing what a spawned `vat` run did with the **projection store**.
 *
 * Shared by the suites that measure the store from outside the process, because
 * the store's effects are only visible on disk and in the crawl-timing dump:
 *
 * - `projection-store-cache-control.system.test.ts` — that the cache
 *   controls reach it across the spawn.
 * - the I0 differential (`cache-differential.ts`, run by every
 *   `cache-differential-*.system.test.ts`) — that the ANSWER is the same
 *   whether or not it is engaged.
 *
 * ## 🪤 Rows, never file size
 *
 * A SQLite database allocates by page, so a store holding nothing and a store
 * holding a whole corpus can both be 118,784 bytes. Everything here counts ROWS,
 * out of the file, with the store's own connection closed.
 *
 * ## How an arm's store is isolated
 *
 * `VAT_CACHE_DIR` names the arm's cache root, and it is the only mechanism
 * either suite uses: the store lands under it, at
 * `<root>/<namespace>/projection-<shape>/projection.db` (and so does the parse
 * cache). The default root is one database per VAT release, shared by every
 * root on the machine, so an arm that does not redirect it is reading and
 * writing the developer's live cache.
 *
 * 🪤 Both suites import the variable's NAME (`VAT_CACHE_DIR_ENV`) from
 * `@vibe-agent-toolkit/resources` rather than spelling it here, and that is not
 * tidiness. A store nothing redirected
 * lands in the shared default, so every probe below then reads a directory no
 * run ever touched — and each one answers `[]` or `0`, which is exactly what a
 * clean "nothing was written" arm looks like. The isolation and the assertions
 * fail silently in the same direction, so only a positive control (an arm that
 * requires rows to BE there) can tell the two apart.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { isProjectionTable, quoteIdentifier, storedRelationSpecs } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { direntKindFollowingSync } from '@vibe-agent-toolkit/utils/io';

/** Every file under a directory, recursively; a symbolic link is refused (nothing here makes one, and a byte scan must not skip one). */
export function filesUnder(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true }).flatMap((entry) => {
    if (entry.isSymbolicLink()) throw new Error(`a symbolic link under ${root}: ${entry.name}`);
    return entry.isFile() ? [safePath.join(entry.parentPath, entry.name)] : [];
  });
}

/**
 * Every `projection.db` under one isolated temp directory.
 *
 * Searched rather than derived: the path carries a release namespace and a
 * projection shape digest, and restating either here would make a caller fail
 * for a reason that has nothing to do with the store. Finding none is a real
 * answer — no store was ever opened.
 *
 * @param root - The directory one arm's store was isolated to
 * @returns Absolute paths of every store file found, in walk order
 */
export function storeFilesUnder(root: string): string[] {
  const found: string[] = [];
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const child = safePath.join(directory, entry.name);
      if (direntKindFollowingSync(directory, entry, root) === 'directory') visit(child);
      else if (entry.name === 'projection.db') found.push(child);
    }
  };
  visit(root);
  return found;
}

/** The blob-scoped tables: every table a blob's facts live in. */
export const BLOB_TABLES = storedRelationSpecs().filter(isProjectionTable).filter((spec) => spec.scope === 'blob');

/** The number a content key's stored rows carry, as a subquery binding the key. */
export const BLOB_NUMBER = '(SELECT "blobId" FROM "blob_keys" WHERE "contentKey" = ?)';

/** Rows each blob-scoped table holds for one content key. */
export function blobRowCounts(database: DatabaseSync, key: string): Record<string, number> {
  return Object.fromEntries(BLOB_TABLES.map(({ name }) =>
    [name, (database.prepare(`SELECT COUNT(*) AS n FROM ${quoteIdentifier(name)} WHERE "blobId" = ${BLOB_NUMBER}`).get(key) as { n: number }).n]));
}

/**
 * Delete one content key's rows from some blob-scoped tables, and leave its ledger row: a damaged store.
 *
 * @param database - The store, open to write
 * @param key - The content key
 * @param tables - The tables
 * @returns How many rows went
 */
export function deleteBlobRows(database: DatabaseSync, key: string, tables: readonly { readonly name: string }[]): number {
  return tables.reduce((sum, { name }) =>
    sum + Number(database.prepare(`DELETE FROM ${quoteIdentifier(name)} WHERE "blobId" = ${BLOB_NUMBER}`).run(key).changes), 0);
}

/**
 * Evict one content key as the store's own eviction does: its rows in every blob-scoped table, then
 * its ledger row, in one transaction. On a caller's own connection, so it can run between a read and
 * its copy.
 *
 * What is left is counted by the number read before the ledger row went: through the ledger, an
 * evicted key's rows are none whether or not they were deleted.
 *
 * @param database - The store, open to write
 * @param key - The content key
 * @returns How many rows went
 * @throws Error When the ledger does not hold the key, or a table still holds a row of its number
 */
export function evictStoredBlob(database: DatabaseSync, key: string): number {
  const number = database.prepare('SELECT "blobId" FROM "blob_keys" WHERE "contentKey" = ?').get(key)?.['blobId'];
  if (number === undefined) throw new Error(`The store holds no content key ${key} to evict`);
  database.exec('BEGIN IMMEDIATE');
  const rows = deleteBlobRows(database, key, BLOB_TABLES);
  database.prepare('DELETE FROM "blob_keys" WHERE "contentKey" = ?').run(key);
  database.exec('COMMIT');
  const left = BLOB_TABLES.filter(({ name }) => database.prepare(`SELECT 1 FROM ${quoteIdentifier(name)} WHERE "blobId" = ? LIMIT 1`).get(number) !== undefined);
  if (left.length > 0) throw new Error(`Evicting ${key} left rows in ${left.map(({ name }) => name).join(', ')}`);
  return rows;
}

/**
 * Rows held across every table of every store under one temp directory.
 *
 * @param root - The directory one arm's store was isolated to
 * @returns Total rows, which is 0 both for "no store file" and "an empty one"
 */
export function rowsStoredUnder(root: string): number {
  let total = 0;
  for (const file of storeFilesUnder(root)) {
    const database = new DatabaseSync(file, { readOnly: true });
    try {
      for (const { name } of database
        .prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*'")
        .all() as { name: string }[]) {
        total += (database.prepare(`SELECT COUNT(*) AS total FROM "${name}"`).get() as { total: number }).total;
      }
    } finally {
      database.close();
    }
  }
  return total;
}

/**
 * Which contributors a run charged time to, as `VAT_CRAWL_TIMING` recorded them.
 *
 * @param timingDir - The directory one arm's `VAT_CRAWL_TIMING` pointed at
 * @returns Every charged contributor id, with repeats — one per recorded pass
 */
export function contributorsCharged(timingDir: string): string[] {
  return timingDumps(timingDir).flatMap((dump) => dump.entries.map((entry) => entry.contributorId));
}

/**
 * How many TIMES a run invoked each contributor, summed across its processes.
 *
 * 🪤 **Not what {@link contributorsCharged} answers, and the difference is the
 * whole question when counting populations.** A dump holds one ROW per
 * `(stratum, pass, contributorId)`, with a `calls` counter inside it — so a
 * contributor invoked once and a contributor invoked five times produce the
 * same single entry, and a list of ids can never say how many populations a run
 * performed. Only `calls` can.
 *
 * Summed across dump files because a `vat` invocation is not always one process
 * — the shipped `bin/vat` wrapper re-dispatches, and each process files its own
 * dump. A count that read one file would be a count of whichever file
 * `readdir` returned first.
 *
 * @param timingDir - The directory one run's `VAT_CRAWL_TIMING` pointed at
 * @returns Contributor id to invocation count; absent means never invoked
 */
export function chargedCalls(timingDir: string): Record<string, number> {
  const totals: Record<string, number> = {};
  for (const dump of timingDumps(timingDir)) {
    for (const entry of dump.entries) {
      totals[entry.contributorId] = (totals[entry.contributorId] ?? 0) + entry.calls;
    }
  }
  return totals;
}

/** Every crawl-timing dump one run left behind, parsed. */
function timingDumps(timingDir: string): { entries: { contributorId: string; calls: number }[] }[] {
  return readdirSync(timingDir).map(
    (file) =>
      JSON.parse(readFileSync(safePath.join(timingDir, file), 'utf-8')) as {
        entries: { contributorId: string; calls: number }[];
      },
  );
}
