/**
 * How many threads the parses still to come would pay for, priced from what this run's own parses
 * have cost.
 *
 * The price is observed because no constant holds: the same document costs a different time on
 * another machine, under other load, and in another corpus. It decides how many threads run, and
 * nothing else: rows, their order and every finding are the same at any width.
 */

import { DOCUMENT_PARSER_KINDS } from './content-key.js';
import type { DocumentParserKind } from './mime-type.js';

/** Bytes still to parse, by parser kind. Always every kind, even at zero. */
export type ParseBytes = Readonly<Record<DocumentParserKind, number>>;

/** What a pool's finished parses of one kind came to: their bytes, and the time on their parse clocks. */
export interface ParseCost {
  bytes: number;
  ms: number;
}

/** {@link ParseCost} by parser kind. The kinds are kept apart: HTML costs a small fraction of markdown per byte. */
export type ParseCosts = Readonly<Record<DocumentParserKind, Readonly<ParseCost>>>;

/**
 * Serial parse milliseconds one worker must displace to be worth starting.
 *
 * ## The arithmetic
 *
 * A pool's fixed cost is one remark/unified module load — ~723 ms, measured
 * directly as the loss a width-1 pool takes. It is ONE load rather than N
 * because workers start concurrently, so their loads overlap in wall clock.
 * Against that, a pool of N threads removes a measured 0.729 of the serial parse
 * time it takes over, less the share it keeps for itself:
 *
 * ```text
 * net = 0.729 x P x (1 - 1/N) - 723 ms
 * ```
 *
 * which the model was fitted to at width 3 and then predicted on two corpora it
 * was not fitted to. At two workers that breaks even at P ≈ 1,983 ms,
 * so a worker's share of it is ~992 ms, and 1,000 is that at the precision the
 * model's own coefficients justify.
 *
 * ⚠️ **Used as a divisor, so it is CONSERVATIVE above two.** The model
 * says a wider pool breaks even SOONER — 1,322 ms at width 4 — because the fixed
 * cost does not grow with width. Dividing charges each worker a full share
 * anyway. That is deliberate: the model measures wall clock and says nothing
 * about the CPU a thread costs, and four remark heaps bought to save 50 ms is a
 * trade nothing here has measured. ⛔ The model also breaks down by N = 8; do not
 * extend it past the pool's default cap.
 */
const PARSE_MS_PER_WORKER = 1000;

/**
 * The width a remaining workload pays for: a whole number from 1, the thread every parse already
 * runs in, to `ceiling`.
 *
 * ⛔ **A kind with no finished parse is priced at nothing.** Inventing a cost would buy threads on
 * evidence this run has not seen, and guessing nothing at worst leaves the width where it is until
 * the run has parsed one.
 *
 * @param remaining - Bytes still to parse, by kind
 * @param observed - What the parses finished so far cost, by kind
 * @param ceiling - The most threads the pool may run
 * @returns The width
 */
export function affordableWidth(remaining: ParseBytes, observed: ParseCosts, ceiling: number): number {
  let serialMs = 0;
  for (const kind of DOCUMENT_PARSER_KINDS) {
    const { bytes, ms } = observed[kind];
    if (bytes > 0) serialMs += remaining[kind] * (ms / bytes);
  }
  return Math.max(1, Math.min(ceiling, Math.floor(serialMs / PARSE_MS_PER_WORKER)));
}
