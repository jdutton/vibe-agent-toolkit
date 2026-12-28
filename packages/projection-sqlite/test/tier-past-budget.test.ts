/**
 * The one eviction statement of the three byte-budgeted tiers, run over each tier's own ledger.
 *
 * Reds, each planted once and seen failing:
 *
 * - the membership read as a value (`(ids) IN (...) AS "held"`), or asked of the bound JSON again for
 *   each ledger row (`EXISTS`): the cost case, on every tier;
 * - the membership left out or inverted, or taken from the first identity column alone: the victims
 *   case.
 */

import { DatabaseSync } from 'node:sqlite';

import { STORE_BOOKKEEPING_TABLES } from '@vibe-agent-toolkit/resources';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { createBookkeepingTableSql, tierPastBudgetSql } from '../src/schema-sql.js';

const { blobKeys, rowSetKeys, reduceKeys } = STORE_BOOKKEEPING_TABLES;

/** Each tier as the store prepares it, and the columns its ledger requires beside a member's own. */
const TIERS = [
  { ledger: blobKeys, identity: blobKeys.unique, tieBreak: 'identity', others: [] },
  { ledger: rowSetKeys, identity: rowSetKeys.unique, tieBreak: 'identity', others: [] },
  { ledger: reduceKeys, identity: reduceKeys.primaryKey, tieBreak: 'insertion', others: ['reduce', 'subject', 'anchor'] },
] as const;

/** Members of one byte each, in filing order: `c`, `b` and `d` share a stamp, and `a` is the oldest. */
const FILED = [['a', '1'], ['c', '2'], ['b', '2'], ['d', '2'], ['e', '3']] as const;

describe.each(TIERS)('the past-budget statement over $ledger.name', ({ ledger, identity, tieBreak, others }) => {
  const sql = tierPastBudgetSql(ledger, identity, tieBreak);
  /** A member differing from every other in its last identity column only. */
  const member = (name: string): readonly string[] => identity.map((_, index) => (index === identity.length - 1 ? name : 'same'));
  let database: DatabaseSync;

  beforeEach(() => {
    database = new DatabaseSync(':memory:');
    database.exec(createBookkeepingTableSql(ledger));
    const columns = [...identity, ...others, 'writtenAt', 'bytes'];
    const insert = database.prepare(`INSERT INTO "${ledger.name}" (${columns.join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`);
    for (const [name, writtenAt] of FILED) insert.run(...member(name), ...others.map(() => ''), writtenAt, 1);
  });

  afterEach(() => {
    database.close();
  });

  const victims = (held: readonly string[], budget: number): unknown[] =>
    database.prepare(sql).all(JSON.stringify(held.map((name) => member(name))), budget).map((row) => row[identity.at(-1) ?? '']);

  it('names the members past the budget, newest first, and never a held one', () => {
    const tied = tieBreak === 'identity' ? ['b', 'c', 'd'] : ['d', 'b', 'c'];
    // `a` is held and counts first though it is the oldest; `absent` is in no ledger row.
    expect(victims(['a', 'absent'], 3)).toEqual(tied.slice(1));
    expect(victims(['a', 'absent'], 0)).toEqual(['e', ...tied]);
    expect(victims([], 3)).toEqual([...tied.slice(2), 'a']);
    expect(victims(FILED.map(([name]) => name), 0)).toEqual([]);
    expect(victims(['a'], FILED.length)).toEqual([]);
  });

  // A miss that walks the held members costs held times unheld. Read from the compiled program: the
  // query plan prints the same steps for both, and a time would depend on the machine.
  it('looks a member up among the held ones and never walks them', () => {
    const program = database.prepare(`EXPLAIN ${sql}`).all('[]', 0);
    const cursorsOf = (opcodes: readonly string[]): unknown[] => program.filter((step) => opcodes.includes(String(step['opcode']))).map((step) => step['p1']);
    const lookedUp = cursorsOf(['Found', 'NotFound']);
    const walked = cursorsOf(['Rewind']);
    // The premise: the program looks something up, and walks something (the ledger).
    expect(lookedUp).not.toEqual([]);
    expect(walked).not.toEqual([]);
    expect(walked.filter((cursor) => lookedUp.includes(cursor))).toEqual([]);
  });
});
