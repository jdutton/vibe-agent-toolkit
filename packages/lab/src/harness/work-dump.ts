/**
 * Reading the work-counter dumps one repeat left behind.
 *
 * Each vat process — the `vat` wrapper and the CLI it runs — writes one dump at
 * exit when `VAT_WORK_COUNTERS` names a directory. A repeat's reading is the SUM
 * over every dump in its directory: the work is the command's, whichever
 * process did it. A repeat with no `cli` dump is refused, because the wrapper
 * alone does almost nothing and would read as a command that did no work.
 */

import { WORK_COUNTER_NAMES, WORK_COUNTER_ROLES, type WorkCounter, type WorkCounterRole } from '@vibe-agent-toolkit/utils';
import { WORK_COUNTERS_ENV } from '@vibe-agent-toolkit/utils/io';
import { z } from 'zod';

import { type DumpKind, type DumpsRefusal, readDumpFiles, refuseDumps } from './dumps.js';

/**
 * A counter name this build reads — derived from the utils tuple, never a
 * hand-kept copy. A dump from a newer vat carrying a counter this build does
 * not know is therefore refused; run the lab from the newer side.
 *
 * ⚠️ Not when a counter was removed or renamed: a removed counter makes the
 * older lab the reader of a mixed pair, and a renamed one leaves no lab build
 * that reads dumps from both sides.
 */
export const WorkCounterNameSchema = z.enum(WORK_COUNTER_NAMES);

/** One counter's count, summed across every process of the reported repeat. */
export interface WorkCounterReading {
  readonly name: WorkCounter;
  readonly count: number;
}

/** The role whose dump a repeat must hold. */
const CLI_ROLE: WorkCounterRole = 'cli';

/**
 * One intent list of one entry point: how many calls it counted, and the first
 * paths seen, never more than its count. How many are kept is the writer's cap.
 */
const IoIntentListSchema = z
  .object({
    count: z.number().int().nonnegative(),
    paths: z.array(z.string()),
  })
  .strict()
  .refine((list) => list.paths.length <= list.count, { message: 'an intent list holds more paths than its count' });

/**
 * The io module's intent record, keyed by entry point (a primitive's export
 * name, `outside.` prefixed for a purpose-taking call). Only entry points with a
 * nonzero list appear, so a run that met no unintended or mismatched I/O writes
 * `{}`. The reading ignores it: its counts are already the `io.place.unintended`
 * and `io.place.purposeMismatch` counters; the paths are for a person reading the file.
 */
const IoIntentSchema = z.record(
  z.string().min(1),
  z.object({ unintended: IoIntentListSchema, purposeMismatch: IoIntentListSchema }).strict(),
);

/**
 * One process's dump. Strict, with no version field: a dump from a newer vat
 * carrying a counter this build does not know is refused; one from an older vat
 * missing a counter parses, and the counter is absent from the reading.
 *
 * ⚠️ So a counter REMOVED from vat makes the older lab the reader: a newer lab
 * still reads the newer dump and refuses the older one's removed name. A counter
 * RENAMED leaves no reader for a dump pair from both sides of the rename: each
 * lab refuses the other side's name.
 */
export const WorkDumpSchema = z
  .object({
    pid: z.number().int().nonnegative(),
    role: z.enum(WORK_COUNTER_ROLES),
    counters: z.record(WorkCounterNameSchema, z.number().int().nonnegative()),
    // Absent from a build that predates phase attribution: such a dump is still read.
    phases: z.record(z.string(), z.record(WorkCounterNameSchema, z.number().int().nonnegative())).optional(),
    // Absent from a build that predates io counting: such a dump is still read (the lab compares across vat versions).
    ioIntent: IoIntentSchema.optional(),
  })
  .strict();

/** One process's dump, as this build reads it. */
export type WorkDump = z.infer<typeof WorkDumpSchema>;

/** How the shared reader names and refuses these dumps. */
const WORK_DUMP_KIND: DumpKind<WorkDump> = {
  noun: 'work-counter dump',
  producer: 'vat build (one whose work counters this lab reads)',
  schema: WorkDumpSchema,
  emptyDirectory: (directory) =>
    `no work-counter dumps in '${directory}'. Nothing wrote one, so there is no measurement — ` +
    `the usual cause is a vat build that predates work counters and ignores ${WORK_COUNTERS_ENV}. ` +
    'A build that has them always writes a dump, zeros included, so reporting zero work here would be a guess.',
};

/** One repeat's reading: every process's counts, summed. */
export interface MergedWorkDumps {
  /** How many dumps the repeat held. */
  readonly processes: number;
  /** Summed counts in the utils tuple order; a counter no dump carried is absent. */
  readonly counters: readonly WorkCounterReading[];
}

/** A repeat's reading, or why there is none. */
export type WorkDumpsRead = { readonly ok: true; readonly merged: MergedWorkDumps } | DumpsRefusal;

/**
 * Sum a repeat's dumps into one reading.
 *
 * @param dumps - Every dump the repeat's directory held
 * @returns The reading, or a refusal when no `cli` process wrote a dump
 */
export function mergeWorkDumps(dumps: readonly WorkDump[]): WorkDumpsRead {
  if (!dumps.some((dump) => dump.role === CLI_ROLE)) {
    return refuseDumps(
      `the repeat holds no '${CLI_ROLE}' dump (${String(dumps.length)} other) — the CLI, where the work ` +
        'happens, never wrote its counts, so summing the rest would report work that was not counted.',
    );
  }
  const totals = new Map<WorkCounter, number>();
  for (const dump of dumps) {
    for (const [name, count] of Object.entries(dump.counters) as [WorkCounter, number][]) {
      totals.set(name, (totals.get(name) ?? 0) + count);
    }
  }
  const counters = WORK_COUNTER_NAMES.flatMap((name): WorkCounterReading[] => {
    const count = totals.get(name);
    return count === undefined ? [] : [{ name, count }];
  });
  return { ok: true, merged: { processes: dumps.length, counters } };
}

/**
 * Read and sum one repeat's dumps.
 *
 * @param directory - The repeat's dump directory
 * @returns The reading, or the first refusal
 */
export async function readWorkDumps(directory: string): Promise<WorkDumpsRead> {
  const read = await readDumpFiles(directory, WORK_DUMP_KIND);
  return read.ok ? mergeWorkDumps(read.dumps) : read;
}

/**
 * One counter's count in a reading or a row.
 *
 * @param reading - Anything carrying counter readings
 * @param name - The counter
 * @returns Its count, or `undefined` when the measured vat did not emit it
 */
export function countOf(
  reading: { readonly counters: readonly WorkCounterReading[] },
  name: WorkCounter,
): number | undefined {
  return reading.counters.find((each) => each.name === name)?.count;
}

/**
 * Every counter whose count differs between two readings, or that only one of
 * them carries, in tuple order.
 *
 * @param left - One reading
 * @param right - The other
 * @returns The differing counters
 */
export function variedCounters(
  left: Pick<MergedWorkDumps, 'counters'>,
  right: Pick<MergedWorkDumps, 'counters'>,
): WorkCounter[] {
  return WORK_COUNTER_NAMES.filter((name) => countOf(left, name) !== countOf(right, name));
}
