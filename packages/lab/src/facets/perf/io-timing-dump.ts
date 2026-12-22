/**
 * Reading the io timing dumps vat writes when `VAT_IO_TIMING` names a directory: one per vat process.
 *
 * The shape is declared here, not imported, for the reason `harness/parse-dump.ts` states: the measured vat may be
 * another build. The schema is strict and is the whole of the version check.
 */

import { WORK_COUNTER_ROLES } from '@vibe-agent-toolkit/utils';
import { IO_TIMING_ENV } from '@vibe-agent-toolkit/utils/io';
import { z } from 'zod';

import type { DumpKind } from '../../harness/dumps.js';

const milliseconds = z.number().nonnegative();
const wholeCount = z.number().int().nonnegative();

const IoTimeRowSchema = z
  .object({
    op: z.string().min(1),
    place: z.string().min(1),
    mode: z.enum(['sync', 'async']),
    calls: wholeCount,
    ms: milliseconds,
    longestMs: milliseconds,
  })
  .strict();

/** One process's dump. */
export const IoTimingDumpSchema = z
  .object({
    pid: wholeCount,
    role: z.enum(WORK_COUNTER_ROLES),
    process: z.object({ wallMs: milliseconds, cpuUserMs: milliseconds, cpuSystemMs: milliseconds }).strict(),
    startupMs: milliseconds,
    idleMs: milliseconds,
    clock: z.object({ pairs: wholeCount, pairMs: milliseconds }).strict(),
    own: z
      .object({
        rows: z.array(IoTimeRowSchema),
        inFlight: z.array(z.object({ op: z.string().min(1), ms: milliseconds, open: wholeCount }).strict()),
      })
      .strict(),
    workers: z.array(IoTimeRowSchema),
  })
  .strict();

/** One process's dump, as this lab reads it. */
export type IoTimingDump = z.infer<typeof IoTimingDumpSchema>;

/** One (operation, place, mode) row of it. */
export type IoTimeRow = z.infer<typeof IoTimeRowSchema>;

/** How the shared reader names and refuses these dumps. */
export const IO_TIMING_DUMP_KIND: DumpKind<IoTimingDump> = {
  noun: 'io timing dump',
  producer: 'vat build (one whose io timing this lab reads)',
  schema: IoTimingDumpSchema,
  emptyDirectory: (directory) =>
    `no io timing dumps in '${directory}'. The usual cause is a vat build that predates io timing and ignores ${IO_TIMING_ENV}.`,
};
