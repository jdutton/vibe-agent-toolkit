/**
 * The one eviction statement of the three byte-budgeted tiers, run over each tier's own ledger.
 *
 * Reds, each planted once and seen failing:
 *
 * - the membership asked of the bound JSON again for each ledger row (`EXISTS`): the cost case, on
 *   every tier;
 * - one pass, sorting every member: the case of what is left out before the sort, on every tier;
 * - the membership left out or inverted, a tie broken by the row set's number, or by the ledger's own
 *   columns without its instance's: the victims case.
 */

import { DatabaseSync } from 'node:sqlite';

import { STORE_BOOKKEEPING_TABLES, type BookkeepingTable } from '@vibe-agent-toolkit/resources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBookkeepingTableSql, tierPastBudgetSql } from '../src/schema-sql.js';

const { blobKeys, rowSetInstances, rowSetKeys, reduceKeys } = STORE_BOOKKEEPING_TABLES;

/** One tier's ledger as the store prepares it. */
interface Tier {
  readonly ledger: BookkeepingTable;
  /** The column naming a member. */
  readonly member: string;
  /** File one member called `name`. */
  readonly file: (database: DatabaseSync, name: string, writtenAt: string) => void;
  /** What names a filed member in the statement, by its name. */
  readonly named: (database: DatabaseSync, name: string) => string | number;
}

const TIERS: readonly Tier[] = [
  {
    ledger: blobKeys,
    member: 'contentKey',
    file: (database, name, writtenAt) => { database.prepare('INSERT INTO "blob_keys" ("contentKey", "writtenAt", "bytes") VALUES (?, ?, 1)').run(name, writtenAt); },
    named: (_database, name) => name,
  },
  {
    // Members alike in every part but the last of their instance's.
    ledger: rowSetKeys,
    member: 'rowSetId',
    file: (database, name, writtenAt) => {
      const { lastInsertRowid } = database.prepare(`INSERT INTO "row_set_instances" (${rowSetInstances.unique.join(', ')}) VALUES (${rowSetInstances.unique.map(() => '?').join(', ')})`)
        .run(...rowSetInstances.unique.map((_, index) => (index === rowSetInstances.unique.length - 1 ? name : 'same')));
      database.prepare('INSERT INTO "row_set_keys" ("instanceId", "contentKey", "variant", "writtenAt", "bytes") VALUES (?, \'same\', \'same\', ?, 1)').run(lastInsertRowid, writtenAt);
    },
    named: (database, name) => Number(database.prepare(`SELECT "rowSetId" FROM "row_set_keys" JOIN "row_set_instances" USING ("instanceId") WHERE "${rowSetInstances.unique.at(-1) ?? ''}" = ?`).get(name)?.['rowSetId'] ?? -1),
  },
  {
    ledger: reduceKeys,
    member: 'reduceKey',
    file: (database, name, writtenAt) => { database.prepare('INSERT INTO "reduce_keys" VALUES (?, \'\', \'\', \'\', ?, 1)').run(name, writtenAt); },
    named: (_database, name) => name,
  },
];

/** Members of one byte each, in filing order: `c`, `b` and `d` share a stamp, and `a` is the oldest. */
const FILED = [['a', '1'], ['c', '2'], ['b', '2'], ['d', '2'], ['e', '3']] as const;

describe.each(TIERS)('the past-budget statement over $ledger.name', ({ ledger, member, file, named }) => {
  const sql = tierPastBudgetSql(ledger, member);
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    for (const table of [ledger, rowSetInstances]) database.exec(createBookkeepingTableSql(table));
    for (const [name, writtenAt] of FILED) file(database, name, writtenAt);
  });

  afterEach(() => {
    database.close();
  });

  const victims = (held: readonly string[], budget: number): unknown[] => {
    const nameOf = new Map(FILED.map(([name]) => [named(database, name), name]));
    return database.prepare(sql).all({ $held: JSON.stringify(held.map((name) => named(database, name))), $bytes: budget }).map((row) => nameOf.get(row[member] as string | number));
  };

  it('names the members past the budget in the order of the ledger\'s index, and never a held one', () => {
    // A row set's index leads with its instance, and each of these has its own, numbered as filed.
    const indexed = ledger === rowSetKeys ? FILED.map(([name]) => name) : ['a', 'b', 'c', 'd', 'e'];
    const inPlace = (names: readonly string[]): string[] => indexed.filter((name) => names.includes(name));
    const tied = ledger.autoIncrement ? ['b', 'c', 'd'] : ['d', 'b', 'c'];
    // `a` is held and counts first though it is the oldest; `absent` is in no ledger row.
    expect(victims(['a', 'absent'], 3)).toEqual(inPlace(tied.slice(1)));
    expect(victims(['a', 'absent'], 0)).toEqual(inPlace(['e', ...tied]));
    expect(victims([], 3)).toEqual(inPlace([...tied.slice(2), 'a']));
    expect(victims(FILED.map(([name]) => name), 0)).toEqual([]);
    expect(victims(['a'], FILED.length)).toEqual([]);
  });

  // A miss that walks the held members costs held times unheld. Read from the compiled program: the
  // query plan prints the same steps for both, and a time would depend on the machine.
  it('looks a member up among the held ones and never walks them', () => {
    const program = database.prepare(`EXPLAIN ${sql}`).all({ $held: '[]', $bytes: 0 });
    const cursorsOf = (opcodes: readonly string[]): unknown[] => program.filter((step) => opcodes.includes(String(step['opcode']))).map((step) => step['p1']);
    const lookedUp = cursorsOf(['Found', 'NotFound']);
    const walked = cursorsOf(['Rewind']);
    // The premise: the program looks something up, and walks something (the ledger).
    expect(lookedUp).not.toEqual([]);
    expect(walked).not.toEqual([]);
    expect(walked.filter((cursor) => lookedUp.includes(cursor))).toEqual([]);
  });

  // The victims are the same without it, and the sort of a whole ledger was most of what choosing them cost.
  it('leaves out every member newer than the cut before it sorts', () => {
    const program = database.prepare(`EXPLAIN ${sql}`).all({ $held: '[]', $bytes: 0 });
    // The last sort only puts the victims in place; the one before it is the running sum's.
    const summed = program.flatMap((step, at) => (step['opcode'] === 'SorterInsert' ? [at] : [])).at(-2) ?? -1;
    const loop = program.findLastIndex((step, at) => at < summed && step['opcode'] === 'Rewind');
    expect(loop, 'premise: a loop feeds the sort').toBeGreaterThan(-1);
    const skips = program.slice(loop, summed).filter((step) => ['Ge', 'Gt', 'Le', 'Lt'].includes(String(step['opcode'])) && Number(step['p2']) > Number(program[summed]?.['addr']));
    expect(skips).toHaveLength(1);
  });
});
