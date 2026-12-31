/**
 * `@vibe-agent-toolkit/cli/testing`: `runCheckOnFiles`, one of an adopter's checks over a few files, for a test of the
 * adopter's. It is the run `vat resources check --check <name>` makes, over a repository that holds only those files.
 */

import { fileURLToPath } from 'node:url';

import { checkStatements, parseConfigFile, type ProjectConfig, reachOf, type ResourceCheck, type SqlRow, withoutDiskCaches } from '@vibe-agent-toolkit/resources';
import { appendAll, forEachInOrder } from '@vibe-agent-toolkit/utils';
import { runGit } from '@vibe-agent-toolkit/utils/git';
import { withTempDir, writeFileUnder } from '@vibe-agent-toolkit/utils/io';
import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';

import { runOutcome } from './commands/resources/check.js';
import { brokenByConfig, checkResultOf, type CheckResult } from './utils/check-result.js';
import { CommandRefusalError } from './utils/command-refusal.js';
import { withGivenConfig } from './utils/config-loader.js';
import { blocksRead } from './utils/projection-query.js';

export type { CheckResult } from './utils/check-result.js';

type Files = Readonly<Record<string, string>>;

const PREFIX = 'vat-check-on-files-';
const noop = (): void => undefined;
const SILENT = { info: noop, warn: noop, error: noop, debug: noop };

/** Throws for a path that not every machine's repository can hold as it is written. */
function requirePlainPaths(paths: readonly string[]): void {
  const spelled = new Map<string, string>();
  const keyOf = (path: string): string => path.normalize('NFC').toLowerCase();
  const files = new Set(paths.map(keyOf));
  for (const path of paths) {
    const segments = toForwardSlashAnyPlatform(path).split('/');
    if (/^[a-z]:/iu.test(path) || /[\\\0]/u.test(path) || segments.some((segment) => ['', '.', '..', '.git'].includes(segment.toLowerCase()))) {
      throw new TypeError(`${JSON.stringify(path)} is not a path of a file in a repository: give one relative to its root, with forward slashes, outside \`.git\`.`);
    }
    for (const end of segments.keys()) {
      const here = segments.slice(0, end + 1).join('/');
      const other = spelled.get(keyOf(here)) ?? here;
      if (other !== here) throw new TypeError(`${JSON.stringify(path)} differs from ${JSON.stringify(other)} only by case or by how an accent is written, and not every machine keeps both.`);
      if (here !== path && files.has(keyOf(here))) throw new TypeError(`${JSON.stringify(path)} is under ${JSON.stringify(here)}, which is a file too.`);
      spelled.set(keyOf(here), here);
    }
  }
}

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

/** `config` with each `extractors` block that `check` does not read as a tree without a file for it may have it: a block says which files the whole project has. */
function forAFewFiles(config: ProjectConfig, check: ResourceCheck): ProjectConfig {
  const { data, ts } = config.resources?.extractors ?? {};
  if (data === undefined && ts === undefined) return config;
  const read = new Set(blocksRead(reachOf(checkStatements(check), config.resources ?? {}).statements));
  const extractors = {
    ...(data && { data: read.has('data') ? data : { ...data, allowEmpty: true as const } }),
    ...(ts && { ts: read.has('ts') ? ts : { ...ts, allowEmpty: true as const } }),
  };
  return { ...config, resources: { ...config.resources, extractors } };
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
