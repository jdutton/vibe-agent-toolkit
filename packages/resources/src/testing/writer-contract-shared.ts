/**
 * What the writer contracts share: the share of its budget an eviction leaves; and, for the blob and row-set tiers,
 * the cases both run, named once so the two suites cannot drift apart on what a case claims, and the
 * fixture minting they both do.
 */

import { deepStrictEqual } from 'node:assert/strict';

/** The share of a passed budget an eviction leaves in every byte-budgeted tier. */
export const EVICTION_LEAVES = 0.9;

/**
 * The budget whose eviction leaves room for exactly `bytes`.
 *
 * @param bytes - The bytes an eviction is to leave room for
 * @returns The budget, itself more than `bytes`
 */
export function budgetLeaving(bytes: number): number {
  return Math.ceil(bytes / EVICTION_LEAVES);
}

/** What a contract subject offers a case about recency. */
export interface StampAging {
  /**
   * Make every stamp the ledger holds older than any a later write gives, their order among
   * themselves kept, so a case about recency never waits on a clock. A store that orders by
   * something other than time has nothing to do.
   */
  ageStamps(): Promise<void>;
}

/** A tier's ledger and its rows, each measured per member as the store holds them. */
interface LedgerAndRows {
  ledgerBytes(): Promise<Readonly<Record<string, number>>>;
  storedBytes(): Promise<Readonly<Record<string, number>>>;
}

/**
 * Assert that the stored rows are exactly the ledger's: each tracked member's rows measure what the
 * ledger records, and no row belongs to a member the ledger does not track. Read off the rows
 * themselves, because a read through the port starts from the ledger and cannot see a row left behind.
 *
 * @param subject - The store under test
 * @param after - What the case just did
 */
export async function assertRowsMatchLedger({ ledgerBytes, storedBytes }: LedgerAndRows, after: string): Promise<void> {
  deepStrictEqual(await storedBytes(), await ledgerBytes(), `the stored rows are not the ledger's after ${after}`);
}

/** The case both writer contracts run in which a member's new version leaves a table it filled empty. */
export const EMPTIED_CASE = {
  name: 'a replaced member keeps no row in a table its new version leaves empty',
  mutant: 'clear only the tables the write has rows for',
} as const;

/**
 * What {@link EMPTIED_CASE} claims: file a member, replace it, and find the second version whole and nothing else.
 *
 * @param subject - The store under test
 * @param versions - The member's rows, then those that replace them
 * @param write - Files one version, uncovered
 * @param held - The member's rows as the store answers them
 */
export async function assertEmptied<Rows extends object>(
  subject: LedgerAndRows,
  versions: readonly [first: Rows, emptied: Rows],
  write: (rows: Rows) => Promise<unknown>,
  held: () => Promise<object>,
): Promise<void> {
  const [first, emptied] = versions;
  await write(first);
  await write(emptied);
  deepStrictEqual(await held(), emptied, 'a replaced member kept rows its new version does not have');
  await assertRowsMatchLedger(subject, 'a replace that emptied tables');
}

/**
 * Three fixture values minted from three seeds, as a tuple the writer contracts destructure
 * without an `undefined` guard: mapping an array of seeds types each element as possibly absent.
 *
 * @param mint - Mints one value from its seed
 * @param seeds - The three seeds, in the order the values come back
 * @returns The minted values, in seed order
 */
export function mintThree<T>(mint: (seed: string) => T, seeds: readonly [string, string, string]): [T, T, T] {
  return [mint(seeds[0]), mint(seeds[1]), mint(seeds[2])];
}

/**
 * What {@link PRESENCE_CASE} starts from: two members filed in one write and one of them evicted, its rows gone with it.
 *
 * @param subject - The store under test
 * @param mint - Mints one member from its seed
 * @param write - Files both, uncovered, in one write
 * @returns The members: kept, evicted and never written
 */
export async function evictOneOfTwo<Evictable, Member extends Evictable>(
  subject: LedgerAndRows & { evict(member: Evictable): Promise<void> },
  mint: (seed: string) => Member,
  write: (kept: Member, evicted: Member) => Promise<unknown>,
): Promise<[kept: Member, evicted: Member, unwritten: Member]> {
  const members = mintThree(mint, ['present-kept', 'present-evicted', 'present-unwritten']);
  const [kept, evicted] = members;
  await write(kept, evicted);
  await subject.evict(evicted);
  await assertRowsMatchLedger(subject, 'an eviction beside a kept member');
  return members;
}

/** The seeds of the mixed-writes ledger case both writer contracts run. */
export const MIXED_SEEDS = ['mixed-a', 'mixed-b', 'mixed-c'] as const;

/** The presence case both writer contracts run, each on its own tier's ids. */
export const PRESENCE_CASE = {
  name: 'presence is read in the rows\' transaction, from the ledger and not from the rows',
  mutant: 'derive present from the returned rows',
} as const;
