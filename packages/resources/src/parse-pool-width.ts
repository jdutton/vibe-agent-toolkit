/**
 * How many threads the parses still to come would pay for, priced from what this run's own parses
 * have cost.
 *
 * What a document costs is observed, and so is what a thread costs to start: each differs with the
 * machine, its load and the corpus. The width decides how many parses run at once: rows, their
 * order and every finding are the same at any width. Two limits are wall time, so more threads
 * sharing the processor can reach them: a document close to `timeMs` can be refused, and a parser
 * slow to load can be stopped at `loadMs`, which refuses no document but ends the run as a broken
 * install when it happens three times in a row.
 */

import { DOCUMENT_PARSER_KINDS } from './content-key.js';
import type { DocumentParserKind } from './mime-type.js';

/**
 * How many documents of each parser kind are still to parse.
 *
 * Per kind, because the kinds cost very different amounts. Always every kind, even at zero, so
 * the sizing never has to tell an absent kind from an empty one.
 */
export type ParsableRemainder = Readonly<Record<DocumentParserKind, number>>;

/** What a pool's parses of one kind cost, as their worker timed them. */
export interface ParseCost {
  /** Documents parsed, the older ones counting for less: see {@link observeParse}. */
  documents: number;
  /** Their parse time, in ms, weighted as {@link documents} is. */
  ms: number;
  /** What the last thread to load this kind's parser took, in ms, from its start. */
  loadMs: number;
}

/** {@link ParseCost} by parser kind. */
export type ParseCosts = Readonly<Record<DocumentParserKind, ParseCost>>;

/** @returns The costs of a pool that has parsed nothing */
export function unparsedCosts(): ParseCosts {
  return {
    markdown: { documents: 0, ms: 0, loadMs: 0 },
    html: { documents: 0, ms: 0, loadMs: 0 },
  };
}

/**
 * The number of recent parses a document's cost is judged by.
 *
 * A corpus is parsed in path order, so its dear documents can all come late; a mean over the whole
 * run would go on pricing them as the cheap ones before them.
 */
const RECENT_PARSES = 128;

/**
 * Add one parse to what its kind has cost, each earlier parse then counting for a little less.
 *
 * A parse counts in full however far it is from the others, and a pool never narrows. So one costly
 * document in a cheap run can buy threads the rest do not repay: at most the pool's bound of them,
 * each at one load. Capping it would also slow the answer to a run of costly documents, which starts
 * with one.
 *
 * @param cost - The kind's cost, updated
 * @param ms - What the parse took on its worker
 */
export function observeParse(cost: ParseCost, ms: number): void {
  const kept = 1 - 1 / RECENT_PARSES;
  cost.documents = cost.documents * kept + 1;
  cost.ms = cost.ms * kept + ms;
}

/**
 * The share of the serial parse time that N threads take over which leaves the wall clock, less the
 * 1/N they still spend on it.
 *
 * Fitted at width 3 on one machine and checked on two corpora it was not fitted to. A ratio, so a
 * machine slow at everything keeps it. The model breaks down by N = 8: do not extend it past the
 * pool's default cap.
 */
const PARALLEL_SHARE = 0.729;

/**
 * The width a remaining workload pays for: a whole number from the width the pool has already
 * reached to its bound.
 *
 * For P ms of serial parsing left, going from W threads to N saves
 *
 * ```text
 * PARALLEL_SHARE x P x (1/W - 1/N)
 * ```
 *
 * and costs N - W loads. The answer is the widest step that still breaks even as a whole, its total
 * saving covering its total load, which comes to `N <= PARALLEL_SHARE x P / (W x load)`. It is not
 * the step that saves most, and the last thread added can save less than its own load. Threads
 * started together load at the same time, so on the wall clock alone a wide step pays sooner than
 * this: every load is charged because each is CPU, and memory, the run spends. A thread added later
 * saves less, because the ones already running have taken their share, so the price rises with W.
 *
 * A kind with no finished parse is priced at nothing: inventing a cost would buy threads on
 * evidence this run has not seen, and the next decision has it.
 *
 * @param remaining - Documents still to parse, by kind
 * @param observed - What the parses finished so far cost, by kind
 * @param from - The width reached, and the most threads the pool may run
 * @returns The width
 */
export function affordableWidth(remaining: ParsableRemainder, observed: ParseCosts, from: { readonly width: number; readonly ceiling: number }): number {
  let serialMs = 0;
  let loadMs = 0;
  for (const kind of DOCUMENT_PARSER_KINDS) {
    const cost = observed[kind];
    if (remaining[kind] === 0 || cost.documents === 0) continue;
    serialMs += remaining[kind] * (cost.ms / cost.documents);
    loadMs = Math.max(loadMs, cost.loadMs);
  }
  if (serialMs === 0) return from.width;
  const paidFor = Math.floor((PARALLEL_SHARE * serialMs) / (from.width * loadMs));
  return Math.min(from.ceiling, Math.max(from.width, paidFor));
}
