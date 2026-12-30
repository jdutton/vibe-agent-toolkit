/** What `runCheckOnFiles` says of a run of one check: how it ended, and what is told of it. */

import { nearMissesOf, type Printed, type SqlRow } from '@vibe-agent-toolkit/resources';

import { EXAMINED_NOTHING_CODE, nearMissWarning, type runOutcome } from '../commands/resources/check.js';

import { errorMessageOf, refusalCodeOf } from './command-refusal.js';

export interface CheckResult extends Printed {
  /** `broken` when the check gave no answer, whatever `rows` hold. */
  readonly outcome: 'passed' | 'failed' | 'broken';
  /** What its SQL selected. */
  readonly rows: readonly SqlRow[];
  /** Every other finding: a file no map could read, or why the check is `broken`. A warning leaves it `passed`. */
  readonly findings: readonly { readonly severity: 'error' | 'warning'; readonly code: string; readonly path: string | null; readonly message: string }[];
  readonly examined: number | null;
}

type Outcome = Pick<Awaited<ReturnType<typeof runOutcome>>, 'issues' | 'costs'>;

/** The findings a caller is told: not the check's own rows, nor an `unmapped` glob, which speaks of the whole project. */
function told({ issues }: Outcome, check: string): CheckResult['findings'] {
  return issues.flatMap(({ code, severity, message, location, field, reason }) => {
    if (code === `CUSTOM:${check}` || field === 'resources.unmapped' || (severity !== 'error' && severity !== 'warning')) return [];
    const refusal = reason !== undefined && 'refusal' in reason ? reason.refusal : code;
    return [{ severity, code: refusal, path: location ?? null, message }];
  });
}

/** The codes that say a check gave no answer, of one check or of the whole run. */
const NO_ANSWER: ReadonlySet<string> = new Set(['RESOURCE_CHECK_BROKEN', EXAMINED_NOTHING_CODE]);

function outcomeOf({ issues }: Outcome): CheckResult['outcome'] {
  if (issues.some(({ code }) => NO_ANSWER.has(code))) return 'broken';
  return issues.some(({ severity }) => severity === 'error') ? 'failed' : 'passed';
}

/** What a finished run says of `check`, the one check it ran. */
export function checkResultOf(outcome: Outcome, check: string, { rows, printed }: Pick<CheckResult, 'rows' | 'printed'>): CheckResult {
  const [cost] = outcome.costs;
  const misspelt = cost?.nearMisses === undefined ? [] : [nearMissWarning(check, nearMissesOf(cost.nearMisses))];
  return { outcome: outcomeOf(outcome), rows, findings: told(outcome, check), examined: cost?.examined ?? null, printed: [...printed, ...misspelt] };
}

/** What a run that a mistake in config ended says; any other error is thrown on. */
export function brokenByConfig(error: unknown, printed: readonly string[]): CheckResult {
  if (refusalCodeOf(error) !== 'CONFIG_INVALID') throw error;
  return { outcome: 'broken', rows: [], findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: errorMessageOf(error) }], examined: null, printed };
}
