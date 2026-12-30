/**
 * The ONE severity vocabulary a VAT finding carries.
 *
 * A lane that wants a fourth level, or a different spelling, changes it here,
 * where every other lane sees the diff.
 *
 * Its own module, and a leaf one, on purpose: `validation-codes.ts` derives
 * `IssueSeverity` (this plus `ignore`) from it and `report.ts` builds the finding
 * envelope on it, so it must import neither.
 */

import { z } from 'zod';

/**
 * The three levels, strongest first. The ORDER is the definition of "stronger":
 * {@link strongerSeverity} and {@link compareSeverity} read it and nothing else
 * does, so a level added here in the wrong position is a wrong comparison
 * everywhere at once — which is the only place a mistake like that can be
 * caught.
 */
export const SEVERITIES = ['error', 'warning', 'info'] as const;

export const SeveritySchema = z.enum(SEVERITIES);

/** A finding's severity: `error` fails a gate, `warning` asks for a look, `info` reports. */
export type Severity = z.infer<typeof SeveritySchema>;

/** A severity, or the `ignore` an issue may carry, which is weaker than every one. */
type RankedSeverity = Severity | 'ignore';

const RANK: Readonly<Record<RankedSeverity, number>> = { error: 0, warning: 1, info: 2, ignore: 3 };

/**
 * Sort order for severities — strongest first, so `findings.sort(compareSeverity)`
 * puts the errors at the top.
 *
 * @param a - One severity
 * @param b - Another
 * @returns Negative when `a` is stronger than `b`, positive when weaker, zero when equal
 */
export function compareSeverity(a: RankedSeverity, b: RankedSeverity): number {
  return RANK[a] - RANK[b];
}

/**
 * The stronger of two severities.
 *
 * It grades upward only: the result is never weaker than either input, so a
 * caller cannot use it to demote a finding.
 *
 * @param a - One severity
 * @param b - Another
 * @returns Whichever of the two is stronger
 */
export function strongerSeverity<S extends RankedSeverity>(a: S, b: S): S {
  return compareSeverity(a, b) <= 0 ? a : b;
}
