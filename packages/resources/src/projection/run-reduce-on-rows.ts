/** `runReduceOnRows`: one of an adopter's reduces on rows, set up as config sets it up, for a test of the adopter's. */

import { packRows } from '../modules/reduce-rows.js';
import { runReduce } from '../modules/run-reduce.js';
import { withParseDispatcher } from '../parse-dispatcher.js';
import { REDUCE_CAPS } from '../parse-limits.js';

import { runRootOf } from './identity.js';
import { filesOfModules, reduceLoader } from './map-loading.js';
import { failedWith, gave, namedInConfig, type RunResult, type SqlRows, unusable } from './named-in-config.js';

interface ReduceOnRows {
  readonly config: URL;
  readonly reduce: string;
  /** The rows of every list the reduce asks for, in any order. */
  readonly rows: SqlRows;
}

/** The one root of these rows, which nobody is told. */
const ROOT = '';

/** What is wrong with the lists a test gives, against those the module asks for, or with a row that names a root. */
function rowsProblem(name: string, asked: readonly string[], rows: SqlRows): string | undefined {
  const missing = asked.find((list) => !Object.hasOwn(rows, list));
  if (missing !== undefined) return `The reduce \`${name}\` asks for the rows \`${missing}\`, and the test gives none.`;
  const more = Object.keys(rows).find((list) => !asked.includes(list));
  if (more !== undefined) return `The reduce \`${name}\` does not ask for the rows \`${more}\`: it asks for ${asked.join(', ')}.`;
  for (const [list, given] of Object.entries(rows)) {
    const at = given.findIndex((row) => Object.hasOwn(row, 'root'));
    if (at !== -1) return `\`${list}[${String(at)}]\` has a \`root\`. Leave it out: the rows are those of one root.`;
  }
  return undefined;
}

/**
 * Runs one reduce on `rows`, with the module and the parameters that `config`, the adopter's config file, gives it. Its
 * statements are not run. It withholds nothing: test with made-up tokens.
 *
 * @throws When the config file cannot be read, or git does not say what the repository holds
 */
export async function runReduceOnRows({ config, reduce: name, rows }: ReduceOnRows): Promise<RunResult> {
  const inConfig = await namedInConfig(config, 'reduces', name);
  if (!inConfig.ok) return unusable(inConfig.message);
  const { configs: reduces, configDir } = inConfig;
  return withParseDispatcher(async ({ moduleJob: runJob }) => {
    const answer = await reduceLoader({ reduces, configDir, around: filesOfModules(() => ({ root: runRootOf(configDir), isCrawled: false }), () => 'look'), runJob })(name);
    if (!answer.ok) return unusable(answer.refusal.message, answer.refusal.printed);
    const { reduce } = answer.reached;
    const problem = rowsProblem(name, Object.keys(reduce.rows), rows);
    if (problem !== undefined) return unusable(problem);
    const packed = packRows(reduce.rows, [ROOT], (list) => rows[list] ?? [], REDUCE_CAPS);
    if (!packed.ok) return failedWith({ ...packed.failure, printed: [] });
    const given = packed.byRoot.get(ROOT);
    if (given === undefined) throw new Error('The rows were packed for no root.');
    const outcome = await runReduce(runJob, reduce, given, REDUCE_CAPS, { keepPrinted: true });
    return outcome.state === 'rows' ? gave(outcome.rows, outcome.printed) : failedWith(outcome);
  }, { policy: { size: 1 } });
}
