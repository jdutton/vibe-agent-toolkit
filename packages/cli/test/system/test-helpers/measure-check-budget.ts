/**
 * The bound a killed `vat resources check` case runs under, DERIVED from what this machine costs
 * right now — never a literal.
 *
 * 🪤 **The bound cannot be a literal, and a literal is what shipped.** The budget is time WITHOUT
 * progress, and the population is ONE unit — so a bound that does not clear the population kills
 * the run before any rule exists, and a case asserting the RULE's name has nothing to assert on. A
 * flat 2 s cleared it on an idle machine and did not clear it inside the full system suite: one CI
 * run reported `expected 2 to be 1`, and the same file passed 7/7 in isolation minutes later. That
 * is a test whose premise silently acquired a second requirement — that a population fit inside a
 * hardcoded number of seconds — and the machine decides whether it holds.
 *
 * 🪤 **Measure beside each killed case, never once per file.** The load a sibling suite puts on
 * the machine is not constant across a file: a probe taken on a quiet box sized a bound that a busy
 * one then blew during the population.
 *
 * 🪤 **A budget is not always the only clock.** VAT ends some work by itself: a module that never
 * finishes loading is stopped at a limit that does not move with the machine, while the budget does,
 * so on a slow enough machine the limit ends the run first and the budget's kill never comes. A
 * caller says which limit that is, or that there is none.
 */

import { DEFAULT_PARSE_LIMITS, type ParseLimits } from '@vibe-agent-toolkit/resources';

/**
 * The floor under the killed cases' bound. Small, so the suite does not pay for it on an idle
 * machine.
 */
const BUDGET_FLOOR_SECONDS = 2;

/** How many measured baselines of headroom the bound gets over the population. */
const BUDGET_BASELINE_HEADROOM = 3;

/** The part of a rival limit a budget may take: it lands well before the limit, however late its kill. */
const RIVAL_SHARE = 1 / 2;

/** The limit of VAT's own that ends what a case's run is killed in, or `undefined` where only the budget does. */
export type RivalLimit = keyof Pick<ParseLimits, 'timeMs'> | undefined;

/** What this machine costs RIGHT NOW, and the bound derived from it. */
export interface MeasuredBudget {
  /** A real run of the same verb over the same tree, in-process and complete. */
  baselineMs: number;
  /** The bound a killed case runs under, in seconds — derived, never a literal. */
  budgetSeconds: number;
}

/**
 * The bound a baseline gives: its headroom, held well below a rival limit.
 *
 * @param baselineMs - What one complete run cost
 * @param rival - What else would end the work the run is killed in
 * @returns The bound, in seconds
 * @throws When no bound both clears the baseline and lands before the rival: the machine is too slow for the case
 */
export function budgetFor(baselineMs: number, rival: RivalLimit): number {
  const wanted = Math.max(BUDGET_FLOOR_SECONDS, Math.ceil((baselineMs / 1000) * BUDGET_BASELINE_HEADROOM));
  if (rival === undefined) return wanted;
  const most = (DEFAULT_PARSE_LIMITS[rival] * RIVAL_SHARE) / 1000;
  if (baselineMs / 1000 >= most) {
    throw new Error(`this machine is too slow for this case: one complete run took ${String(baselineMs)} ms, and a budget that clears it would not land well before VAT's own ${rival} limit of ${String(DEFAULT_PARSE_LIMITS[rival])} ms (at most ${String(most)} s)`);
  }
  return Math.min(wanted, most);
}

/**
 * Probe the machine and derive the bound from what it measured.
 *
 * @param probe - Runs one complete, cheap `vat resources check --budget 0` over the case's own
 *   tree (spawn, population and one cheap statement) and returns its wall time in milliseconds
 * @param rival - What else would end the work the run is killed in
 * @returns The baseline and the bound
 */
export function measureBudget(probe: () => number, rival: RivalLimit): MeasuredBudget {
  const baselineMs = probe();
  return { baselineMs, budgetSeconds: budgetFor(baselineMs, rival) };
}
