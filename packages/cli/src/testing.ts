/**
 * `@vibe-agent-toolkit/cli/testing`: `runCheckOnFiles`, one of an adopter's checks over a few files, for a test of the
 * adopter's. It is the run `vat resources check --check <name>` makes, over a repository that holds only those files.
 */

import { fileURLToPath } from 'node:url';

import { parseConfigFile, type ProjectConfig, type SqlRow, withoutDiskCaches } from '@vibe-agent-toolkit/resources';
import { appendAll, forEachInOrder } from '@vibe-agent-toolkit/utils';
import { runGit } from '@vibe-agent-toolkit/utils/git';
import { withTempDir, writeFileUnder } from '@vibe-agent-toolkit/utils/io';

import { runOutcome } from './commands/resources/check.js';
import { brokenByConfig, checkResultOf, type CheckResult } from './utils/check-result.js';
import { CommandRefusalError } from './utils/command-refusal.js';
import { withGivenConfig } from './utils/config-loader.js';
import { forAFewFiles, requirePlainPaths } from './utils/few-files.js';

export type { CheckResult } from './utils/check-result.js';

type Files = Readonly<Record<string, string>>;

const PREFIX = 'vat-check-on-files-';
const noop = (): void => undefined;
const SILENT = { info: noop, warn: noop, error: noop, debug: noop };

function git(root: string, args: readonly string[]): void {
  const { status, stderr, error } = runGit(args, { cwd: root });
  if (error !== undefined || status !== 0) throw new Error(`git ${String(args[0])} failed in ${root}: ${error?.message ?? stderr}`, { cause: error });
}

/** Makes `root` a repository of `files`, their bytes as given whatever the machine's own git settings are. */
async function plant(root: string, files: Files): Promise<void> {
  git(root, ['init', '--quiet', '--template=']);
  git(root, ['config', 'core.autocrlf', 'false']);
  await forEachInOrder(Object.entries(files), ([path, text]) => writeFileUnder(root, path, text, { existing: 'refuse', writing: 'a file of the test' }));
  // Forced: a file a `.gitignore` names is one the caller gave all the same.
  git(root, ['add', '--all', '--force']);
}

async function runOver(root: string, { config }: Parameters<typeof withGivenConfig>[1], name: string): Promise<CheckResult> {
  const printed: string[] = [];
  const checks = config.resources?.checks ?? {};
  let rows: readonly SqlRow[] = [];
  try {
    const outcome = await runOutcome({
      root, checks, only: [name], base: undefined, logger: SILENT, validation: config.resources?.validation, onProgress: undefined, watched: undefined,
      observed: {
        selected: (sql, selected) => { if (sql === checks[name]?.sql) rows = selected.map((row) => ({ ...row }) as SqlRow); },
        printed: (lines) => { appendAll(printed, lines); },
      },
    });
    return checkResultOf(outcome, name, { rows, printed });
  } catch (error) {
    return brokenByConfig(error, printed);
  }
}

/**
 * The check as a run would give it, over a repository that holds only `files`, by path.
 *
 * The repository is a real one, in a temporary folder, removed after. The check, its maps and reduces and their parameters are the
 * ones `config`, the adopter's config file, names; their modules are read where they stand. Nothing is stored, in either cache VAT keeps on disk. What a
 * run withholds of a credential file is withheld here too. A map, or a declared `data` or `ts` block, that the check reads
 * and that gets none of `files` breaks it, unless config says it may be empty. An `include` glob of `data` that meets
 * none is in `printed`, as is a `data` or `ts` that config does not declare and that has no file; a map's glob is not reported.
 *
 * @throws When git gives no answer, or a path is not one a repository can hold. A config file that is missing or wrong is a `broken` result
 */
export async function runCheckOnFiles(options: { readonly config: URL; readonly check: string; readonly files: Files }): Promise<CheckResult> {
  const { check, files } = options;
  requirePlainPaths(Object.keys(files));
  const configPath = fileURLToPath(options.config);
  let config: ProjectConfig;
  try {
    const whole = await parseConfigFile(configPath);
    const checks = whole.resources?.checks ?? {};
    const declared = Object.hasOwn(checks, check) ? checks[check] : undefined;
    if (declared === undefined) throw new CommandRefusalError('CONFIG_INVALID', `resources.checks has no \`${check}\` in ${configPath}.`);
    config = forAFewFiles(whole, declared);
  } catch (error) {
    return brokenByConfig(error, []);
  }
  const given = { config, configPath };
  const { value, leftover } = await withTempDir(PREFIX, async (root) => {
    await plant(root, files);
    return withGivenConfig(root, given, () => withoutDiskCaches(() => runOver(root, given, check)));
  });
  if (leftover !== undefined) throw leftover;
  return value;
}
