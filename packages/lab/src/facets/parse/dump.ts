/**
 * Merging one repeat's parse-timing dumps into one command's numbers. What a dump
 * holds, and how to read a time summed across threads, is `harness/parse-dump.ts`.
 *
 * ## What is NOT an invariant
 *
 * The document counts and `cacheMisses` are **not** two names for one number and
 * nothing here derives either from the other. Every parser kind is now counted,
 * so the two populations are finally comparable — but several call sites reach a
 * parser without consulting the cache at all, so the parse counts can exceed the
 * misses. That difference is published as {@link MergedParseDumps.uncachedParses}
 * and labelled as the *remainder* it is, under the same discipline
 * `unattributedMs` is: derive it here, never let the seam pretend it measured it,
 * and never clamp it.
 */

import { type DumpsRefusal, readDumpFiles } from '../../harness/dumps.js';
import { PARSE_DUMP_KIND, type ParseDump, type ParseDumpKind, type ParseDumpPass, type ParseJobOutputStats, type ParseReuseHeapStats, type ParseThreadDump } from '../../harness/parse-dump.js';

import { jobClassRan, type ParseAttribution, type ParsePassStats } from './types.js';

/** One parser kind's merged numbers. */
export interface MergedParseKind {
  readonly kind: string;
  /** Documents this parser ran over. */
  readonly documents: number;
  readonly bytes: number;
  /** The attributed passes, in the order the seam first emitted them. */
  readonly passes: readonly ParsePassStats[];
  /** The bracketing row, kept apart so no sum over `passes` double-counts it. */
  readonly total: ParsePassStats;
  /** This kind's `total.elapsedMs` minus its own attributed passes. */
  readonly unattributedMs: number;
}

/**
 * One tier pass, merged, split by which side of the boundary paid for it.
 *
 * ## Why a main-thread share and not just a total
 *
 * Every tier row is a cost, and the only question the parse tier's design turns
 * on is WHERE a cost lands. The wire transport and the cache transport move the
 * same three operations — serialize the facts, write the entry, read it back —
 * between the parent and its workers in opposite directions, so the two arms can
 * report near-identical totals while being completely different runs: one has
 * the parent doing it all serially, the other has eight threads doing most of it
 * at once. A merge that published only `elapsedMs` would show that as no change
 * at all.
 *
 * `mainElapsedMs` is therefore the number to read first. It is the part charged
 * to the one thread Amdahl's law is about.
 */
export interface TierPassStats {
  /** The seam's own name — `cache-read-io`, `wire-dispatch`. Never pinned by this build. */
  readonly pass: string;
  /** How many times the bracket ran, across every thread. */
  readonly calls: number;
  /** Time inside the bracket, summed across every thread. Not wall time. */
  readonly elapsedMs: number;
  /** Of {@link TierPassStats.calls}, those charged on a MAIN thread (`threadId` 0). */
  readonly mainCalls: number;
  /**
   * Of {@link TierPassStats.elapsedMs}, the share charged on a MAIN thread.
   *
   * Read this before the total. See the interface docstring.
   */
  readonly mainElapsedMs: number;
}

/** Every dump from one command run, merged. */
export interface MergedParseDumps {
  /**
   * Processes that wrote a dump, counted as FILES rather than as distinct pids.
   *
   * Pids are reused, so a pid set would fold two sequential processes into one —
   * an undercount nothing downstream could detect. One file is one process by
   * construction, so counting files is exact.
   */
  readonly processes: number;
  /**
   * Main threads that reported — one per process, and the denominator for every
   * `mainElapsedMs`.
   */
  readonly mainThreads: number;
  /**
   * Parse worker threads that reported.
   *
   * The denominator for worker utilization (`worker-job` elapsed ÷ wall ÷ this),
   * and the number to read before quoting any `elapsedMs` on this row, all of
   * which are summed across these threads.
   *
   * ⚠️ Threads that REPORTED, not threads that ran: a worker only hands its
   * counters over when the pool asks it to shut down, so one wedged past
   * `GRACEFUL_EXIT_TIMEOUT_MS` is absent. A count below the pool's width is the
   * tell, and it matters because this is a denominator.
   */
  readonly workerThreads: number;
  /** One entry per parser kind the dumps carried, in first-appearance order. */
  readonly kinds: readonly MergedParseKind[];
  /**
   * One entry per tier pass, in first-appearance order.
   *
   * Beside `kinds` and never folded into it: these are not parser passes, and a
   * reader summing them into a kind's total would be computing a share of a
   * denominator they do not belong to. See {@link TierPassStats}.
   */
  readonly tier: readonly TierPassStats[];
  /**
   * Every thread's {@link ParseThreadDump.reuseHeap}: totals summed, the max the largest; `null`
   * when no thread reported one, as no build before the check does.
   */
  readonly reuseHeap: ParseReuseHeapStats | null;
  /**
   * Every thread's {@link ParseThreadDump.outputs}, per job class in first-appearance order:
   * admitted and refused jobs summed, every maximum the largest. `null` when no thread reported one,
   * as no build before the output record does.
   */
  readonly outputs: readonly ParseJobOutputStats[] | null;
  /** Documents parsed across every kind. */
  readonly documents: number;
  readonly bytes: number;
  /** Cache hits across every parser kind — see this module's header. */
  readonly cacheHits: number;
  readonly cacheMisses: number;
  /**
   * Parses that never consulted the cache: total documents minus cache misses.
   *
   * **A remainder of independently measured counters, not a counter.** Every
   * parse increments exactly one kind's document count, and every parse routed
   * through the cache increments `cacheMisses` first, so what is left over is
   * the parses that reached a parser by another route. Every parse now goes
   * through the dispatcher, so a nonzero remainder is a route that bypassed it.
   *
   * Signed and never clamped, for the same reason `unattributedMs` is: negative
   * means more misses were counted than parses completed, which is a parse that
   * threw, and a reader has to see that rather than have it tidied into a
   * reassuring `0`.
   */
  readonly uncachedParses: number;
  /** Calls to a parser, across every kind. */
  readonly totalCalls: number;
  /** Time inside a parser, across every kind — the whole parse budget. */
  readonly totalMs: number;
  /** Every kind's unattributed remainder, summed. */
  readonly unattributedMs: number;
  /**
   * Process lifetime wall clock: ONE reading per pid, summed across pids.
   *
   * Not a parse duration, and not a sum over dump files — see this module's
   * header and {@link addLifetime}.
   */
  readonly wallMs: number;
  /** User CPU, one reading per pid, summed across pids. See {@link MergedParseDumps.wallMs}. */
  readonly cpuUserMs: number;
  /** System CPU, one reading per pid, summed across pids. See {@link MergedParseDumps.wallMs}. */
  readonly cpuSystemMs: number;
}

/** A merge that succeeded. */
export interface ParseDumpsAccepted {
  readonly ok: true;
  readonly merged: MergedParseDumps;
}

/** The outcome of reading a directory of parse-timing dumps. */
export type MergedParseDumpsResult = ParseDumpsAccepted | DumpsRefusal;

/** Mutable accumulator behind one merged pass. */
interface PassBucket {
  readonly pass: string;
  calls: number;
  elapsedMs: number;
}

/** Mutable accumulator behind one merged tier pass. */
interface TierBucket {
  readonly pass: string;
  calls: number;
  elapsedMs: number;
  mainCalls: number;
  mainElapsedMs: number;
}

/** Mutable accumulator behind one merged parser kind. */
interface KindBucket {
  readonly kind: string;
  documents: number;
  bytes: number;
  readonly total: PassBucket;
  readonly passes: Map<string, PassBucket>;
}

/**
 * The process-level scalars a merge SUMS over every dump file, in one bag.
 *
 * The per-kind numbers are not here — they belong to their group. Neither are
 * the lifetimes: those are the one thing on a dump that describes the process
 * rather than the work, so N dumps from one pid repeat them instead of
 * partitioning them. See {@link addLifetime}.
 *
 * The cache split stays here and stays summed. Each thread consults its own
 * parse cache and counts its own outcomes, so those really are disjoint — in
 * the run that exposed the lifetime defect the parent counted 1,805 misses and
 * the eight workers counted none, and dropping any dump's contribution would
 * have deleted most of the parses the facet exists to attribute.
 */
interface DumpTotals {
  cacheHits: number;
  cacheMisses: number;
  /** `null` until a thread reports a reused-thread heap: see {@link ParseThreadDump.reuseHeap}. */
  reuseHeap: { settledMibTotal: number; settledMibMax: number } | null;
}

/** One process's lifetime, as the dumps that share its pid report it. */
interface LifetimeBucket {
  wallMs: number;
  cpuUserMs: number;
  cpuSystemMs: number;
}

/**
 * Add one pass row into a group's buckets.
 *
 * @param into - The group's pass buckets, mutated in place
 * @param row - The row to fold in
 */
function addPassRow(into: Map<string, PassBucket>, row: ParseDumpPass): void {
  const bucket = into.get(row.pass);
  if (bucket === undefined) {
    into.set(row.pass, { pass: row.pass, calls: row.calls, elapsedMs: row.elapsedMs });
    return;
  }
  bucket.calls += row.calls;
  bucket.elapsedMs += row.elapsedMs;
}

/**
 * Add one process's group for a kind into the running buckets.
 *
 * @param byKind - Every kind's bucket, mutated in place
 * @param group - One process's group for one kind
 */
function addKindGroup(byKind: Map<string, KindBucket>, group: ParseDumpKind): void {
  let bucket = byKind.get(group.kind);
  if (bucket === undefined) {
    bucket = {
      kind: group.kind,
      documents: 0,
      bytes: 0,
      total: { pass: group.total.pass, calls: 0, elapsedMs: 0 },
      passes: new Map<string, PassBucket>(),
    };
    byKind.set(group.kind, bucket);
  }
  bucket.documents += group.documents.count;
  bucket.bytes += group.documents.bytes;
  bucket.total.calls += group.total.calls;
  bucket.total.elapsedMs += group.total.elapsedMs;
  for (const row of group.passes) addPassRow(bucket.passes, row);
}

/**
 * Add one dump's tier rows into the running buckets.
 *
 * Charges the main-thread share from the thread's OWN `threadId` rather than
 * from anything derived: a worker and its parent share a pid, so there is no
 * other signal here that could tell them apart, and inferring one (say, "the
 * record with the longest lifetime is the parent") would be a guess dressed as a
 * measurement.
 *
 * @param into - Every tier pass's bucket, mutated in place
 * @param thread - One thread's counters
 */
function addTierRows(into: Map<string, TierBucket>, thread: ParseThreadDump): void {
  const onMainThread = thread.threadId === 0;
  for (const row of thread.tier) {
    let bucket = into.get(row.pass);
    if (bucket === undefined) {
      bucket = { pass: row.pass, calls: 0, elapsedMs: 0, mainCalls: 0, mainElapsedMs: 0 };
      into.set(row.pass, bucket);
    }
    bucket.calls += row.calls;
    bucket.elapsedMs += row.elapsedMs;
    if (onMainThread) {
      bucket.mainCalls += row.calls;
      bucket.mainElapsedMs += row.elapsedMs;
    }
  }
}

/**
 * Add one thread's non-parser counts to the running totals.
 *
 * Counts only, and every one of them is a thread's own, so they sum. The process
 * LIFETIMES are deliberately not here: they are read once per process by the
 * thread that writes the dump, and summing them over threads would multiply one
 * lifetime by the pool's width.
 *
 * @param totals - The bag being accumulated into, mutated in place
 * @param thread - One thread's counters
 */
function addThreadTotals(totals: DumpTotals, thread: ParseThreadDump): void {
  totals.cacheHits += thread.cache.hits;
  totals.cacheMisses += thread.cache.misses;
  if (thread.reuseHeap === null) return;
  totals.reuseHeap ??= { settledMibTotal: 0, settledMibMax: 0 };
  totals.reuseHeap.settledMibTotal += thread.reuseHeap.settledMibTotal;
  totals.reuseHeap.settledMibMax = Math.max(totals.reuseHeap.settledMibMax, thread.reuseHeap.settledMibMax);
}

/** Mutable accumulator behind one job class's merged output record. */
interface OutputBucket {
  readonly job: string;
  admitted: number;
  rowsMax: number;
  bytesMax: number;
  depthMax: number;
  readonly refused: Map<string, { readonly limit: string; jobs: number; foundMax: number }>;
}

/**
 * Add one thread's output records into the running buckets: counts sum, maxima take the largest.
 *
 * @param into - Every job class's bucket, mutated in place
 * @param outputs - One thread's records
 */
function addOutputs(into: Map<string, OutputBucket>, outputs: readonly ParseJobOutputStats[]): void {
  for (const record of outputs) {
    let bucket = into.get(record.job);
    if (bucket === undefined) {
      bucket = { job: record.job, admitted: 0, rowsMax: 0, bytesMax: 0, depthMax: 0, refused: new Map() };
      into.set(record.job, bucket);
    }
    bucket.admitted += record.admitted;
    bucket.rowsMax = Math.max(bucket.rowsMax, record.rowsMax);
    bucket.bytesMax = Math.max(bucket.bytesMax, record.bytesMax);
    bucket.depthMax = Math.max(bucket.depthMax, record.depthMax);
    for (const cap of record.refused) {
      const held = bucket.refused.get(cap.limit);
      if (held === undefined) {
        bucket.refused.set(cap.limit, { ...cap });
      } else {
        held.jobs += cap.jobs;
        held.foundMax = Math.max(held.foundMax, cap.foundMax);
      }
    }
  }
}

/**
 * @param byJob - Every job class's bucket, or `null` when no thread reported a record
 * @returns The merged records, or `null`
 */
function closeOutputs(byJob: ReadonlyMap<string, OutputBucket> | null): ParseJobOutputStats[] | null {
  if (byJob === null) return null;
  return [...byJob.values()].map((bucket) => ({ ...bucket, refused: [...bucket.refused.values()].map((cap) => ({ ...cap })) }));
}

/**
 * Add one PROCESS's lifetime to the running total.
 *
 * A plain sum, and it is safe to be one because a process reports its lifetime
 * exactly once: `parse-timing.ts` reads `uptime()`/`cpuUsage()` on the single
 * thread that writes the file, so no arrangement of threads can present one
 * lifetime twice. That mattered — `render.ts` divides `cpu / wallMs` against
 * {@link CPU_BOUND_FLOOR}, so an inflated denominator deflates the trust signal
 * a reader uses to decide whether to believe the wall figures at all.
 *
 * ⛔ **What summing does NOT handle is several PROCESSES.** An orchestrator
 * alive for the whole run CONTAINS its children's lifetimes, so a sum
 * double-counts real time. Every vat command reports `processes: 1`, so the case
 * is vacant rather than solved, and it is left that way deliberately: `max` is
 * right only for a strictly-nested tree, parent-only needs a parent pid no dump
 * carries, and per-process ratios trade one number for N.
 *
 * @param into - The running lifetime, mutated in place
 * @param dump - One process's dump
 */
function addLifetime(into: LifetimeBucket, dump: ParseDump): void {
  into.wallMs += dump.process.wallMs;
  into.cpuUserMs += dump.process.cpuUserMs;
  into.cpuSystemMs += dump.process.cpuSystemMs;
}

/**
 * Close one kind's buckets into its published numbers.
 *
 * Pass order follows first appearance rather than cost, so the report reads in
 * pipeline order and two reports of the same run list their rows identically. A
 * sort by elapsed time would reorder the report every time the numbers moved,
 * which makes two reports impossible to read side by side.
 *
 * @param bucket - One kind's accumulator
 * @returns That kind's merged numbers
 */
function closeKind(bucket: KindBucket): MergedParseKind {
  const passes = [...bucket.passes.values()].map((pass) => ({ ...pass }));
  const attributedMs = passes.reduce((sum, pass) => sum + pass.elapsedMs, 0);
  return {
    kind: bucket.kind,
    documents: bucket.documents,
    bytes: bucket.bytes,
    passes,
    total: { ...bucket.total },
    // Never clamped at zero. The seam emits unrounded values precisely so this
    // stays computable, and a remainder that comes out negative is either float
    // noise (a few thousandths) or a broken bracketing — both of which a reader
    // needs to see rather than have tidied away into a reassuring `0`.
    unattributedMs: bucket.total.elapsedMs - attributedMs,
  };
}

/**
 * Sum one field across every kind.
 *
 * @param kinds - The merged kinds
 * @param pick - Which field to sum
 * @returns The sum, or `0` when there are no kinds
 */
function acrossKinds(
  kinds: readonly MergedParseKind[],
  pick: (kind: MergedParseKind) => number,
): number {
  return kinds.reduce((sum, kind) => sum + pick(kind), 0);
}

/**
 * Merge every process's dump from one command run.
 *
 * @param dumps - Every dump the run produced
 * @returns The merged numbers
 */
export function mergeParseDumps(dumps: readonly ParseDump[]): MergedParseDumps {
  const lifetime: LifetimeBucket = { wallMs: 0, cpuUserMs: 0, cpuSystemMs: 0 };
  const byKind = new Map<string, KindBucket>();
  const byTierPass = new Map<string, TierBucket>();
  const totals: DumpTotals = { cacheHits: 0, cacheMisses: 0, reuseHeap: null };
  let byJob: Map<string, OutputBucket> | null = null;
  let mainThreads = 0;
  let workerThreads = 0;

  for (const dump of dumps) {
    addLifetime(lifetime, dump);
    for (const thread of dump.threads) {
      if (thread.threadId === 0) mainThreads += 1;
      else workerThreads += 1;
      addThreadTotals(totals, thread);
      if (thread.outputs !== null) {
        byJob ??= new Map();
        addOutputs(byJob, thread.outputs);
      }
      addTierRows(byTierPass, thread);
      for (const group of thread.kinds) addKindGroup(byKind, group);
    }
  }

  const kinds = [...byKind.values()].map((bucket) => closeKind(bucket));
  const documents = acrossKinds(kinds, (kind) => kind.documents);

  return {
    processes: dumps.length,
    mainThreads,
    workerThreads,
    kinds,
    tier: [...byTierPass.values()].map((bucket) => ({ ...bucket })),
    reuseHeap: totals.reuseHeap === null ? null : { ...totals.reuseHeap },
    outputs: closeOutputs(byJob),
    documents,
    bytes: acrossKinds(kinds, (kind) => kind.bytes),
    cacheHits: totals.cacheHits,
    cacheMisses: totals.cacheMisses,
    // A remainder, not a counter, and signed for the same reason
    // `unattributedMs` is — see the field's own doc.
    uncachedParses: documents - totals.cacheMisses,
    totalCalls: acrossKinds(kinds, (kind) => kind.total.calls),
    totalMs: acrossKinds(kinds, (kind) => kind.total.elapsedMs),
    unattributedMs: acrossKinds(kinds, (kind) => kind.unattributedMs),
    ...lifetime,
  };
}

/**
 * Which of the zero-states — or a real measurement — these numbers are.
 *
 * The order of the tests is the content. Documents first, because any document
 * that reached a parser makes the passes meaningful whatever the cache did. Then
 * the warm case, then the case where the misses went somewhere no instrumented
 * parser reported. Then a run whose only work was jobs no parser kind counts:
 * data-extractor jobs reach the pool without a cache look or a document count,
 * so a data-only subject reads zero in every field above, and its output record
 * — a job of any class admitted or refused — is the measurement. It sits after
 * the cache states so a warm run that also ran data jobs still says it was warm.
 * Only then "nothing happened at all" — which is the suspicious one and must not
 * absorb the others.
 *
 * @param merged - One repeat's merged numbers
 * @returns What the row's figures actually describe
 */
export function attributionOf(merged: MergedParseDumps): ParseAttribution {
  if (merged.documents > 0) return 'measured';
  if (merged.cacheHits > 0) return 'all-cache-hits';
  if (merged.cacheMisses > 0) return 'uninstrumented-only';
  if (merged.outputs?.some((record) => jobClassRan(record)) === true) return 'measured';
  return 'nothing-parsed';
}

/**
 * Did two repeats do the same work for one parser kind?
 *
 * @param a - One repeat's group
 * @param b - The other repeat's group for the same kind, or `undefined`
 * @returns True when the two describe the same parse work
 */
function sameKindWork(a: MergedParseKind, b: MergedParseKind | undefined): boolean {
  if (b === undefined) return false;
  if (
    a.documents !== b.documents ||
    a.bytes !== b.bytes ||
    a.total.calls !== b.total.calls ||
    a.passes.length !== b.passes.length
  ) {
    return false;
  }
  const callsByPass = new Map(b.passes.map((pass) => [pass.pass, pass.calls] as const));
  return a.passes.every((pass) => callsByPass.get(pass.pass) === pass.calls);
}

/**
 * One job class's deterministic job counts: admitted, and refused per cap. The maxima are left out
 * because they are sizes of what the jobs produced, measurements of the work rather than the work.
 *
 * @param record - One job class's output record
 * @returns A key two repeats that ran the same jobs share
 */
function jobCountsKey(record: ParseJobOutputStats): string {
  const refused = record.refused.map((cap) => `${cap.limit}=${String(cap.jobs)}`).join(',');
  return `${record.job}:${String(record.admitted)}[${refused}]`;
}

/**
 * Did two repeats run the same output jobs? Data-extractor jobs touch neither the cache split nor
 * any parser kind, so without this a data-only subject reads as identical work whatever it did.
 *
 * @param a - One repeat's output records, or `null` when its build reports none
 * @param b - The other repeat's
 * @returns True when both ran the same jobs per class, or neither reports a record
 */
function sameOutputJobs(a: MergedParseDumps['outputs'], b: MergedParseDumps['outputs']): boolean {
  if (a === null || b === null) return a === b;
  return a.map((record) => jobCountsKey(record)).join(';') === b.map((record) => jobCountsKey(record)).join(';');
}

/**
 * Did two repeats do the same parse work?
 *
 * Compares only what is deterministic: each kind's documents, bytes and pass
 * call counts, the cache split, and each output job class's admitted and refused
 * job counts. `elapsedMs` is excluded because it always
 * varies — a stability flag that included it would be permanently `false` and
 * would say nothing about whether the two runs parsed the same corpus. The
 * process wall and CPU readings are excluded for the same reason, and they are
 * not parse work in any case.
 *
 * Pure, so a capture can call it per repeat without touching the disk again.
 *
 * @param a - One repeat's merge
 * @param b - Another repeat's merge
 * @returns True when the two parsed the same work
 */
export function sameParseWork(a: MergedParseDumps, b: MergedParseDumps): boolean {
  if (
    a.cacheHits !== b.cacheHits ||
    a.cacheMisses !== b.cacheMisses ||
    a.kinds.length !== b.kinds.length ||
    a.tier.length !== b.tier.length ||
    !sameOutputJobs(a.outputs, b.outputs)
  ) {
    return false;
  }
  // Tier CALL counts are as deterministic as a pass's — the same corpus reads
  // the same entries and crosses the boundary the same number of times — so a
  // repeat that dispatched a different number of documents is a repeat that did
  // different work, even when every parser kind matches. `elapsedMs` is excluded
  // here for the same reason it is above.
  const tierCalls = new Map(b.tier.map((row) => [row.pass, row.calls] as const));
  if (!a.tier.every((row) => tierCalls.get(row.pass) === row.calls)) return false;

  const byKind = new Map(b.kinds.map((kind) => [kind.kind, kind] as const));
  return a.kinds.every((kind) => sameKindWork(kind, byKind.get(kind.kind)));
}

/**
 * Read every parse-timing dump in a directory and merge them.
 *
 * **The directory must hold exactly one command run's dumps** — a reused
 * directory cannot be told from a run that spawned more children, and would
 * inflate every duration. `withDumpDirs` is how a capture keeps that true.
 *
 * An empty directory is a refusal rather than a zero: no dump means either the
 * seam was never switched on or this vat build has none, and "parsing took no
 * time" is a plausible-looking lie a reader has no way to catch.
 *
 * @param directory - Where the seam wrote its dumps
 * @returns The merged numbers, or a refusal
 */
export async function readParseDumps(directory: string): Promise<MergedParseDumpsResult> {
  const read = await readDumpFiles(directory, PARSE_DUMP_KIND);
  if (!read.ok) return read;
  return { ok: true, merged: mergeParseDumps(read.dumps) };
}
