/**
 * The extent rows a store files in groups, read from its file by a connection of the test's own: what
 * makes the exact number of rows an edit writes knowable.
 *
 * The store deals a table's rows into groups by a hash of their primary key and files whole groups
 * (`packages/projection-sqlite/src/extent-groups.ts`). The key holds the root's id, a hash of its
 * absolute path, so under a random temp directory a changed row now and then shares its group with
 * rows that did not change, and the write rightly inserts those too. How many is a fact of this run's
 * path, so it is read from the groups, by content, never from what the store says it wrote.
 *
 * So a seed that uses this does not hold how finely rows are grouped: a store that dealt a table into
 * fewer groups would pass. `packages/projection-sqlite/test/integration/extent-groups.integration.test.ts`
 * holds that.
 */

import { existsSync, readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';

import { safePath } from '@vibe-agent-toolkit/utils';

/** One stored group: each row as text, its table first. */
type StoredGroup = readonly string[];

/**
 * Every extent group the stores under a cache directory hold.
 *
 * @param cacheDir - The run's `VAT_CACHE_DIR`, or undefined when it has none
 * @returns The groups; none before the first store is written
 */
export function storedGroups(cacheDir: string | undefined): readonly StoredGroup[] {
  if (cacheDir === undefined || !existsSync(cacheDir)) return [];
  return readdirSync(cacheDir, { recursive: true, encoding: 'utf8' })
    .filter((path) => path.endsWith('projection.db'))
    .flatMap((path) => groupsIn(safePath.join(cacheDir, path)));
}

/** @returns The groups of one store file */
function groupsIn(file: string): StoredGroup[] {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    const relations = database.prepare('SELECT DISTINCT "relation" AS "name" FROM "extent_groups"').all().map((row) => String(row['name']));
    return relations.flatMap((relation) => {
      const groups = new Map<unknown, string[]>();
      for (const { groupId, ...row } of database.prepare(`SELECT * FROM "${relation}" ORDER BY "groupId", "groupOrdinal"`).all()) {
        delete row['groupOrdinal'];
        const rows = groups.get(groupId) ?? [];
        rows.push(JSON.stringify([relation, row]));
        groups.set(groupId, rows);
      }
      return [...groups.values()];
    });
  } finally {
    database.close();
  }
}

/**
 * How many unchanged rows a write had to insert again because they share a group with a changed one:
 * the rows already held, of each group whose content was not.
 *
 * A group whose content was held must be reused, so a store that files one again writes more than the
 * rows changed plus this many.
 *
 * @param before - The groups held before the write
 * @param after - The groups held after it
 * @returns The count, 0 when no changed row shares a group
 */
export function unchangedRowsRefiled(before: readonly StoredGroup[], after: readonly StoredGroup[]): number {
  const heldGroups = new Set(before.map((group) => group.join('\n')));
  const heldRows = new Set(before.flat());
  return after.filter((group) => !heldGroups.has(group.join('\n'))).flat().filter((row) => heldRows.has(row)).length;
}
