/** What `runCheckOnFiles` says of a run of one check: how it ended, and what is told of it. */

import { nearMissesOf, type Printed, type SqlRow } from '@vibe-agent-toolkit/resources';

import { EXAMINED_NOTHING_CODE, nearMissWarning, type runOutcome } from '../commands/resources/check.js';

import { errorMessageOf, refusalCodeOf } from './command-refusal.js';

export interface CheckResult extends Printed {
  /** `broken` when the check gave no answer, whatever `rows` hold. */
  readonly outcome: 'passed' | 'failed' | 'broken';
  /** What its SQL selected: nothing, for most that are `broken`. */
  readonly rows: readonly SqlRow[];
  /** Every other finding: a file no map could read, or why the check is `broken`. A warning leaves it `passed`. */
  readonly findings: readonly { readonly severity: 'error' | 'warning'; readonly code: string; readonly path: string | null; readonly message: string }[];
  readonly examined: number | null;
}

type Outcome = Pick<Awaited<ReturnType<typeof runOutcome>>, 'issues' | 'costs'>;

const OF_GLOBS: ReadonlySet<string> = new Set(['MAP_GLOB_INERT', 'MAP_GLOB_KIND_MISMATCH', 'DATA_INCLUDE_GLOB_INERT']);

/** What a run says beside what it says of the files a glob matches: the globs were written for the whole project, not for a few of its files. */
const ofTheseFiles = ({ issues, costs }: Outcome): Outcome => ({ costs, issues: issues.filter(({ code }) => !OF_GLOBS.has(code)) });

/** The findings a caller is told: not the check's own rows. */
function told({ issues }: Outcome, check: string): CheckResult['findings'] {
  return issues.flatMap(({ code, severity, message, location, reason }) => {
    if (code === `CUSTOM:${check}` || (severity !== 'error' && severity !== 'warning')) return [];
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
export function checkResultOf(ran: Outcome, check: string, { rows, printed }: Pick<CheckResult, 'rows' | 'printed'>): CheckResult {
  const outcome = ofTheseFiles(ran);
  const [cost] = outcome.costs;
  // Said only where the check reads `data`, so its SQL may have found nothing for this alone.
  const inert = ran.issues.filter(({ code }) => code === 'DATA_INCLUDE_GLOB_INERT').map(({ message }) => message);
  const misspelt = cost?.nearMisses === undefined ? [] : [nearMissWarning(check, nearMissesOf(cost.nearMisses))];
  return { outcome: outcomeOf(outcome), rows, findings: told(outcome, check), examined: cost?.examined ?? null, printed: [...printed, ...inert, ...misspelt] };
}

/** What a run that a mistake in config ended says; any other error is thrown on. */
export function brokenByConfig(error: unknown, printed: readonly string[]): CheckResult {
  if (refusalCodeOf(error) !== 'CONFIG_INVALID') throw error;
  return { outcome: 'broken', rows: [], findings: [{ severity: 'error', code: 'CONFIG_INVALID', path: null, message: errorMessageOf(error) }], examined: null, printed };
}
