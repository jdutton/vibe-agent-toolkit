/** What `runCheckOnFiles` settles about a check over a few files with no run: which paths it takes, what config asks of so few, and what would leave the check without rows. */

import { checkStatements, type ProjectConfig, reachOf, relationsNamedBy, type ResourceCheck } from '@vibe-agent-toolkit/resources';
import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils/path';

import { blocksRead } from './projection-query.js';

/** Throws for a path that not every machine's repository can hold as it is written. */
export function requirePlainPaths(paths: readonly string[]): void {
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

/** `config` with each `extractors` block that `check` does not read as a tree without a file for it may have it: a block says which files the whole project has. */
export function forAFewFiles(config: ProjectConfig, check: ResourceCheck): ProjectConfig {
  const { data, ts } = config.resources?.extractors ?? {};
  if (data === undefined && ts === undefined) return config;
  const read = new Set(blocksRead(reachOf(checkStatements(check), config.resources ?? {}).statements));
  const extractors = {
    ...(data && { data: read.has('data') ? data : { ...data, allowEmpty: true as const } }),
    ...(ts && { ts: read.has('ts') ? ts : { ...ts, allowEmpty: true as const } }),
  };
  return { ...config, resources: { ...config.resources, extractors } };
}

/** Holds a row when a config that a script compiles, or that `resources.typescript.configs` names, compiles a file. */
const COMPILED_FILE = 'SELECT 1 FROM ts_program_files LIMIT 1';

/** What a test is told whose files no config compiles: a check of where imports lead passes on them, whatever they import. */
const NOTHING_COMPILED = 'The check reads `ts_import_targets`, which has no rows: no config compiles any of these files.'
  + ' Give a `package.json` with a script that runs `tsc` over a `tsconfig.json` that includes them.';

/**
 * What would leave the statements without rows and the check passed, each with the statement that finds nothing then. A
 * block that config declares is not among them: the run is refused where one routes no file, unless it says that it may be empty.
 */
export function silencesOf(extractors: NonNullable<ProjectConfig['resources']>['extractors'], statements: readonly string[]): readonly { readonly probe: string; readonly said: string }[] {
  // They read `data` too, and what is said of them says what to do.
  if (statements.some((sql) => relationsNamedBy(sql, ['ts_import_targets']).length > 0)) return [{ probe: COMPILED_FILE, said: NOTHING_COMPILED }];
  return blocksRead(statements).filter((block) => extractors?.[block] === undefined).map((block) => ({
    probe: `SELECT 1 FROM ${block}__routes LIMIT 1`,
    said: `The check reads the rows of \`${block}\`, and none of these files is one that has them: is a path misspelt?${block === 'data' ? ' Beyond the defaults, such as `package.json`, a file has them only where `resources.extractors.data` names it.' : ''}`,
  }));
}
