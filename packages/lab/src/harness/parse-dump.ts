/**
 * What the parse-timing seam's dumps hold, for the two facets that read them:
 * `parse` merges them into one command's numbers, and `perf breakdown` sets them
 * beside the io times.
 *
 * The seam lives inside vat: when {@link PARSE_TIMING_DIR_ENV} names a
 * directory, every vat process that parses a document writes one JSON file there
 * at exit. The file plumbing — read every dump, refuse a malformed or
 * wrong-version one, refuse an empty directory rather than reporting zero —
 * belongs to `harness/dumps.ts` and is shared with the `io` facet. What is here
 * is the shape that is only true of parse timings.
 *
 * ## Why the env-var name and the dump shape are declared HERE
 *
 * Not imported from `@vibe-agent-toolkit/resources`, even though that package
 * writes the file. The whole point of the facet is A/B — and **an arm of an A/B
 * may be a vat build that has no seam at all**, which is exactly the state the
 * current baseline build is in. A lab that imported the contract from the
 * package under measurement could not be built against a version that predates
 * it, and the facet has to be able to point at either arm and refuse cleanly
 * rather than fail to compile. The `io` facet pins `VAT_LAB_IO_LOG` as a literal
 * on both sides for the same reason; `test/parse-dump.test.ts` pins this one.
 *
 * ## One group per parser kind, and why the totals are not rows
 *
 * vat parses more than one kind of document and the kinds share no passes, so
 * the dump groups them: each group carries its own documents, its own passes and
 * its own bracketing total. The total is a **field beside the rows, never a row
 * among them**, which is what makes a wrong remainder unconstructible — there is
 * no way to sum the rows in front of you and accidentally fold a bracket into
 * the sum, and the only total a group's rows can be measured against is its own.
 *
 * The kind NAMES and the pass names are deliberately not pinned by this reader.
 * A build that grows a third parser kind, or splits a pass, must not make every
 * dump unreadable; what is pinned is the structural property that each group
 * brackets itself, and the per-kind remainder keeps the arithmetic honest when
 * the shape moves.
 *
 * ## One dump per PROCESS, carrying every thread of it
 *
 * A dump is a process: its lifetime once, and a record per thread that
 * accumulated anything. A pooled run is one file holding a main thread and up to
 * eight parse workers; `processes: 1` is the expected reading for every command.
 * A report showing more than one process is measuring something the harness
 * normally skips — the shipped `vat` wrapper (`packages/cli/src/bin/vat.ts`)
 * spawns `bin.js`, and the harness drives `dist/bin.js` directly to avoid it.
 *
 * The split is what the two kinds of number require. `process.uptime()` and
 * `process.cpuUsage()` are the PROCESS's, so they are read once, by the thread
 * that writes the file, and summing them across threads would multiply one
 * lifetime by the pool's width. Everything a thread measured for itself — its
 * documents, its bytes, its pass calls and elapsed time, its cache outcomes — is
 * disjoint per thread and sums.
 *
 * ⚠️ That makes `elapsedMs` **time spent in that pass across the run** and
 * emphatically not wall time: eight workers running concurrently still add their
 * milliseconds, so a run that got FASTER by keeping more threads busy reports a
 * LARGER total. Read it as a share of its group's total, which is summed the
 * same way and therefore stays a valid denominator, and read
 * `MergedParseDumps.workerThreads` before quoting any of it.
 */

import { z } from 'zod';

import type { DumpKind } from './dumps.js';

/**
 * The variable that switches the seam on, and whose VALUE is the directory the
 * dumps are written to.
 *
 * A literal, deliberately not imported — see this module's header.
 */
export const PARSE_TIMING_DIR_ENV = 'VAT_PARSE_TIMING';

/**
 * What a kind's bracketing total is called.
 *
 * Self-describing rather than a bare `total`, so a row lifted out of its group
 * still says which bracket it is — and so no kind's total can be mistaken for
 * "the" total the way a single markdown-only `total` silently was.
 *
 * @param kind - The parser kind
 * @returns The name that kind's total must carry
 */
export function parseTotalName(kind: string): string {
  return `${kind}-total`;
}

/** One pass row as the seam wrote it. */
export interface ParseDumpPass {
  readonly pass: string;
  readonly calls: number;
  readonly elapsedMs: number;
}

/**
 * One process's wall and CPU time, as the seam read it at exit.
 *
 * Lifetime figures for the whole process, **not** for the parse. Their value is
 * the ratio: the passes are wall-timed (a per-pass CPU reading would be ~12,000
 * syscalls and would become the cost it measured), so a process whose CPU time
 * is far below its wall time was waiting, and every per-pass figure carries that
 * waiting inside it.
 */
export interface ParseDumpProcess {
  readonly wallMs: number;
  readonly cpuUserMs: number;
  readonly cpuSystemMs: number;
}

/** One parser kind's group within a dump. */
export interface ParseDumpKind {
  readonly kind: string;
  readonly documents: { readonly count: number; readonly bytes: number };
  /** The bracket around this kind's whole parse. Never one of `passes`. */
  readonly total: ParseDumpPass;
  readonly passes: readonly ParseDumpPass[];
}

/** What ONE thread of a process accumulated. */
export interface ParseThreadDump {
  /**
   * Which thread of the enclosing {@link ParseDump.pid} this is: `0` on the main
   * thread, a positive integer in a parse worker.
   *
   * It is not needed for the parser kinds — a thread's documents and passes are
   * its own and sum correctly however they are grouped — but it is load-bearing
   * for the tier rows, where the whole question is whether a cost landed on the
   * serial main thread or on a parallel worker.
   */
  readonly threadId: number;
  /** Parse-cache outcomes across every parser kind, on this thread. */
  readonly cache: { readonly hits: number; readonly misses: number };
  readonly kinds: readonly ParseDumpKind[];
  /**
   * Work the parse TIER did around the parses — cache reads and writes, boundary
   * crossings — never a parser pass and never inside a kind group.
   */
  readonly tier: readonly ParseDumpPass[];
  /**
   * The heap the pool's reused-thread checks settled to. Nonzero only on a main thread, which
   * records the checks every worker reports. See {@link ParseReuseHeapStats}. Absent from a build
   * that predates the check (0.2.0-rc.14 and earlier), whose dumps stay readable: read as `null`,
   * and the run's reused-thread heap is then not measured, never zero.
   */
  readonly reuseHeap: ParseReuseHeapStats | null;
  /**
   * What each job class's answers on this thread measured against the output caps. Absent from a
   * build that predates the output record, whose dumps stay readable: read as `null`, and the run's
   * output sizes are then not measured, never zero. See {@link ParseJobOutputStats}.
   */
  readonly outputs: readonly ParseJobOutputStats[] | null;
}

/**
 * One PROCESS's dump: its lifetime, and every thread of it.
 *
 * Thread structure is DATA here, never inferred from how many files landed on
 * disk. A count of files can only say how many writers there were; it cannot say
 * which of them was the parent, and it cannot stop a reader summing one
 * process's lifetime once per thread — an error whose magnitude is exactly the
 * pool's width and which reads as a performance regression that never happened.
 */
export interface ParseDump {
  readonly pid: number;
  readonly process: ParseDumpProcess;
  /**
   * Every thread of this process that accumulated anything, main thread first
   * and always present.
   *
   * A worker appears only if it answered the pool's shutdown request; one wedged
   * badly enough to be `terminate()`d is simply absent, which shows up as a
   * thread count below the pool's width.
   */
  readonly threads: readonly ParseThreadDump[];
}

/**
 * The used heap the parse pool's reused-thread checks settled to, each as its job started — after
 * the forced collection when one ran — in MiB: summed over every check, and the largest. Divide
 * the sum by the `reuse-check` tier row's calls for the mean; that row's calls over `reuse-retire`'s
 * are the retirement rate, and `reuse-collect`'s are the collections and their cost.
 */
export interface ParseReuseHeapStats {
  readonly settledMibTotal: number;
  readonly settledMibMax: number;
}

/** The jobs one output cap refused, and the largest value any of them was found at. */
export interface ParseOutputRefusalStats {
  /** The cap's name — `outputRows`, `outputBytes`, `outputDepth`. Never pinned by this build. */
  readonly limit: string;
  readonly jobs: number;
  /** The largest value a refusal named against the cap; 0 with no refusal. */
  readonly foundMax: number;
}

/**
 * What one job class's answers measured against vat's output caps: the largest rows, bytes and
 * depth any single ADMITTED answer measured, counted as the caps count them, and the jobs each cap
 * refused, with the largest value found. A maximum over every thread and process, never a sum: the
 * headroom rule that derives `outputRows` and `outputBytes` (`docs/architecture/fact-extractors-limits.md`)
 * reads the largest one job produced.
 */
export interface ParseJobOutputStats {
  /** The seam's job class — `markdown`, `html`, `data`, `harness`. Never pinned by this build. */
  readonly job: string;
  /** Jobs the output caps admitted, summed over every thread. */
  readonly admitted: number;
  readonly rowsMax: number;
  readonly bytesMax: number;
  readonly depthMax: number;
  readonly refused: readonly ParseOutputRefusalStats[];
}

/** Runtime schema for {@link ParseReuseHeapStats}, shared with the dump reader. */
export const parseReuseHeapSchema = z
  .object({ settledMibTotal: z.number().nonnegative(), settledMibMax: z.number().nonnegative() })
  .strict();

/** Runtime schema for {@link ParseJobOutputStats}, shared with the dump reader. */
export const parseJobOutputSchema = z
  .object({
    job: z.string().min(1),
    admitted: z.number().int().nonnegative(),
    rowsMax: z.number().int().nonnegative(),
    bytesMax: z.number().int().nonnegative(),
    depthMax: z.number().int().nonnegative(),
    refused: z.array(
      z
        .object({ limit: z.string().min(1), jobs: z.number().int().nonnegative(), foundMax: z.number().nonnegative() })
        .strict(),
    ),
  })
  .strict();

/** The schema fields describing one pass, shared with the dump reader. */
export const parsePassShape = {
  pass: z.string().min(1),
  calls: z.number().int().nonnegative(),
  // No `.int()`, no precision bound: the seam emits raw `performance.now()`
  // deltas, and a schema that rounded or rejected them would break the very
  // bracketing invariant `unattributedMs` is computed from.
  elapsedMs: z.number().nonnegative(),
} as const;

/** What a dump with no parser kinds at all is rejected with. */
const NO_KINDS_MESSAGE =
  'a dump must carry at least one parser kind, each bracketing itself — without a group there ' +
  'is no denominator for a share and no way to tell attributed time from time nothing ' +
  'accounted for';

/** What a group whose total does not name its own kind is rejected with. */
const MISLABELLED_TOTAL_MESSAGE =
  "each kind's total must be named '<kind>-total' — a bracket that does not say which parse it " +
  'brackets is one a reader can charge the wrong rows against';

/** What a dump naming one pass twice within a group is rejected with. */
const DUPLICATE_PASS_MESSAGE =
  'a dump must name each pass once within its kind; two rows for one pass would be summed into ' +
  'a number whose meaning depends on which row the seam wrote first';

/** What a dump naming one parser kind twice is rejected with. */
const DUPLICATE_KIND_MESSAGE =
  'a dump must name each parser kind once; two groups for one kind would each look like the ' +
  'whole of that kind';

/**
 * Does every group carry exactly one row per pass, and a total that is not one
 * of them?
 *
 * @param dump - The dump being validated
 * @returns True when every group's pass names are distinct from each other and
 *   from its total
 */
function passNamesAreUnique(dump: { readonly kinds: readonly ParseDumpKind[] }): boolean {
  return dump.kinds.every((group) => {
    const names = new Set(group.passes.map((pass) => pass.pass));
    return names.size === group.passes.length && !names.has(group.total.pass);
  });
}

/**
 * Does each group's total name its own kind?
 *
 * @param dump - The dump being validated
 * @returns True when every total is `<kind>-total`
 */
function totalsNameTheirKind(dump: { readonly kinds: readonly ParseDumpKind[] }): boolean {
  return dump.kinds.every((group) => group.total.pass === parseTotalName(group.kind));
}

/**
 * Is each parser kind named once?
 *
 * @param dump - The dump being validated
 * @returns True when every group's kind is distinct
 */
function kindNamesAreUnique(dump: { readonly kinds: readonly ParseDumpKind[] }): boolean {
  return new Set(dump.kinds.map((group) => group.kind)).size === dump.kinds.length;
}

/** A non-negative whole number, as every count in a dump must be. */
const wholeCount = z.number().int().nonnegative();

/** A duration in milliseconds. Unrounded and unbounded, exactly as the seam wrote it. */
const durationMs = z.number().nonnegative();

/** One pass row, shared by a group's `passes` and its `total`. */
const passRowSchema = z.object(parsePassShape).strict();

/** What a dump naming one tier pass twice is rejected with. */
const DUPLICATE_TIER_MESSAGE =
  'a dump must name each tier pass once; two rows for one pass would be summed into a number ' +
  'whose meaning depends on which row the seam wrote first';

/**
 * Is each tier pass named once?
 *
 * @param dump - The dump being validated
 * @returns True when every tier row's name is distinct
 */
function tierNamesAreUnique(dump: { readonly tier: readonly ParseDumpPass[] }): boolean {
  return new Set(dump.tier.map((row) => row.pass)).size === dump.tier.length;
}

/** What a dump carrying no thread at all is rejected with. */
const NO_THREADS_MESSAGE =
  'a dump must carry at least the thread that wrote it — a process that reports a lifetime and ' +
  'no threads has published a denominator with nothing to divide into it';

/** Runtime schema for {@link ParseThreadDump}. */
const threadDumpSchema = z
  .object({
    threadId: wholeCount,
    cache: z.object({ hits: wholeCount, misses: wholeCount }).strict(),
    kinds: z
      .array(
        z
          .object({
            kind: z.string().min(1),
            documents: z.object({ count: wholeCount, bytes: wholeCount }).strict(),
            total: passRowSchema,
            passes: z.array(passRowSchema),
          })
          .strict(),
      )
      .min(1, { message: NO_KINDS_MESSAGE }),
    // No `.min(1)`, unlike `kinds`. A kind group is the denominator for a share,
    // so a dump with none of them can state no share at all; a tier row is an
    // absolute cost that stands alone, and a build whose tier does nothing has
    // nothing to say rather than something to hide.
    tier: z.array(passRowSchema),
    reuseHeap: parseReuseHeapSchema.nullable().default(null),
    outputs: z.array(parseJobOutputSchema).nullable().default(null),
  })
  .strict()
  .refine(totalsNameTheirKind, { message: MISLABELLED_TOTAL_MESSAGE })
  .refine(passNamesAreUnique, { message: DUPLICATE_PASS_MESSAGE })
  .refine(kindNamesAreUnique, { message: DUPLICATE_KIND_MESSAGE })
  .refine(tierNamesAreUnique, { message: DUPLICATE_TIER_MESSAGE });

/** Runtime schema for {@link ParseDump}. Strict: the seam is ours, so an unknown field is a bug. */
export const ParseDumpSchema = z
  .object({
    pid: z.number().int().nonnegative(),
    process: z
      .object({ wallMs: durationMs, cpuUserMs: durationMs, cpuSystemMs: durationMs })
      .strict(),
    threads: z.array(threadDumpSchema).min(1, { message: NO_THREADS_MESSAGE }),
  })
  .strict();

/**
 * What the shared dump reader needs to know about a parse-timing dump.
 *
 * The empty-directory sentence is this facet's own because the *lie* it prevents
 * is: for `io` a missing dump would read as "vat touched nothing", here it would
 * read as "parsing was free" — and, far more likely, it means the vat build
 * being measured has no seam in it at all.
 */
export const PARSE_DUMP_KIND: DumpKind<ParseDump> = {
  noun: 'parse-timing dump',
  producer: 'timing seam',
  schema: ParseDumpSchema,
  emptyDirectory: (directory) =>
    `no parse-timing dumps in '${directory}'. Nothing wrote one, so there is no measurement — ` +
    `the usual cause is a vat build with no timing seam in it (it is switched on by ` +
    `${PARSE_TIMING_DIR_ENV}, and a build that predates the seam ignores it). Reporting zero ` +
    'milliseconds here would say parsing was free.',
};
