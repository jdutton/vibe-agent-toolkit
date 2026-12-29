/**
 * A numbered ledger's statements say where each column is bound, so the order a table declares its
 * columns in decides nothing: each case runs over the declared table and over its reverse.
 */

import { DatabaseSync } from 'node:sqlite';

import { STORE_BOOKKEEPING_TABLES, type BookkeepingTable } from '@vibe-agent-toolkit/resources';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { createBookkeepingTableSql, named, recordNumberedSql, ROW_SET_LOOKUP_COLUMNS, selectNumberSql, selectRowSetNumberSql } from '../src/schema-sql.js';

const { blobKeys, rowSetInstances, rowSetKeys } = STORE_BOOKKEEPING_TABLES;

/** A table declared the other way round. */
function reversed(table: BookkeepingTable): BookkeepingTable {
  return { ...table, columns: table.columns.toReversed(), unique: table.unique.toReversed() };
}

describe.each([blobKeys, rowSetInstances, rowSetKeys])('the statements over $name', (declared) => {
  const number = String(declared.primaryKey[0]);
  /** A value for each column but the number, no two alike. */
  const row = Object.fromEntries(declared.columns.filter(({ name }) => name !== number).map(({ name, type }, at) => [name, type === 'INTEGER' ? at : name]));
  const identity = Object.fromEntries(declared.unique.map((name) => [name, row[name] ?? null]));

  it.each([['as declared', declared], ['reversed', reversed(declared)]])('file and find a row by name, %s', (_order, table) => {
    const database = new DatabaseSync(':memory:');
    try {
      database.exec(createBookkeepingTableSql(table));
      const updated = Object.keys(row).filter((name) => !table.unique.includes(name));
      const recorded = database.prepare(recordNumberedSql(table, number, updated.length > 0 ? updated : table.unique.slice(0, 1))).get(row);
      expect({ ...database.prepare(`SELECT * FROM "${table.name}"`).get() }).toEqual({ ...row, ...recorded });
      expect(database.prepare(selectNumberSql('main', table, number, named)).get(identity)).toEqual(recorded);
      if (declared !== rowSetKeys) return;
      const lookup = database.prepare(selectRowSetNumberSql('main'));
      expect(ROW_SET_LOOKUP_COLUMNS.toSorted(compareCodeUnits)).toEqual(table.unique.toSorted(compareCodeUnits));
      expect(lookup.get(...ROW_SET_LOOKUP_COLUMNS.map((name) => row[name] ?? null))).toEqual(recorded);
    } finally {
      database.close();
    }
  });
});
