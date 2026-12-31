/**
 * The worker-thread half of {@link file://./parse-pool.ts}.
 *
 * This module is an ENTRY POINT, not a library: it runs its work in a top-level
 * message listener and has no exports. `parse-pool.ts` starts it by path and
 * never imports it, so nothing here is reachable from the main thread's module
 * graph — which is exactly what makes the pool's laziness real. See
 * `resolveWorkerEntry` there for why the started file is always the BUILT
 * JavaScript, in a `dist/` run and under vitest alike.
 *
 * ## What it does, and the two things it deliberately does not
 *
 * It receives a decoded document and returns parse facts. It does **not** read
 * the file — the parent already read it once, and the projection's
 * `RunContentCache` guarantees that "once" — and it does **not** return
 * `content`, which the parent still holds. `toParseWire` (in `parse-pool.ts`,
 * which owns the protocol) performs that reduction, so the shape the worker
 * sends and the shape the parent rebuilds from are one definition rather than
 * two that can drift.
 *
 * ## Why the parser is loaded through `loadParser` rather than imported
 *
 * `loadParser` memoizes per kind and imports nothing until asked, so a worker
 * that only ever sees HTML never pays remark's ~730 ms module load, and a worker
 * that never receives a message pays nothing at all. Importing
 * `parseMarkdownContent` at the top of this file instead would load the whole
 * remark stack in every worker the moment the thread starts — including the
 * threads a short batch never dispatches to.
 *
 * It also means a broken install fails here as a `ParserUnavailableError`,
 * whose `code` `describeParseFailure`
 * carries across the boundary so `isParserUnavailable` still recognises it.
 *
 * ## Why the timings go back over the port, and why `close()` is not `process.exit()`
 *
 * This thread writes no file. Its parse-timing counters are posted to the parent
 * in answer to the shutdown request and merged into the ONE dump the process
 * writes — see `ParseTimingDump` in `parse-timing.ts` for why that is the shape.
 * Answering before the close is what makes the numbers independent of this
 * thread's exit path: an `exit` listener runs only under a graceful close, and
 * measured on Node 24.13.1 a port close exits 0 with listeners run while
 * `worker.terminate()` from the parent exits 1 with them skipped — and which of
 * those happens is the parent's decision, not this thread's.
 *
 * `close()` rather than `process.exit()` for a plain reason: it drains the loop,
 * which is what lets the queued reply — the timing message included — leave.
 */

import v8 from 'node:v8';
import { parentPort, resourceLimits, workerData } from 'node:worker_threads';

import { forbidWorkCounting } from '@vibe-agent-toolkit/utils';
import { readEnv } from '@vibe-agent-toolkit/utils/io';
import { deferWorkerIo, giveBackWorkerIo, takeWorkerIo } from '@vibe-agent-toolkit/utils/worker-io';

import type { ParseResult } from './link-parser.js';
import type { ModuleJob } from './modules/jobs.js';
import { LateFailures } from './modules/late-failures.js';
import { type ReadTree, readTreeBy } from './modules/read-tree.js';
import { ParseCache, persistFromWorker, type ParserModuleKind } from './parse-cache.js';
import { acquireCollector } from './parse-collector.js';
import {
  countOutputRows,
  type ExpandedSize,
  factsOutputBreach,
  factsOutputSize,
  heapBounds,
  heldBytes,
  isStackOverflow,
  OUTPUT_LIMIT_NAMES,
  outputBreach,
  outputSize,
  type OutputLimitName,
  type ParseLimits,
  reusedThreadHeapMb,
  settleReusedHeap,
  v8HeapFlags,
  workerHeapGeometry,
} from './parse-limits.js';
import {
  describeParseFailure,
  MODULE_KIND_OF_TASK,
  type ParseWorkerAnswerBody,
  type ParseWorkerData,
  type ParseWorkerReplyBody,
  type ParseWorkerRequest,
  toParseWire,
} from './parse-pool.js';
import {
  type OutputJobName,
  parseTimingEnabled,
  parseTimingStart,
  readThreadTiming,
  recordJobOutput,
  recordJobOutputRefusal,
  recordTierPass,
  TierPass,
} from './parse-timing.js';
import { loadDataExtractor, loadDataTreeReader, loadHarnessReader, loadMarkdownReader, loadModuleCompiler, loadModuleRunner, loadParser, loadScriptReader, loadTsconfigParser, loadTsExtractor } from './parser-loader.js';
import type { ExtractedDataRows } from './projection/data-extractor.js';
import type { ConsumerExtraction } from './projection/row-set-consumers.js';

if (parentPort === null) {
  throw new Error(
    "VAT's parse worker is a worker-thread entry point and cannot run on the main thread. " +
      'Use createParsePool() from parse-pool.js instead.',
  );
}

/** Narrowed once, so every use below is free of the `null` case. */
const port = parentPort;

// Every job this thread runs is counted on the parent, where it is dispatched
// and settled; a count here would reach no dump and could double one there. The
// parent said what a count here does: reported once, or thrown under a test.
forbidWorkCounting((workerData as ParseWorkerData).forbiddenCount);
// This thread's io is still the run's: every reply hands it to the parent ({@link reply}), never to
// counters no dump reads.
deferWorkerIo((workerData as ParseWorkerData).timeIo);

/** Keeps what an adopter's promises fail with, for the job that made them; any other failure still ends the thread. */
const lateFailures = new LateFailures();
process.on('unhandledRejection', lateFailures.keep);

/**
 * Post one reply to the parent, with the io this thread made since its last reply: the one way
 * anything leaves this thread, so no reply goes without it (`ParseWorkerResponse`).
 *
 * @param body - The reply
 * @throws Whatever `postMessage` throws for a value structured clone refuses; the io then goes
 *   with the next reply
 */
function reply(body: ParseWorkerReplyBody): void {
  const io = takeWorkerIo();
  try {
    port.postMessage({ ...body, io });
  } catch (error) {
    giveBackWorkerIo(io);
    throw error;
  }
}

/**
 * How long one thread may hold the pool's collector lock before another takes it from it, in ms:
 * the hold is one context creation (milliseconds), so a holder past this died holding it.
 */
const COLLECTOR_LOCK_STALE_MS = 2000;

/**
 * Force a full collection of this thread's heap, or `null` when this runtime would not give one:
 * what a reused thread runs before its next job when it holds too much (`settleReusedHeap`). Taken
 * once, as this module loads, under the pool's lock — see `parse-collector.ts`.
 */
const collectGarbage = acquireCollector(new Int32Array((workerData as ParseWorkerData).collectorLock), COLLECTOR_LOCK_STALE_MS);

/**
 * This thread's young generation and the process's heap flags, read once — the same reading the
 * pool's sampler makes of this thread (`workerHeapGeometry`).
 */
const heapGeometry = workerHeapGeometry(resourceLimits, v8HeapFlags(readEnv('NODE_OPTIONS'), process.execArgv));

/**
 * Settle this reused thread's heap before a job — see `settleReusedHeap` — against its bound
 * (`reusedThreadHeapMb` of the bound the pool applies to this thread, read as the pool reads it),
 * and tell the parent what it holds (`ParseWorkerReuseCheck`).
 *
 * @param id - The job's id
 * @returns Whether the thread is retired: it then runs nothing, and the parent stops it
 */
function settledForJob(id: number): boolean {
  const { appliedMb } = heapBounds(v8.getHeapStatistics(), heapGeometry, workerLimits().heapMb);
  const read = (): number => heldBytes(v8.getHeapStatistics());
  // With no collector, a thread past the bound is retired rather than collected: a thread start,
  // never a verdict decided by what earlier jobs left.
  const check = settleReusedHeap(reusedThreadHeapMb(appliedMb), read, collectGarbage, () => performance.now());
  reply({ id, reuseCheck: check });
  return check.retire;
}

/**
 * What the PARSER threw over a document's bytes, held apart from every other
 * throw in this thread.
 *
 * Only the parser's own call over the content is wrapped (`fromTheBytes`), so
 * only its throw is posted branded `fromDocument` — the one failure a lane may
 * store as the document's (`reviveParserThrow` in `parse-limits.ts`). A parser
 * module that will not load, a cache-write defect, a reply that will not post:
 * none of them passes through the wrapper, so none of them is ever filed under
 * the bytes' key.
 */
class ThrownByParser {
  constructor(readonly thrown: unknown) {}
}

/**
 * Run the parser over the bytes, marking anything it throws as the parser's.
 *
 * @param run - The parser's own call over the content, and nothing else
 * @returns What the parser returned
 * @throws {ThrownByParser} Wrapping whatever the parser threw, but a full stack, which is told by itself
 */
function fromTheBytes<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    throw isStackOverflow(error) ? error : new ThrownByParser(error);
  }
}

/** The parser modules this thread has told the parent are loaded. */
const announcedKinds = new Set<ParserModuleKind>();

/**
 * What starting this thread took: its boot, and the module graph above. Never less than nothing: the
 * two threads' clocks are each anchored to the machine's time, which can be set back between them.
 */
const startMs = Math.max(0, performance.timeOrigin + performance.now() - (workerData as ParseWorkerData).startedAt);

/** When the job in hand started, and when its parser had loaded, by this thread's clock. One job runs at a time. */
let jobClock: { readonly startedAt: number; loadedAt: number | null } = { startedAt: 0, loadedAt: null };

/**
 * The job in hand has its parser, and runs from here. Tell the parent, once per kind, that the
 * parser loaded, before it runs, so a slow document is never taken for a parser load that hangs,
 * and what that took. See `ParseWorkerParserLoaded` in `parse-pool.ts`.
 *
 * @param kind - The parser kind that has just loaded
 * @param id - The job
 */
function announceLoaded(kind: ParserModuleKind, id: number): void {
  const loadedAt = performance.now();
  jobClock.loadedAt = loadedAt;
  if (announcedKinds.has(kind)) return;
  announcedKinds.add(kind);
  reply({ id, parserLoaded: kind, loadMs: startMs + loadedAt - jobClock.startedAt });
}

/** What the job in hand has taken since its parser loaded, in ms, or `null` when it never did. */
function ranMs(): number | null {
  return jobClock.loadedAt === null ? null : performance.now() - jobClock.loadedAt;
}

/** A job this thread runs: a document parse, a harness's memory-file read, a data or ts extraction, a tsconfig parse or a step of an adopter's module. */
type JobRequest = Exclude<ParseWorkerRequest, { type: 'shutdown' }>;

/**
 * A job's answer, and how to measure each result it admitted against the output caps in full for the
 * parse-timing seam's output record: none for an answer with nothing admitted to measure.
 */
interface Answered {
  readonly response: ParseWorkerAnswerBody;
  readonly measures: readonly (() => ExpandedSize)[];
}

/**
 * Run one job and answer the parent.
 *
 * Never throws: a parser failure becomes a {@link ParseWorkerFailure} the parent
 * re-raises, because an unhandled rejection in a worker kills the thread and
 * would take every other in-flight job on it down too.
 *
 * A document that merely parses BADLY is not a failure at all — parse5's
 * well-formedness diagnostics ride back inside the facts, in `parseErrors`.
 *
 * @param request - The document and the parser, or the harness, to run over it
 */
async function respond(request: JobRequest): Promise<void> {
  const jobStartedAt = parseTimingStart();
  jobClock = { startedAt: performance.now(), loadedAt: null };
  let response: ParseWorkerAnswerBody;
  let measures: Answered['measures'] = [];
  try {
    ({ response, measures } = await answerJob(request));
  } catch (error) {
    const byParser = error instanceof ThrownByParser;
    const thrown = byParser ? error.thrown : error;
    // A parser recursing past this thread's stack is a limit breach, not a
    // defect in the document or in VAT: it is reported as the limit, so it is
    // never stored as a failure of these bytes (I6).
    response = isStackOverflow(thrown)
      ? { id: request.id, breach: 'stackMb' }
      : { id: request.id, failure: describeParseFailure(thrown, byParser) };
  }
  const replyStartedAt = parseTimingStart();
  reply({ ...response, ranMs: ranMs() });
  // The reply's serialization, charged on THIS thread. Under the wire transport
  // it is the whole fact graph; under cache transport it is one string. That
  // difference is half of what the transport experiment is asking about, and the
  // other half — the parent's deserialization — is not bracketable at all (see
  // `settleJob` in parse-pool.ts).
  recordTierPass(TierPass.WorkerReply, replyStartedAt);
  recordTierPass(TierPass.WorkerJob, jobStartedAt);
  // After the job's brackets close, so measuring it in full is charged to no pass.
  const job = outputJobOf(request);
  if (job !== undefined && parseTimingEnabled()) recordOutput(job, response, measures);
}

/**
 * The output record's class for a job.
 *
 * @param request - The job
 * @returns Its parser kind, `data`, `ts` or `harness`; `undefined` for a tsconfig parse, whose answer is
 *   bounded by construction rather than held to the output caps, and for an adopter's module, whose sizes say nothing
 *   of VAT's parsers: neither has an output record
 */
function outputJobOf(request: JobRequest): OutputJobName | undefined {
  if (request.type === 'tsconfig' || request.type === 'module') return undefined;
  return request.type === 'parse' ? request.kind : request.type;
}

/**
 * Record what a job's answers measured against the output caps: an output-cap refusal by the value
 * it was found at, an admitted answer measured in full.
 *
 * @param job - The job's class
 * @param response - What was posted
 * @param measures - How to measure each admitted answer
 */
function recordOutput(job: OutputJobName, response: ParseWorkerAnswerBody, measures: Answered['measures']): void {
  if ('breach' in response) recordRefusal(job, response.breach, response.found);
  if ('rowSets' in response) for (const each of response.rowSets) if (each.outcome === 'breach') recordRefusal(job, each.limit, each.found);
  for (const measure of measures) recordJobOutput(job, measure());
}

/** Record one answer an output cap refused; any other limit has no output record. */
function recordRefusal(job: OutputJobName, limit: string, found: number | undefined): void {
  if (!isOutputLimit(limit) || found === undefined) return;
  const caps = job === 'data' ? (workerData as ParseWorkerData).dataCaps : workerLimits();
  recordJobOutputRefusal(job, limit, found, caps[limit]);
}

/**
 * @param limit - A breached limit
 * @returns Whether it is an output cap
 */
function isOutputLimit(limit: string): limit is OutputLimitName {
  return (OUTPUT_LIMIT_NAMES as readonly string[]).includes(limit);
}

/**
 * Run one job by its type.
 *
 * @param request - The job
 * @returns The answer
 */
function answerJob(request: JobRequest): Promise<Answered> {
  switch (request.type) {
    case 'parse':
      return answerParse(request);
    case 'harness':
      return answerHarness(request);
    case 'data':
      return answerData(request);
    case 'ts':
      return answerTs(request);
    case 'tsconfig':
      return answerTsconfig(request);
    case 'module':
      return answerModule(request);
  }
}

/**
 * Run one step of an adopter's module. What the module does wrong is in the answer; it never throws here.
 *
 * @param request - The step
 * @returns The answer
 */
async function answerModule({ id, job }: Extract<JobRequest, { type: 'module' }>): Promise<Answered> {
  if (job.task === 'compile') {
    const compile = await loadModuleCompiler();
    announceLoaded(MODULE_KIND_OF_TASK.compile, id);
    return { response: { id, module: compile(job.path, job.content) }, measures: [] };
  }
  const [run, readTree] = await Promise.all([loadModuleRunner(), loadTreeReader(job)]);
  announceLoaded(MODULE_KIND_OF_TASK[job.task], id);
  const module = await run(job, workerLimits(), lateFailures.next, readTree);
  return { response: { id, module }, measures: [] };
}

/** Load what parses the file of `job`, if any of its maps is given a parsed one, and for Markdown what its fences may be parsed by. */
async function loadTreeReader({ task }: Exclude<ModuleJob, { readonly task: 'compile' }>): Promise<ReadTree> {
  const isMarkdown = task === 'markdown';
  const [markdown, data, script] = await Promise.all([
    isMarkdown ? loadMarkdownReader() : undefined,
    isMarkdown || task === 'data' ? loadDataTreeReader() : undefined,
    isMarkdown || task === 'ts' ? loadScriptReader() : undefined,
  ]);
  // A script needs its TypeScript, so it counts as loading. A fence may never ask for it.
  if (task === 'ts') script?.();
  return readTreeBy({ markdown, data, script }, workerLimits(), fromTheBytes);
}

/**
 * Parse one analysis root's demanded tsconfigs. Each text is held to the document limits inside the
 * job, a breach answered `defective` there; the answer is NOT held to the fixed output caps, being
 * bounded by construction by the job's own listing (the `fileNames` filter in `projection/tsconfig-parse.ts`).
 *
 * @param request - The job's input
 * @returns The answer
 */
async function answerTsconfig(request: Extract<JobRequest, { type: 'tsconfig' }>): Promise<Answered> {
  const parse = await loadTsconfigParser();
  announceLoaded('typescript', request.id);
  return { response: { id: request.id, tsconfig: fromTheBytes(() => parse(request.input)) }, measures: [] };
}

/**
 * Extract one JSON, JSONC, JSON Lines, YAML or `.npmrc` file's row sets, one per consumer over one
 * parse. The extractor holds each to the output caps itself, its depth before it parses
 * (`data-extractor.ts`), so a breach comes back as a value.
 *
 * @param request - The file, its variant and its consumers
 * @returns The answer
 */
async function answerData(request: Extract<JobRequest, { type: 'data' }>): Promise<Answered> {
  const extract = await loadDataExtractor();
  announceLoaded('data', request.id);
  const extractions = fromTheBytes(() =>
    extract({ text: request.content, variant: request.variant, bom: request.bom }, (workerData as ParseWorkerData).dataCaps, request.consumers),
  );
  // The depth the extractor held the document to: its deepest container, counted as `outputDepth` counts it.
  return rowSetsAnswered(request, extractions, (rows, consumer) => (consumer === 'data' ? (rows as ExtractedDataRows).files[0].maxDepth : 0));
}

/**
 * Extract one TypeScript or JavaScript file's row sets under the pool's document limits, one per
 * consumer over one parse. The extractor holds its nesting to `outputDepth` by its pre-scan before
 * TypeScript recurses, and its rows to the output caps after, so a breach comes back as a value as a
 * data job's does; a stack overflow inside the parse is caught by {@link respond} as the `stackMb` breach.
 *
 * @param request - The file, its variant and its consumers
 * @returns The answer
 */
async function answerTs(request: Extract<JobRequest, { type: 'ts' }>): Promise<Answered> {
  const extract = await loadTsExtractor();
  announceLoaded('ts', request.id);
  const extractions = fromTheBytes(() => extract({ text: request.content, variant: request.variant }, workerLimits(), request.consumers));
  // `outputDepth` is held against the pre-scan's nesting count, which the extraction does not
  // return, so an admitted answer records no depth (0): its depth headroom is not measured here.
  return rowSetsAnswered(request, extractions, () => 0);
}

/**
 * A row-set job's answer: every consumer's extraction as it is, and how to measure each one's rows
 * for the output record.
 *
 * @param request - The job
 * @param extractions - What the extractor answered, one per consumer
 * @param depthOf - The depth a consumer's rows say the extractor held the document to; 0 when they say none
 * @returns The answer
 */
function rowSetsAnswered(
  request: Extract<JobRequest, { type: 'data' | 'ts' }>,
  extractions: readonly ConsumerExtraction[],
  depthOf: (rows: object, consumer: string | undefined) => number,
): Answered {
  const measures = extractions.flatMap((extraction, index) => {
    if (extraction.outcome !== 'rows') return [];
    // The bytes the byte cap counted.
    const { rows, bytes } = extraction;
    return [() => ({ rows: countOutputRows(rows), bytes, depth: depthOf(rows, request.consumers[index]) })];
  });
  return { response: { id: request.id, rowSets: extractions }, measures };
}

/**
 * Parse one document.
 *
 * @param request - The document and the parser to run over it
 * @returns The answer
 */
async function answerParse(request: Extract<JobRequest, { type: 'parse' }>): Promise<Answered> {
  const parser = await loadParser(request.kind);
  announceLoaded(request.kind, request.id);
  // `byteLength` is the parent's RAW byte count, passed through untouched —
  // never a length derived from `content`, since decoding is lossy.
  const result = fromTheBytes(() => parser.parseContent(request.content, request.byteLength));
  return { response: await answerFor(request, result), measures: [() => outputSize(result)] };
}

/**
 * Run a harness's memory-file reader over one file, its facts held to the
 * output caps before they are sent — the same rule a parse's are (I6: a
 * breach is filed nowhere).
 *
 * @param request - The file and the harness whose reader runs over it
 * @returns The answer
 */
async function answerHarness(request: Extract<JobRequest, { type: 'harness' }>): Promise<Answered> {
  const reader = await loadHarnessReader(request.harness);
  announceLoaded(request.harness, request.id);
  const facts = fromTheBytes(() => reader(request.content));
  const breach = factsOutputBreach(facts, workerLimits());
  if (breach !== undefined) return { response: { id: request.id, breach: breach.limit, found: breach.found }, measures: [] };
  return { response: { id: request.id, harnessFacts: facts }, measures: [() => factsOutputSize(facts)] };
}

/**
 * Turn a fresh parse into the answer the parent asked for.
 *
 * ## Why a failed cache write falls back instead of failing
 *
 * The parse already happened and its facts are in hand. A cache that cannot be
 * written to — `VAT_CACHE=0`, a read-only mount, a full disk, a shard directory
 * another local user pre-created — is a persistence problem, and answering
 * `stored` when nothing was stored would send the parent to read an entry that
 * is not there. It would then get `null` from its own cache and have no facts at
 * all, having paid for the parse twice over. So a write that did not persist
 * sends the facts over the wire instead.
 *
 * ⚠️ **`persistFromWorker`'s boolean is the authority, and it had to be added for this.**
 * `ParseCache` is fail-SOFT: every failure path returned `void`, so there was
 * nothing to believe and the first version of this function proved the write by
 * reading the entry back. Measured, that cost 1,677 extra reads and decodes per
 * cold adopter run — ~1.0 s of worker time — to learn something the writer
 * already knew. Reporting it is strictly better than re-discovering it.
 *
 * @param request - The job, carrying a `cacheKey` when cache transport was asked for
 * @param result - What the parser produced
 * @returns The `stored` answer, or the facts
 */
async function answerFor(
  request: Extract<ParseWorkerRequest, { type: 'parse' }>,
  result: ParseResult,
): Promise<ParseWorkerAnswerBody> {
  const { cacheKey } = request;
  const facts = toParseWire(result);
  // Checked BEFORE the cache write: a breach is filed nowhere (I6).
  const breach = outputBreach(result, workerLimits());
  if (breach !== undefined) return { id: request.id, breach: breach.limit, found: breach.found };
  if (cacheKey === undefined) return { id: request.id, facts };

  const persisted = await persistFromWorker(workerCache(), cacheKey, result);
  if (!persisted) return { id: request.id, facts };
  return { id: request.id, stored: cacheKey };
}

/**
 * @returns The limits the parent resolved for this pool
 */
function workerLimits(): ParseLimits {
  return (workerData as ParseWorkerData).limits;
}

/**
 * This thread's parse cache, created on first use.
 *
 * Lazy for the same reason `defaultParseCache` is: `ParseCache` reads `VAT_CACHE`
 * once per construction, so building it at module load would bind the decision to
 * import time. A worker that never receives a cache-transport request never
 * constructs one.
 *
 * Its own instance rather than the process-wide one, because there is no such
 * thing across isolates — each worker has its own module graph. The consequence
 * worth stating: this instance's `writeFailures` counter is invisible to the
 * parent's `ParseCacheStats`, which is why {@link answerFor} reports a failed
 * write through the PROTOCOL instead of leaving it to a statistic nobody reads.
 */
let cache: ParseCache | undefined;

/**
 * @returns This thread's cache instance
 */
function workerCache(): ParseCache {
  // The parent's store, never this isolate's idea of the default one — see
  // `ParsePoolOptions.cacheDir` for what an unshared directory costs and why the
  // failure is silent.
  const given: unknown = workerData;
  const cacheDir =
    typeof given === 'object' && given !== null && typeof (given as ParseWorkerData).cacheDir === 'string'
      ? (given as ParseWorkerData).cacheDir
      : undefined;
  cache ??= new ParseCache(cacheDir === undefined ? {} : { cacheDir });
  return cache;
}

port.on('message', (request: ParseWorkerRequest) => {
  if (request.type === 'shutdown') {
    // The counters are final the moment there is no job left, which is now — so
    // they go back over this channel BEFORE the port closes, and the parent
    // writes them. Nothing here writes a file: see `ParseTimingDump` in
    // `parse-timing.ts` for what one writer per process buys.
    const timing = readThreadTiming();
    if (timing !== null) reply({ timing });
    port.close();
    return;
  }
  if (request.settleHeap && settledForJob(request.id)) return;
  respond(request).catch((error: unknown) => {
    // `respond` already catches everything the PARSER can throw, so reaching
    // here means the RESPONSE itself could not be posted — a value structured
    // clone refuses. Answering with a failure keeps that one document's promise
    // settled; an unhandled rejection would kill the thread and take every
    // other job on it with it. The failure payload is plain data, so this
    // second post cannot fail the same way.
    reply({ id: request.id, failure: describeParseFailure(error, false), ranMs: ranMs() });
  });
});

// Last, once every import above has evaluated: a thread that dies before this
// could not load its own module graph, so the pool calls the install broken
// rather than blaming whatever document it was holding (`ParseWorkerReady`).
reply({ ready: true, collector: collectGarbage !== null });
