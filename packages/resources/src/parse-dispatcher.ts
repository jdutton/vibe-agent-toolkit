/**
 * Where a parse runs, how wide the fan-out may be, and how facts come back.
 *
 * ## Why this is its own module rather than part of either lane
 *
 * VAT crawls one corpus down **two** lanes — the incumbent `ResourceRegistry`
 * and the projection's `populateBlobs` — and both must reach the same verdict
 * about whether a worker pool is worth having, how wide it is, and how a
 * worker's facts get home. All of it lived inside `blob-population.ts` while
 * that was the only lane a pool could reach, and the parse-heaviest command
 * (`vat resources validate`) runs on the OTHER one: 1,566 documents, strictly
 * one at a time, zero workers. A second copy of this policy is how the two lanes
 * start disagreeing about a switch that has already been measured once.
 *
 * ## Why the DRIVE loop is here too
 *
 * It is the other half of the same decision, and it is where the approved
 * map-reduce design's PULL hand-out lands: a target is claimed the moment a slot
 * frees, so the tail is bounded by one preparation rather than by a whole slice
 * of them. One copy means that change lands once, for both lanes. Two copies
 * mean it lands twice — or, far more likely, on one lane only.
 */

import { countWork, deepFreeze, type FsSide, withFsFault } from '@vibe-agent-toolkit/utils';
import { readEnv } from '@vibe-agent-toolkit/utils/io';

import {
  type FileDecision,
  type KeyedContent,
  hasParser,
  type ParsableContent,
  isHeldForRun,
  isWithheldKey,
  keyContent,
  type MeasuredContent,
  type ParserDecision,
  type ParserKind,
  readContentWithKey,
} from './content-key.js';
import type { ParseResult } from './link-parser.js';
import type { DocumentParserKind } from './mime-type.js';
import { compiledOnce } from './modules/compiled-modules.js';
import { MAPS_A_FILE, type RunModuleJob } from './modules/jobs.js';
import { defaultParseCache, type ParseCache } from './parse-cache.js';
import { inputBytesBreach, outputBreach, ParseLimitError, type ParseLimits, resolveParseLimits } from './parse-limits.js';
import type { ParsableRemainder } from './parse-pool-width.js';
import {
  createParsePool,
  defaultParsePoolSize,
  type ParsePool,
  type ParsePoolOptions,
  type RowSetJob,
  type RowSetJobAnswer,
} from './parse-pool.js';
import { LISTED_DOES_NOT_PARSE } from './parser-error.js';
import { POPULATION_PARSE_LIMITS } from './projection/content-cache.js';
import type { HarnessContentFacts, HarnessId } from './projection/harness/profile.js';
import type { TsconfigJobAnswer, TsconfigJobInput } from './projection/tsconfig-parse.js';

/**
 * What {@link ParseDispatcher.rowSets} extracts from: decoded content measured in
 * its raw bytes, and its decode, whose `encodingSource` is the row set's `bom`. A
 * read's {@link KeyedContent} is one.
 */
export type DataContent = Pick<KeyedContent, 'content' | 'byteLength' | 'decoding'>;

/**
 * How a worker's parse facts get back to the thread that asked for them.
 *
 * The two arms of an open question, and they are genuine alternatives rather
 * than a fast path and a slow one:
 *
 * - **`wire`** — the worker sends the fact graph back over `postMessage` and the
 *   PARENT writes the cache entry. The parent pays a structured-clone
 *   deserialization plus a `JSON.stringify` per document, both on the one thread
 *   that cannot be parallelized.
 * - **`cache`** — the worker writes the entry itself and sends back only the
 *   key. The parent pays a `readFile` plus a `JSON.parse` plus schema
 *   validation, and the stringify moves onto the worker where it runs in
 *   parallel.
 *
 * ## 🔑 MEASURED — `cache` does what it promised and LOSES anyway
 *
 * Cold, `vat claude context` on a 103-skill adopter (1,805 documents, 31.9 MB,
 * 8 workers, 3 repeats, APFS), `wire` → `cache`:
 *
 * ```text
 * parent-thread tier work   2,449.2 ms  ->  1,346.5 ms   -45%   ✅ as designed
 *   of which cache-write    1,936.4 ms  ->     83.6 ms   -96%   (moved to workers)
 *   of which wire-attach      202.1 ms  ->      0.0 ms  -100%   (nothing to attach)
 *   new: cache-read-io+decode   292.4 ms  ->  1,243.4 ms         (the read-back)
 * process wall             11,666.9 ms  -> 12,635.2 ms   +8.3%  ❌
 * process CPU              34,350.9 ms  -> 37,906.4 ms  +10.3%  ❌
 * ```
 *
 * The mechanism, and it is not the transport of facts:
 *
 * 1. **The parent was never the bottleneck.** Its 2.4 s of tier work sat inside
 *    an 11.7 s run and overlapped worker parses the whole time. Halving it buys
 *    nothing while the command is waiting on workers.
 * 2. **A cache write costs MORE from eight threads than from one** — 1.1 ms/call
 *    to 1.6 ms/call, +45%, on the same 1,805 writes. Moving work off the parent
 *    was not cost-neutral; the filesystem charged for the concurrency.
 * 3. **And it moved onto the critical path.** `worker-job` rose 17,909.8 ms to
 *    22,422.1 ms (+25%), and `wire-roundtrip` tracked it almost exactly
 *    (+4,353.7 ms against +4,512.2 ms) — the parent simply waited longer.
 *
 * ⇒ **`wire` stays the shipped behaviour**, and `cache` stays buildable behind
 * the switch rather than being deleted: the verdict is a property of a pool
 * whose workers are the bottleneck, and the known ~20% worker utilization is
 * exactly what a later change is meant to fix. When the parent DOES become the
 * critical path, `cache-write on main` is a measured 1,936 ms sitting there
 * waiting to be moved, and this arm is how it gets moved. Re-run the A/B then;
 * do not re-derive it.
 *
 * ⚠️ One filesystem, one corpus, one machine. APFS on a 10-core box — the
 * concurrency penalty in (2) is the part most likely to differ elsewhere, and
 * it is also a function of WIDTH: the reading above is eight concurrent writers,
 * which is twice what `DEFAULT_POOL_SIZE_CAP` now allows a pool to size itself
 * to. Half the writers is less filesystem contention, so re-running this A/B
 * costs a pinned `VAT_PARSE_POOL_SIZE` if it is to be compared with the above.
 */
export type ParseTransport = 'wire' | 'cache';

/**
 * When a lane is allowed to hand parses to a worker pool, and how wide.
 *
 * Every field has a default that a command never has to set. The fields exist
 * because the three properties that make pooling *correct* here — that it stays
 * off on a warm run, that its fan-out is bounded, and that it is shut down —
 * are otherwise unobservable from outside, and a property nothing can observe is
 * a property nothing can keep.
 */
export interface ParsePoolPolicy {
  /**
   * Limits tighter (or looser) than `DEFAULT_PARSE_LIMITS`, per limit, for
   * every job this dispatcher's pool runs. Programmatic only — there is no
   * config or environment surface for parse limits; see `parse-limits.ts`.
   *
   * ⛔ **There is no `enabled`.** Every parse runs in the bounded pool, because a
   * parse on the run's own thread cannot be stopped at a limit (ADR I8). The
   * old `VAT_PARSE_POOL=0` opt-out and the below-threshold in-process route are
   * gone; a small corpus pays one worker, never an unbounded parse.
   *
   * ⛔ **There is no `inputBytes`.** Every dispatcher's input cap is the
   * population's (`POPULATION_PARSE_LIMITS`): one cap, which the run's content
   * reads, the population's blob stage and every parse apply alike, so no lane
   * admits a file another lane refuses by its size. The type omits it, and the
   * constructor overrides any `inputBytes` a caller passes anyway (through a
   * value typed `ParseLimits`), so the dispatcher and its pool both run under
   * the one cap.
   */
  limits?: Partial<Omit<ParseLimits, 'inputBytes'>>;
  /**
   * The run's content reads, which every file this dispatcher is asked to parse
   * is read through, or omitted for a dispatcher that serves no run (each parse
   * then reads the file itself). A run's dispatcher carries them so a file one
   * lane already read (the population, a registry view) is not read and keyed a
   * second time when another lane parses it by path (a SKILL.md's name, the
   * packaging validator's parse): content-keying-and-git.md, "Decision: content
   * identity is per source", rule 4. The source holds files to the population's
   * input cap, which is every dispatcher's (see {@link limits}).
   */
  content?: ParseContentSource;
  /**
   * How parse facts get back from a worker. Defaults to `VAT_PARSE_TRANSPORT`,
   * and to `'wire'` when that names nothing.
   *
   * See {@link ParseTransport}. This is a knob to be MEASURED, not a preference:
   * the two arms move real cost between the serial parent and the parallel
   * workers in opposite directions, and which wins is a property of the corpus
   * and the filesystem rather than something this file can reason out.
   */
  transport?: ParseTransport;
  /**
   * Worker ceiling, honoured verbatim.
   *
   * Defaults to `VAT_PARSE_POOL_SIZE`, and failing that to the width the parses
   * still to come would pay for at the cost this run's own parses have shown,
   * capped by the pool's own `defaultParsePoolSize()` — see
   * {@link ParseDispatcher.considerActivation}.
   *
   * ⭐ Environment-reachable because a width has to be PINNED to be compared
   * across machines. Sized from the local core count, a 10-core box runs 4
   * workers and a 4-core box runs 3, so a cross-machine difference confounds
   * width with platform and neither reading can be attributed.
   *
   * "Verbatim" means a positive whole number: anything else is refused on this
   * route exactly as it is on the environment's, because `NaN < 1` is false and
   * a pool of `NaN` workers would otherwise be built. See
   * {@link resolveKnob}.
   */
  size?: number;
  /**
   * Parse-cache MISSES within this run before its width is first decided.
   *
   * At least 1, so a fully warm run — every document a hit, nothing ever parsed
   * — can never reach it. Defaults to `VAT_PARSE_POOL_MIN_MISSES`, and failing
   * that to {@link PARSES_BEFORE_SIZING} — which see, because the threshold is
   * also the SAMPLE the width is estimated from, and lowering it makes that
   * estimate noisier as well as earlier.
   *
   * ⚠️ That minimum used to be a `Math.max(1, Math.floor(...))` clamp, which
   * does not hold it: `Math.max(1, NaN)` is `NaN`, and a `NaN` threshold
   * compares false against every count, so it did not raise the bar but removed
   * it — the fully warm run this sentence promises cannot activate was buying a
   * pool. {@link resolveKnob} refuses the value instead of clamping it.
   */
  missThreshold?: number;
  /**
   * How far preparation may run ahead of emission, in multiples of the width.
   *
   * Defaults to `VAT_PARSE_LOOK_AHEAD`, and failing that to
   * {@link PREPARATION_LOOK_AHEAD} — which see for what the number means and
   * what it trades. Environment-reachable for the reason that docstring gives:
   * it calls its own value provisional and the A/B that would settle it the next
   * step, and an experiment arm cannot vary a module constant.
   *
   * ⛔ **`0` is not "no look-ahead", it is a HANG** — `driveInOrder` claims
   * nothing, so nothing ever settles and nothing is ever emitted. Refused, along
   * with every other value that is not a positive whole, on this route and on
   * the environment's alike; see {@link resolveKnob}.
   */
  lookAhead?: number;
  /**
   * Builds the pool. Defaults to `createParsePool`.
   *
   * The seam a test drives to observe activation and shutdown without owning a
   * thread, in the spirit of `parse-pool.ts`'s `__setParseWorkerEntryForTest` —
   * an option rather than a module global, because two suites running
   * concurrently in one vitest worker share module state and do not share
   * options.
   */
  createPool?: (options?: ParsePoolOptions) => ParsePool;
}

/**
 * Parses this run must have done before the sizing may decide anything.
 *
 * Two jobs, and the second is why it cannot simply be 1:
 *
 * 1. **It proves the run is COLD.** A cache HIT costs no parse, so a run of
 *    10,000 warm documents has nothing for a thread to do. This is the same
 *    discipline the pool keeps by being built only *past* the
 *    cache-hit return — a position its docstring records as having regressed
 *    twice, at ~730 ms of remark load for a parse that never happens.
 * 2. **It is the first sample the price is built from.** The documents left are priced at what
 *    the ones before them took. 128 of them is a mean worth projecting; one of them is whichever
 *    document the corpus happened to order first, timed on a parser that has only just loaded.
 */
const PARSES_BEFORE_SIZING = 128;

/**
 * Tally what is left to parse, by kind, from a position that only moves on.
 *
 * The sizing input both lanes supply, and one function rather than two because
 * they differ only in how a target names its kind: the registry routes a PATH
 * through its collection declarations, the projection reads a content KEY's own
 * prefix. Neither does any I/O — both inputs are already in memory, which is the
 * property that lets this answer without a `stat` and without a read.
 *
 * The first answer counts every target from its position on, and each later one
 * takes off only the targets passed since, so asking after every emission reads
 * each target at most twice. A run that never asks reads none.
 *
 * Documents that route to `none` are excluded because they never touch the pool.
 * On this repository that is not a rounding error: 6,967 of 8,713 documents
 * reach no parser at all.
 *
 * @param items - The targets, in the order they will be handed over
 * @param kindOf - How a target names the parser it routes to
 * @returns The tally: given the index of the first target not yet claimed, never lower than the
 *   last one given, the remaining count per document parser kind, always every kind
 */
export function tallyParsable<Target>(
  items: readonly Target[],
  kindOf: (item: Target) => ParserKind,
): (from: number) => ParsableRemainder {
  const remainder: Record<DocumentParserKind, number> = { markdown: 0, html: 0 };
  let position: number | undefined;
  const count = (from: number, to: number, by: 1 | -1): void => {
    for (const item of items.slice(from, to)) {
      const kind = kindOf(item);
      if (hasParser(kind)) remainder[kind] += by;
    }
  };
  return (from) => {
    if (position === undefined) count(from, items.length, 1);
    else count(position, from, -1);
    position = from;
    return { ...remainder };
  };
}

/**
 * The value, if it is a positive whole number, and `undefined` for anything else.
 *
 * ⚠️ Anything that is not one is `undefined` rather than a coerced value. A pool
 * built with `NaN` workers is not a smaller pool but an unusable one; a
 * threshold of `NaN` compares false against every count, so it does not raise
 * the bar but REMOVES it, buying a pool for a fully warm run that has parsed
 * nothing; and a look-ahead of `0` or `NaN` makes `claimed - emitted < width x
 * lookAhead` false on the first claim, so `driveInOrder` claims no target, its
 * in-flight map stays empty and the race it awaits never settles — the command
 * hangs FOREVER. Every one of those surfaces far from the value that caused it.
 *
 * @param value - The candidate, from any route
 * @returns The value, or `undefined` when it is not a positive whole number
 */
function positiveWhole(value: number | undefined): number | undefined {
  return value !== undefined && Number.isInteger(value) && value > 0 ? value : undefined;
}

/**
 * The positive whole number an environment variable holds, or `undefined`.
 *
 * @param raw - The variable's value, if it is set
 * @returns The value, or `undefined` when absent, empty or not a positive whole
 */
function positiveWholeIn(raw: string | undefined): number | undefined {
  if (raw === undefined || raw.trim() === '') return undefined;
  return positiveWhole(Number(raw));
}

/**
 * Resolve one numeric knob: policy, then environment, then the default.
 *
 * ⭐ **One validation step, on every route's value.** Each knob is reachable
 * twice — a caller's {@link ParsePoolPolicy} and an environment variable — and
 * checking only at the entry point that happened to be written first is how
 * `lookAhead` shipped guarded on the environment and unguarded on the policy: a
 * config carrying `parsePool: { lookAhead: 0 }` hung the command forever while
 * `VAT_PARSE_LOOK_AHEAD=0` was quietly refused. Routing every route through
 * `positiveWhole` here means a THIRD route — a config file, a CLI flag — is
 * guarded by construction rather than by whoever adds it remembering to be.
 *
 * A refused value falls THROUGH to the next source rather than clamping to a
 * legal one: the routes disagree about who decided, and coercing a typo into a
 * working number is exactly how a value nobody chose ends up in a measurement.
 *
 * @param fromPolicy - What the caller named, if anything
 * @param fromEnv - The value of the variable the lab varies this knob through, if it is set
 * @param fallback - The measured default, when no route names a usable value
 * @returns The value in force
 */
function resolveKnob(fromPolicy: number | undefined, fromEnv: string | undefined, fallback: number): number {
  return positiveWhole(fromPolicy) ?? positiveWholeIn(fromEnv) ?? fallback;
}

/**
 * Chooses where each parse runs, and how wide the derivation window may be.
 *
 * ## Why the width lives here and not in the loop
 *
 * The two are one decision. A pool only pays if the call site dispatches
 * concurrently — awaiting one pooled document at a time is strictly worse than
 * parsing it here, because it adds a structured clone of the whole document to
 * a loop that was already serial. So the window width is a function of whether
 * a pool is active, and putting both behind one object is what keeps them from
 * being changed apart.
 *
 * Width is **1** until a pool exists, which makes the un-pooled path
 * byte-identical to the sequential loop each lane replaced: one target prepared,
 * one target emitted, in the lane's own output order.
 */
/** A run's content reads: a file's content and key, the same whenever it is asked. */
export interface ParseContentSource {
  /**
   * @returns The content, its key and the parser it routes to
   */
  read(file: FileDecision): Promise<KeyedContent>;
}

export class ParseDispatcher {
  readonly #cache: ParseCache;
  /** The caller's limits with `inputBytes` forced to the one cap: what the pool is built with. */
  readonly #poolLimits: Partial<ParseLimits>;
  readonly #content: ParseContentSource | undefined;
  /** The input cap, resolved from {@link #poolLimits} once, at construction: see {@link inputBytes}. */
  readonly #inputBytes: number;
  /** Every limit, resolved once: a cache hit is held to the output caps the worker would apply. */
  readonly #limits: ParseLimits;
  readonly #transport: ParseTransport;
  readonly #baselineHits: number;
  readonly #baselineMisses: number;
  /**
   * The width someone NAMED — policy first, then `VAT_PARSE_POOL_SIZE` — or
   * `undefined` when neither route named a usable one and the estimate decides.
   *
   * Both routes pass {@link positiveWhole} — the same test {@link resolveKnob}
   * applies to the eager knobs — at construction, so no unvalidated policy value
   * survives it: the raw policy is not held, which is what stops a later reader
   * from finding one.
   */
  readonly #pinnedSize: number | undefined;
  readonly #lookAhead: number;
  /** The pool factory in force — {@link ParsePoolPolicy.createPool}, or the real one. */
  readonly #createPool: (options?: ParsePoolOptions) => ParsePool;
  /**
   * A run's dispatcher only (one carrying the run's {@link ParsePoolPolicy.content},
   * so it lives exactly as long as the run): each parse it is running, by
   * content key, so the lanes that ask for one content together share one answer,
   * and each it has answered that a run holds ({@link isHeldForRun}): a content
   * git holds is parsed, or looked up, again for a lane that asks later
   * (content-keying-and-git.md, "Decision: content identity is per source", rule
   * 4). A key names the bytes and the parser, and the limits are this
   * dispatcher's own, so one key has one answer for the dispatcher's life. A
   * refusal is an answer too, and is held whatever the key.
   *
   * `undefined` for a dispatcher that serves no run: it holds nothing it has
   * answered, so a long-lived one never grows.
   *
   * ⚠️ The answer is SHARED, so it is deep-frozen: a caller that writes to what
   * it is handed (the registry resolves links in place) copies what it writes,
   * and a caller that forgets fails loudly rather than changing every other
   * holder's answer.
   */
  readonly #parsed: Map<string, Promise<ParseResult>> | undefined;

  #pool: ParsePool | null = null;
  #width = 1;
  #closed = false;
  /** Told of every file settled, once a caller asks: see {@link reportFilesTo}. */
  #fileSettled: ((isMapped: boolean) => void) | undefined;
  /** The misses this run must have before its width is decided: see {@link PARSES_BEFORE_SIZING}. */
  readonly #missThreshold: number;

  constructor(cache: ParseCache, policy: ParsePoolPolicy) {
    this.#cache = cache;
    // The one input cap, whatever the caller passed: a `ParseLimits`-typed value
    // carries `inputBytes` past the type's `Omit`, so it is overridden here.
    this.#poolLimits = { ...policy.limits, inputBytes: POPULATION_PARSE_LIMITS.inputBytes };
    this.#content = policy.content;
    this.#parsed = policy.content === undefined ? undefined : new Map();
    this.#limits = resolveParseLimits(this.#poolLimits);
    this.#inputBytes = this.#limits.inputBytes;
    // Read per construction, not at module load. `'cache'` exactly,
    // so the shipped behaviour is the wire protocol unless someone names the
    // other one — this switch exists to be A/B'd, not to be guessed at.
    // A disabled cache cannot BE the transport — the worker's write is a no-op
    // and the parent's read-back finds nothing, so every document would parse
    // off-thread and then again on it. Fall back to the wire rather than let a
    // `VAT_CACHE=0` run silently do twice the work.
    const asked =
      policy.transport ?? (readEnv('VAT_PARSE_TRANSPORT') === 'cache' ? 'cache' : 'wire');
    this.#transport = cache.enabled ? asked : 'wire';
    // Explicit policy BEATS the environment, for every numeric knob: a caller
    // that has already decided must not have its decision overridden by an
    // ambient variable it never saw. Read per construction, matching the
    // transport above — and every one of them through the SAME validation, so a knob
    // cannot be guarded on one of its two routes and open on the other. See
    // {@link resolveKnob}.
    this.#missThreshold = resolveKnob(
      policy.missThreshold,
      readEnv('VAT_PARSE_POOL_MIN_MISSES'),
      PARSES_BEFORE_SIZING,
    );
    this.#lookAhead = resolveKnob(policy.lookAhead, readEnv('VAT_PARSE_LOOK_AHEAD'), PREPARATION_LOOK_AHEAD);
    // The size has no eager default — the width it falls back to is priced from
    // a sample this run has not taken yet — so its two named routes resolve here
    // and `considerActivation` asks the pool only when neither named one.
    this.#pinnedSize = positiveWhole(policy.size) ?? positiveWholeIn(readEnv('VAT_PARSE_POOL_SIZE'));
    this.#createPool = policy.createPool ?? createParsePool;
    // DELTAS, because `ParseCacheStats` is cumulative for the cache instance's
    // life and the default instance is process-wide: absolute counts would let
    // an earlier lane's misses activate this run's pool, and would price this
    // run's remainder off another lane's hit rate.
    this.#baselineHits = cache.stats.hits;
    this.#baselineMisses = cache.stats.misses;
  }

  /**
   * How many targets may be prepared concurrently right now.
   *
   * Read on every claim rather than held, so activation reaches the very next
   * target instead of the next run — see {@link driveInOrder}.
   *
   * It is the pool's width because a preparation's whole reason to be
   * outstanding is that a worker is busy with it: fewer in flight than there are
   * threads and the pool starves; more and the surplus only queues. It is also
   * the bound on open file handles, which is the property the sequential loop
   * these lanes used to run was defending.
   */
  get width(): number {
    return this.#width;
  }

  /**
   * How far preparation may run ahead of emission, as a multiple of the width.
   *
   * Fixed for the dispatcher's life, unlike {@link width}, which moves when a
   * pool activates: this bounds *outstanding prepared results* rather than
   * in-flight work, and that budget is about memory, which activation does not
   * change. See {@link PREPARATION_LOOK_AHEAD}.
   */
  get lookAhead(): number {
    return this.#lookAhead;
  }

  /**
   * The input cap every parse on this dispatcher runs under, in bytes: a caller that reads a file
   * only to parse it hands this to the read (`readContentWithKey`), so a file past it is refused
   * by its size before it is read. {@link parse} refuses the same bytes again, before its cache,
   * for content handed over in memory, which no read preceded. Resolved once, as the dispatcher is constructed — from the same
   * named limits its pool resolves — so a named cap that is not a positive number is refused there,
   * not at the first read, and no read re-derives it.
   *
   * @returns The resolved `inputBytes` limit
   */
  get inputBytes(): number {
    return this.#inputBytes;
  }

  /**
   * Every limit a parse on this dispatcher runs under, resolved once at construction: what a
   * warm run compares with the limits the store's facts were filed under before it admits from them.
   *
   * @returns The resolved limits
   */
  get limits(): ParseLimits {
    return this.#limits;
  }

  /** The run's content reads this dispatcher parses through, or `undefined` (see {@link ParsePoolPolicy.content}). */
  get content(): ParseContentSource | undefined {
    return this.#content;
  }

  /**
   * Tell `listener` of every file this dispatcher settles from now on, answered or refused, whichever
   * job reads it: what a supervised run shows its supervisor while it works. A document is told once
   * for each parse it runs, so again when a lane asks for one no longer held ({@link #parsed}): each
   * telling is still a parse that ended, so a run in which nothing ends tells nothing. Each wave of a tsconfig parse is told once. A listener that
   * throws changes no job's answer: that file goes untold, and the next is told as any other.
   *
   * @param listener - Called as each settles: with true when an adopter's maps ran on the file
   */
  reportFilesTo(listener: (isMapped: boolean) => void): void {
    this.#fileSettled = listener;
  }

  /**
   * Run one job and tell the listener once it settles. Every job is run by this, and is handed the
   * pool by nothing else, so none goes untold.
   */
  #job<Answer>(run: (pool: () => ParsePool) => Promise<Answer>, isMapped = false): Promise<Answer> {
    const job = run(() => this.#poolForMiss());
    const settled = this.#fileSettled;
    // Beside the job, never in its chain: a report that fails is not the file's failure.
    if (settled !== undefined) {
      const tell = (): void => { settled(isMapped); };
      job.then(tell, tell).catch(() => undefined);
    }
    return job;
  }

  /**
   * Parse one document, off-thread once a pool is active: on a run's dispatcher,
   * shared by the lanes that ask as {@link #parsed} says, and frozen.
   *
   * Content past {@link inputBytes} is refused BEFORE the cache is consulted: content handed over
   * in memory had no read to refuse it, and an entry a run under a larger cap filed would
   * otherwise answer it — a verdict that depended on what an earlier run cached.
   *
   * @param keyed - The confirmed read, narrowed to a kind that has a parser
   * @returns The parse, identical either way
   * @throws A `ParseLimitError` (`inputBytes`) for content past the cap
   */
  parse(keyed: ParsableContent): Promise<ParseResult> {
    if (this.#parsed === undefined) return this.#job((pool) => this.#parseOnce(keyed, pool));
    const reading = `${keyed.parserKind} ${keyed.key}`;
    const held = this.#parsed.get(reading);
    if (held !== undefined) return held;
    const parsed = this.#job((pool) => this.#parseOnce(keyed, pool).then(deepFreeze));
    this.#parsed.set(reading, parsed);
    if (!isHeldForRun(keyed.key)) parsed.then(() => this.#parsed?.delete(reading)).catch(() => undefined);
    return parsed;
  }

  /** {@link parse}, for a key this dispatcher has not answered yet. */
  #parseOnce(keyed: ParsableContent, pool: () => ParsePool): Promise<ParseResult> {
    const breach: Error | undefined = inputBytesBreach(keyed.byteLength, this.#inputBytes);
    if (breach !== undefined) {
      countWork('parse.refused.inputCap.dispatch', 1);
      return Promise.reject(breach);
    }
    const parsed = parseKeyedInPool(keyed, { cache: this.#cache, limits: this.#limits }, pool, this.#transport);
    // A contract document on the credentials list is parsed all the same, and what YAML says of its frontmatter quotes it.
    if (!isWithheldKey(keyed.key)) return parsed;
    return parsed.then((facts) => (facts.frontmatterError === undefined ? facts : { ...facts, frontmatterError: LISTED_DOES_NOT_PARSE }));
  }

  /**
   * Run a harness's memory-file read on the run's pool, under its limits —
   * the harness facts lane's {@link parse}. Never cached here: the projection
   * store files the facts per blob and harness, so a read reaching this is one
   * the store could not answer. It builds the pool if no miss has yet.
   *
   * @param harness - The harness whose reader runs
   * @param input - The decoded file, measured in the bytes it was read from
   * @returns What the harness does with those bytes
   * @throws A `ParseLimitError` / `ParseWorkerDiedError` when the worker
   *   refuses the file, and a parser-unavailable error for a broken install
   */
  async harnessFacts(harness: HarnessId, input: MeasuredContent): Promise<HarnessContentFacts> {
    return await this.#job((pool) => pool().harnessFacts(harness, input.content, input.byteLength));
  }

  /**
   * Parse one file once on the run's pool, under its limits, and extract the row set of each instance
   * that reads it: the row-set stage's {@link parse}. Never cached here: the projection store files
   * the rows per row set, so an extraction reaching this is one the store could not answer. Content
   * past {@link inputBytes} is refused before the pool is built, as a parse is.
   *
   * @param job - The parser, the variant and the consumers
   * @param input - The decoded file, measured in the bytes it was read from, and its decode (a BOM is a column)
   * @returns One answer per consumer, in the job's order: its rows, the document's defect, or the
   *   output cap its rows breach
   * @throws A `ParseLimitError` for content past the input cap or a run limit; a
   *   `ParseWorkerDiedError`; a parser-unavailable error for a broken install
   */
  rowSets(job: RowSetJob, input: DataContent): Promise<readonly RowSetJobAnswer[]> {
    return this.#job((pool) => this.#refusedAtDispatch(input.byteLength)
      ?? pool().rowSets(job, input.content, input.byteLength, input.decoding.encodingSource === 'bom'));
  }

  /**
   * Run one job over an adopter's module on the run's pool: compile it, read what it declares, or map
   * one file. A file past {@link inputBytes} is refused before the pool is built. Only what is compiled is held, by
   * {@link compiledOnce}.
   */
  readonly moduleJob: RunModuleJob = (job, byteLength) => this.#job(
    (pool) => this.#refusedAtDispatch(byteLength) ?? compiledOnce(job, this.#limits, () => pool().runModuleJob(job, byteLength)), MAPS_A_FILE[job.task],
  );

  /**
   * The input cap, held before a row-set or module job reaches (or builds) the pool: counted, and the
   * rejection the job answers with.
   *
   * @param byteLength - The raw bytes the file was read from
   * @returns The refusal, or `undefined` when the file is within the cap
   */
  #refusedAtDispatch(byteLength: number): Promise<never> | undefined {
    const breach: Error | undefined = inputBytesBreach(byteLength, this.#inputBytes);
    if (breach === undefined) return undefined;
    countWork('parse.refused.inputCap.dispatch', 1);
    return Promise.reject(breach);
  }

  /**
   * Parse one analysis root's demanded tsconfigs on the run's pool with the vendored TypeScript —
   * one job per wave of the tsconfig step (`projection/tsconfig-step.ts`). Never cached: nothing
   * stores a parse, and a run that demands a `tsconfig_*` relation builds the pool even when every
   * other read is warm, because TypeScript's JSON reader never runs on this thread.
   *
   * @param input - The root, the demanded configs, the held texts, the git-content listing and the document limits the job holds each text to (the caller's: the same value it validates a stored config against)
   * @returns The configs parsed, the held-text misses to read for the next wave, or the texts past a limit
   * @throws A `ParseLimitError` for a run limit, a `ParseWorkerDiedError`, a parser-unavailable
   *   error when the vendored TypeScript cannot be loaded
   */
  tsconfig(input: TsconfigJobInput): Promise<TsconfigJobAnswer> {
    return this.#job((pool) => pool().tsconfig(input));
  }

  /**
   * Start the pool's first thread now, for a run that has found something it will parse
   * ({@link ParsePool.warm}).
   */
  warm(): void {
    this.#poolForMiss().warm();
  }

  /**
   * The pool, built on the first MISS, or by a run that knows of one ({@link warm}), and never before.
   *
   * Built at its ceiling — the named size, or the machine's default — because
   * the pool spawns threads only as concurrent jobs demand them, and that
   * demand is {@link width}: 1 until {@link considerActivation} decides
   * otherwise. So a small or mostly warm run owns one thread, and a fully warm
   * one, which never misses, builds no pool at all.
   *
   * @returns The run's one pool
   * @throws If the dispatcher was shut down
   */
  #poolForMiss(): ParsePool {
    if (this.#closed) throw new Error('This parse dispatcher has been shut down.');
    if (this.#pool === null) {
      const create = this.#createPool;
      // `cacheDir` unconditionally, not only under cache transport: the
      // transport is read per document. It costs one string in `workerData`.
      this.#pool = create({
        size: this.#pinnedSize ?? defaultParsePoolSize(),
        cacheDir: this.#cache.directory,
        limits: this.#poolLimits,
      });
    }
    return this.#pool;
  }

  /**
   * Widen the pool, if this run has proved cold enough and rich enough.
   *
   * Both halves of the test are load-bearing, and they measure different things.
   * The MISS count says the run is genuinely parsing rather than replaying a
   * cache; the priced REMAINDER says there is enough parse time left for a
   * thread to earn its module load. Neither implies the other — a run can pass
   * the threshold on its second-to-last document — and the width, which is what
   * the cost actually scales with, is a function only of the second.
   *
   * ## When it decides
   *
   * At every emission past the threshold, until the width is the pool's own.
   * Documents arrive in the lane's admission order (sorted by path, on every
   * lane: `admissionOrder()` in `resource-registry.ts`), so the dear ones can
   * all come late, and an answer given before them must not bind the run. The
   * width only grows, because a thread already started is paid for.
   *
   * ## Why the remainder is priced per DOCUMENT
   *
   * The quantity that decides is remaining serial parse TIME. No lane holds the
   * sizes of the documents to come (`crawlDirectory` returns paths, and the
   * projection's `resource_realizations` has no size column), and asking the
   * filesystem would be an O(remaining) `stat` storm at the moment the run is
   * trying to get faster. What the recent documents of each kind took is a price
   * for the next one, sizes and all ({@link ParsePool.affordableWidth}).
   *
   * It is a projection. Documents unlike the ones before them are mispriced
   * until some have been parsed. Too low costs a pool widened late; too high
   * costs at most the loads of threads that did not pay.
   *
   * Until this decides, the width is 1: every miss runs in the pool's one
   * thread. Widening only lets more jobs be outstanding at once, so the pool
   * spawns more threads.
   *
   * @param remainingParsable - Tallies what is still to be parsed, by kind. A
   *   callback, not a value, because the first tally is an O(remaining) scan
   *   that a run below the threshold, or one whose caller named a width, never
   *   needs.
   */
  considerActivation(remainingParsable: () => ParsableRemainder): void {
    const misses = this.#cache.stats.misses - this.#baselineMisses;
    if (this.#closed || misses < this.#missThreshold) return;

    if (this.#pinnedSize !== undefined) {
      this.#width = Math.min(this.#pinnedSize, this.#pool?.size ?? this.#pinnedSize);
      return;
    }
    // Misses with no pool are another dispatcher's on the same cache: nothing here has been parsed.
    if (this.#pool === null || this.#width >= this.#pool.size) return;
    this.#width = this.#pool.affordableWidth(this.#expectedParses(remainingParsable(), misses), this.#width);
  }

  /**
   * The documents left that will reach a parser: those a lane says are left, discounted by this
   * run's own MISS rate.
   *
   * The discount is not a refinement: a warm run that changed 200 files out of
   * 10,000 clears the miss threshold honestly and still has almost nothing left
   * to parse, and counting every remaining document as a parse would buy it a
   * pool for work the cache is about to answer for free. Measured: 50.3% of a
   * warm crawl re-keys files it does not reparse.
   *
   * @param remaining - What the lane says is left, by kind
   * @param misses - This run's misses, at least one: the threshold is
   * @returns The parses to expect, by kind
   */
  #expectedParses(remaining: ParsableRemainder, misses: number): ParsableRemainder {
    const hits = this.#cache.stats.hits - this.#baselineHits;
    const missRate = misses / (hits + misses);
    return { markdown: remaining.markdown * missRate, html: remaining.html * missRate };
  }

  /**
   * Close the pool, if a miss ever built one.
   *
   * ⚠️ MUST be reached on the throw path as well. A pool that is not shut down
   * loses every worker's parse-timing dump — a process exiting with live threads
   * runs none of their `exit` listeners — so an un-shut-down pool blinds the
   * instrument that justified building it. See `parse-pool.ts`.
   */
  async shutdown(): Promise<void> {
    this.#closed = true;
    const pool = this.#pool;
    this.#pool = null;
    this.#width = 1;
    if (pool !== null) await pool.shutdown();
  }
}

/**
 * Run `work` with one {@link ParseDispatcher}, and shut it down however `work`
 * ends — or with the caller's own, which this call then neither builds nor
 * shuts down (a run-scoped dispatcher a caller passed down).
 *
 * The run-scoped dispatcher a caller that parses many files holds — a skill's
 * link walk, packaging, discovery over many `SKILL.md`, an inventory: ONE pool
 * for the run, so a cold run pays one worker start and one ~700 ms remark load,
 * not one per file. A fully warm run builds no pool at all: the pool is built on
 * the first cache MISS ({@link ParseDispatcher.parse}).
 *
 * @param work - What to do with the dispatcher
 * @param options - `dispatcher`: a run's dispatcher to reuse (its owner shuts
 *   it down); otherwise `cache`, the store, defaulting to the process-wide one,
 *   and `policy`, the pool policy (`size: 1` for a single-file call)
 * @returns Whatever `work` returns
 */
export async function withParseDispatcher<T>(
  work: (dispatcher: ParseDispatcher) => Promise<T>,
  options: { dispatcher?: ParseDispatcher | undefined; cache?: ParseCache; policy?: ParsePoolPolicy } = {},
): Promise<T> {
  if (options.dispatcher !== undefined) return work(options.dispatcher);
  const dispatcher = new ParseDispatcher(options.cache ?? defaultParseCache(), options.policy ?? {});
  try {
    return await work(dispatcher);
  } finally {
    await dispatcher.shutdown();
  }
}

/** Where a single parse runs: a run's dispatcher, or a one-thread pool of its own. */
export interface ParseRoute {
  /**
   * The run's dispatcher, when the caller parses many documents. Required, so a
   * caller inside a run cannot drop it by omission: `undefined` says "no run" —
   * the call builds a pool of ONE thread, only on a cache miss, and shuts it
   * down before it returns.
   */
  dispatcher: ParseDispatcher | undefined;
  /**
   * The store a call without a `dispatcher` consults, defaulting to the
   * process-wide one. A `dispatcher` brings its own.
   */
  cache?: ParseCache;
}

/**
 * Parse one keyed document on the bounded route: the run's dispatcher, or a
 * one-thread pool built for this call.
 *
 * @param keyed - The confirmed read
 * @param route - The run's dispatcher, or the cache a one-shot pool files into
 * @returns The parse
 */
function parseOnRoute(keyed: ParsableContent, route: ParseRoute): Promise<ParseResult> {
  if (route.dispatcher !== undefined) return route.dispatcher.parse(keyed);
  return withParseDispatcher(
    (dispatcher) => dispatcher.parse(keyed),
    { ...(route.cache !== undefined && { cache: route.cache }), policy: { size: 1 } },
  );
}

/**
 * Read, key and parse a file, consulting the cache — the one route by which a
 * caller outside a crawl parses a file.
 *
 * A hit costs no thread and no parser load. A miss parses in the bounded worker
 * pool, under its limits (ADR I8): there is no other route, and nothing parses
 * on the calling thread.
 *
 * ⚠ The decision states which parser runs — it is **not** derived from the
 * path here, because at least one shipped caller deliberately parses `.html`
 * documents as markdown (`decideMarkdown`) — and whether the parse is filed at
 * all: a file on the credentials list is parsed for the run and filed nowhere.
 *
 * `sizeBytes` is the length of the bytes this call read: the byte count of what
 * was actually parsed, and the number the key covers.
 *
 * @param options - The {@link ParseRoute}, and `side`: which side of the calling
 *   verb the document is on — `source` (the default: an input the verb reads) or
 *   `destination` / `environment` when the caller re-reads VAT's own output or
 *   staging. Only the caller knows; this function never infers it from the path.
 * @returns The parse result, from an entry or from the worker
 * @throws A `ParseLimitError` / `ParseWorkerDiedError` when the worker refuses
 *   the document (nothing filed), `ParserUnavailableError` for a broken install,
 *   `FsFaultError` on `side` (origin `content` for a source) when the OS refuses
 *   the read — the caller still decides what it means (`isPathAbsentError` and
 *   `fsFaultOf` read the errno down the `cause` chain) — and `TextTooLargeError`
 *   for a file too large to decode, as `readContentWithKey` does
 */
export async function parseFileCached(
  file: FileDecision<DocumentParserKind>,
  options: ParseRoute & { side?: FsSide },
): Promise<ParseResult> {
  const side = options.side ?? 'source';
  const keyed = await withFsFault({ side, origin: 'content', action: `read ${file.path}`, path: file.path }, () =>
    readContentForParse(file, options),
  );
  return parseOnRoute(keyed, options);
}

/**
 * Read a file a parse follows — whole, or only its frontmatter block, as the skill lanes parse a
 * `SKILL.md` — held to the route's parse input cap by its size before a byte is read: the cap the
 * route's dispatcher runs under, or the default one. The one read every lane that parses a file
 * makes, so a file past the cap is the same `ParseLimitError` on each, never read and refused
 * later by the length of what was handed over.
 *
 * @param route - The {@link ParseRoute} the parse will take; `{ dispatcher: undefined }` for the default one
 * @returns The content, its key, and the parser it routes to
 * @throws A `ParseLimitError` (`inputBytes`) for a file past the cap, and whatever
 *   `readContentWithKey` throws otherwise
 */
export function readContentForParse<K extends DocumentParserKind>(
  file: FileDecision<K>,
  route: ParseRoute,
): Promise<KeyedContent<K>> {
  const content = route.dispatcher?.content;
  // The run's read of this file, when the route serves a run: `read` hands back
  // the kind it was asked for, as `readContentWithKey` does.
  if (content !== undefined) return content.read(file) as Promise<KeyedContent<K>>;
  return readContentWithKey(file, parseInputBytesOf(route));
}

/**
 * @param route - The {@link ParseRoute}; `{ dispatcher: undefined }` for the default one
 * @returns The parse input cap it runs under: its dispatcher's, or the default one
 */
function parseInputBytesOf(route: ParseRoute): number {
  return route.dispatcher?.inputBytes ?? resolveParseLimits(undefined).inputBytes;
}

/**
 * The input-size refusal a route gives content of `byteLength` bytes ({@link inputBytesBreach}),
 * under the cap it runs under. What a lane holding content checks the WHOLE content against
 * before it cuts out the part it parses — as {@link readContentForParse} holds a file to it — so
 * content past the cap is one refusal on every lane, never parsed in part.
 *
 * @param byteLength - The content's size: a read's raw bytes ({@link MeasuredContent}), or a
 *   ZIP entry's declared size
 * @param route - The {@link ParseRoute}; `{ dispatcher: undefined }` for the default one
 * @returns The refusal, or `undefined` for content within the cap
 */
export function parseInputRefusal(byteLength: number, route: ParseRoute): ParseLimitError | undefined {
  return inputBytesBreach(byteLength, parseInputBytesOf(route));
}

/**
 * Parse a document the caller already holds as a string, consulting the cache —
 * {@link parseFileCached} for content that is on no disk (a frontmatter block, a
 * git blob, a ZIP entry).
 *
 * The key is over the string's UTF-8 bytes (`keyContent`), and `sizeBytes` is
 * their count.
 *
 * @param content - The document
 * @param decided - The router's decision for where the text came from: `decisionOfText` for a cut of
 *   a read, so a block cut from a file nothing may file is filed nowhere either
 * @param route - The run's dispatcher, or the cache a one-shot pool files into
 * @returns The parse result, from an entry or from the worker
 * @throws A `ParseLimitError` / `ParseWorkerDiedError` when the worker refuses
 *   the document (nothing filed), and `ParserUnavailableError` for a broken install
 */
export function parseContentCached(
  content: string,
  decided: ParserDecision<DocumentParserKind>,
  route: ParseRoute,
): Promise<ParseResult> {
  return parseOnRoute(keyContent(content, decided), route);
}

/**
 * The one parse route: the cache, and on a miss the bounded pool.
 *
 * The hit path costs no thread, no clone and no parser load — the pool is not
 * even built until the first miss. On a miss the parse runs in a worker under
 * the pool's limits; there is no other route.
 *
 * A parse stopped at a limit rejects out of here with a `ParseLimitError`
 * BEFORE `cache.set`, so nothing is filed for it (ADR I6) and the next run
 * misses and re-attempts it.
 *
 * The two work counts are not bookkeeping: `parse.cache.hit` and
 * `parse.dispatched` are what ADR I10 reads as pairs extracted and re-attempts,
 * and `parse-timing`'s cache block reads the same two counts rather than keeping
 * its own — one counting site per number. Each counts a DOCUMENT once, so hits
 * plus dispatches is the documents asked for; a second dispatch of the same
 * document is `parse.redispatched` ({@link parseThroughCache}).
 *
 * @param keyed - The confirmed read, of a kind that has a parser
 * @param cache - The store to consult and file into
 * @param poolForMiss - The pool, built on the first miss — so a hit builds none
 * @param transport - How a worker's facts come back
 * @returns Parse facts equal to what the parser produces
 */
async function parseKeyedInPool(
  keyed: ParsableContent,
  { cache, limits }: { cache: ParseCache; limits: ParseLimits },
  poolForMiss: () => ParsePool,
  transport: ParseTransport,
): Promise<ParseResult> {
  const hit = await cache.get(keyed);
  if (hit !== null) {
    countWork('parse.cache.hit', 1);
    // Held to this dispatcher's output caps, as its worker would hold a parse: an entry a run
    // under looser caps filed is never this run's answer for bytes it would refuse.
    const breach = outputBreach(hit, limits);
    if (breach !== undefined) {
      // An output cap is a function of the bytes: the same file breaches it every run.
      countWork('parse.refused.keyDetermined', 1);
      throw new ParseLimitError(breach.limit, limits[breach.limit], breach.found);
    }
    return hit;
  }
  countWork('parse.dispatched', 1);

  // Content, never a path: `RunContentCache` guarantees one read of a file on
  // disk per run, and a worker re-reading by path would break that and could
  // parse bytes nobody else in the run ever saw.
  const pool = poolForMiss();
  if (transport === 'cache') return parseThroughCache(keyed, cache, pool);

  const result = await pool.parse(keyed.parserKind, keyed.content, keyed.byteLength);
  await cache.set(keyed, result);
  return result;
}

/**
 * The cache-as-transport half of {@link parseKeyedInPool}.
 *
 * The worker parses, writes the entry and answers with the key; the parent reads
 * its own cache. Two costs move off this thread — the fact graph's structured
 * clone and the entry's `JSON.stringify` — and one moves onto it: a `readFile`
 * plus `JSON.parse` plus schema validation. Whether that trade pays is a
 * measurement, and `parse-timing.ts`'s tier rows are how it is taken.
 *
 * ⛔ **The fallback is not defensive padding.** A worker answers with the facts
 * whenever it could not store them, and this function must use those facts
 * rather than re-parsing or failing: `ParseCache` is fail-soft by design, so a
 * read-only mount or a full disk produces no error to notice — only an entry
 * that is not there. Without the fallback, cache transport would turn every
 * un-writable cache into a run that parsed everything and kept none of it.
 *
 * @param keyed - The confirmed read, of a kind that has a parser
 * @param cache - The store the worker filed into and this thread reads back
 * @param pool - The worker pool
 * @returns Parse facts equal to what the in-process parser would have produced
 */
async function parseThroughCache(
  keyed: ParsableContent,
  cache: ParseCache,
  pool: ParsePool,
): Promise<ParseResult> {
  const sent = await pool.parseIntoCache(
    keyed.parserKind,
    keyed.content,
    keyed.byteLength,
    keyed.key,
  );
  if (sent !== null) return sent;

  // `read`, not `get`: this document is a miss that was just parsed off-thread,
  // and counting the read-back as a hit would make a cold run's cache
  // statistics describe a warm one. See `ParseCache.read`.
  const stored = await cache.read(keyed);
  if (stored !== null) return stored;

  // The worker answered `stored` only after its `persistFromWorker` returned true, so
  // reaching here means the entry was written and then removed, or written in a
  // form this read refuses — a concurrent `vat cache clear`, the OS purging its
  // temp directory mid-run, or a torn write. Rare, real, and recoverable — in
  // the pool again, under its limits, never on this thread. A second dispatch of
  // a document already counted once: its own counter, so `parse.dispatched`
  // stays one per document and this work is still seen.
  countWork('parse.redispatched', 1);
  const result = await pool.parse(keyed.parserKind, keyed.content, keyed.byteLength);
  await cache.set(keyed, result);
  return result;
}

/**
 * The two members {@link driveInOrder} reads off a dispatcher.
 *
 * Named, and narrow, so the loop is drivable by a test double: `ParseDispatcher`
 * owns a real cache, a real pool factory and an activation policy, and a suite
 * that had to build all three to ask *"was the next target claimed when a slot
 * freed?"* would be asking through three other subsystems. Private class members
 * are not in `keyof`, so a plain object literal satisfies this.
 */
export type ParseWindow = Pick<ParseDispatcher, 'width' | 'lookAhead' | 'considerActivation'>;

/**
 * How far preparation may run ahead of emission, in multiples of the width.
 *
 * ## What it is for, and why it is not simply the width
 *
 * Emission is in target order, so a slow target at the head holds every finished
 * preparation behind it. If the claim side were bounded by distance-from-the-head
 * alone, that straggler would idle the pool exactly as the stepped window it
 * replaced did — the loop would be pull-shaped and starve anyway. Letting
 * preparation run some distance ahead is what keeps a worker fed while the head
 * is still out.
 *
 * The distance cannot be unbounded, and the reason is memory rather than
 * handles: everything prepared past the head is a full parse-fact graph held
 * until its turn comes. Unbounded, one slow first document buffers the entire
 * corpus's facts. So the claim side answers to two separate bounds —
 * {@link ParseDispatcher.width} for what is *in flight* (file handles, and the
 * pool's own appetite) and this multiple of it for what is *outstanding*
 * (prepared results waiting on the head).
 *
 * ✅ **4 has survived its A/B.** It tolerates a head that runs roughly four times
 * the mean preparation before the claim side stalls, and costs at most
 * `width x 4` buffered fact graphs. Measured against the alternative that
 * removes the buffering entirely: **a look-ahead of 1 costs +21.9%**, because a
 * straggler at the head then idles the whole pool exactly as the stepped window
 * this loop replaced did. ⛔ Do not tune it against a guess — the instrument
 * brackets parses and boundary crossings, not the head-of-line stall itself, so
 * the only honest reading of a different value is another A/B.
 *
 * ⭐ This is the DEFAULT, not the value. `ParsePoolPolicy.lookAhead` and
 * `VAT_PARSE_LOOK_AHEAD` override it, so the sweep that would settle it can be
 * run from outside the process — the lab varies an arm's environment, and a
 * module constant is exactly what it cannot reach.
 *
 * At width 1 — a run whose corpus never paid for a pool, which is the common
 * case on a small tree — this is inert: only one preparation can be in flight,
 * and it is always the head, so nothing is ever buffered.
 */
const PREPARATION_LOOK_AHEAD = 4;

/** A finished preparation, or the failure it raised. */
type Settled<Prepared> = { readonly prepared: Prepared } | { readonly failure: unknown };

/**
 * Drive a target list: preparations pulled as slots free, emitted in order.
 *
 * ## The hand-out is PULL, and the barrier is why
 *
 * The loop this replaced stepped: it sliced `width` targets, awaited **all** of
 * them, emitted them, and only then touched the next slice. A slice is as long
 * as its slowest member, so every fast preparation in it sat finished while the
 * pool it feeds went idle — measured at roughly **20% worker utilization**, with
 * the threads starved rather than contended. Here a target is claimed the moment
 * a slot frees, so the tail is bounded by ONE preparation instead of by a whole
 * slice of them, and it self-levels without the loop predicting anything: a slot
 * that draws an expensive target simply asks for its next one later. That is
 * feedback from observed completion rather than a guess at cost up front, which
 * is why no byte-weighting of targets is needed to go with it.
 *
 * ## Why the fan-out is still bounded
 *
 * Each preparation reads and parses a whole file, and one file handle per corpus
 * document in flight is how a large corpus runs out of them — the EMFILE
 * argument that kept both lanes' loops strictly sequential for as long as they
 * were. That argument is not retired here, it is **bounded**: at most
 * {@link ParseDispatcher.width} preparations are in flight at once (4 at the
 * default cap, **1 when no pool is active**), and at most
 * {@link PREPARATION_LOOK_AHEAD} times that many are outstanding ahead of the
 * emitted head. Both are small constants rather than functions of corpus size.
 *
 * ## Why emission is sequential even though preparation is not
 *
 * Because output order must be a function of the corpus and of nothing else.
 * `crawlDirectory`'s directory route already returns filesystem order, which
 * differs between APFS, ext4 and NTFS; a lane whose output also depended on
 * which worker answered first would add a second source of machine-dependent
 * output on top of it. So `prepare` must touch no shared mutable state and must
 * decide everything as a VALUE, and every mutation happens in `emit`, here, in
 * target order.
 *
 * ⭐ At width 1 this is byte-identical to the sequential loop both lanes used to
 * run: one target prepared, one target emitted, before the next is touched. That
 * is what lets a lane carry it ahead of any decision to turn a pool on.
 *
 * @param targets - The work, in the order output must be produced in
 * @param window - Decides where each parse runs, and how many may be in flight
 * @param prepare - Concurrent half. Must not mutate anything shared. A rejection
 *   is caught and re-raised from `emit`'s position in target order, so which
 *   failure kills the run is never a function of completion order — but a lane
 *   that has more than one kind of failure should still carry them back as
 *   values, because only the lane can say which ones are findings.
 * @param emit - Sequential half. Every mutation the lane performs lives here.
 * @param remainingParsable - Which targets from the given index onwards will
 *   reach a parser, tallied by kind: {@link tallyParsable}. A callback, not a
 *   value, because {@link ParseDispatcher.considerActivation} asks for it only
 *   while it has a width to decide.
 */
export async function driveInOrder<Target, Prepared>(
  targets: readonly Target[],
  window: ParseWindow,
  prepare: (target: Target) => Promise<Prepared>,
  emit: (prepared: Prepared) => void,
  remainingParsable: (from: number) => ParsableRemainder,
): Promise<void> {
  const source = targets.entries();
  const inFlight = new Map<number, Promise<void>>();
  const settled = new Map<number, Settled<Prepared>>();
  let claimed = 0;
  let emitted = 0;

  /**
   * Prepare one target, recording the outcome either way.
   *
   * Never rejects: a task whose rejection escaped would leave its siblings'
   * rejections unhandled and hand the run's fate to whichever settled first.
   *
   * @param index - Position in `targets`, which is emission order
   * @param target - The work
   */
  async function settle(index: number, target: Target): Promise<void> {
    try {
      settled.set(index, { prepared: await prepare(target) });
    } catch (failure) {
      settled.set(index, { failure });
    }
  }

  /** Take targets while a slot is free and the head is close enough behind. */
  function claim(): void {
    while (
      inFlight.size < window.width &&
      claimed - emitted < window.width * window.lookAhead
    ) {
      const next = source.next();
      if (next.done === true) return;
      const [index, target] = next.value;
      claimed = index + 1;
      // `.finally` rather than a `finally` block inside `settle`: a `prepare`
      // that throws SYNCHRONOUSLY would run that block before this `set`,
      // stranding the entry and shrinking the pool by one for the rest of the
      // run. A `then` callback cannot run before the expression it is attached
      // to has been assigned.
      inFlight.set(
        index,
        settle(index, target).finally(() => {
          inFlight.delete(index);
        }),
      );
    }
  }

  /** One round: emit what is ready, claim more, wait for the next settle, repeat. */
  async function pump(): Promise<void> {
    // Emit as far as the head allows BEFORE claiming anything more. The order of
    // these two is what keeps width 1 strictly sequential: claiming first would
    // let the look-ahead take the next target while the current one was still
    // waiting to be emitted, and an un-pooled crawl would stop being the loop it
    // replaced.
    for (let head = settled.get(emitted); head !== undefined; head = settled.get(emitted)) {
      settled.delete(emitted);
      emitted += 1;
      if ('failure' in head) throw head.failure;
      emit(head.prepared);
      window.considerActivation(() => remainingParsable(claimed));
    }
    if (emitted >= targets.length) return;

    claim();
    // `claim` has just taken the head if nothing else had — both bounds are
    // slack when nothing is outstanding — so something is always in flight here.
    await Promise.race(inFlight.values());
    return pump();
  }

  if (emitted < targets.length) await pump();
}
