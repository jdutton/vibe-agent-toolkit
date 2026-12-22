/**
 * Every git process a shipped package starts is counted as `git.calls`.
 *
 * Git is reached through `@vibe-validate/git`, and of what it exports two calls
 * start git: `executeGitCommand` and `getGitTreeSnapshot`. Utils' git primitives
 * (`io/git/primitives.ts`) are the one module that imports them, and count each
 * spawn there; every other route (`runGit`, a snapshot, the object reader, `getToolVersion('git')`)
 * goes through a primitive, so it is counted once; a count at the outer call would count it twice.
 *
 * So every module in a shipped package that imports `@vibe-validate/git`, by
 * any spelling (an alias, a namespace, a re-export, a dynamic import), is held
 * here in exactly one of two lists: a counted spawn site, or a module listed
 * with exactly the names it imports, none of which starts git. A new importer
 * fails until it is listed; a listed module that no longer imports fails until
 * it is delisted. A namespace or dynamic import cannot be told apart from a
 * spawn, so it must be a counted spawn site.
 *
 * Out of scope: private packages (the lab, dev-tools, the test agents) and test
 * helpers, which never run in an adopter's process.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { packageSources } from '../src/package-sources.js';

/** The package every git spawn goes through. */
const GIT_PACKAGE = '@vibe-validate/git';

/** The names it exports that start git. */
const SPAWNING_NAMES: ReadonlySet<string> = new Set(['executeGitCommand', 'getGitTreeSnapshot']);

/** What an import that names no binding imports: a namespace, a re-export of everything, a dynamic import. */
const WHOLE_MODULE = '*';

/** The modules that start git, each counting it. */
const GIT_SPAWN_SITES = ['packages/utils/src/io/git/primitives.ts'];

/** Modules that import the package without starting git, with exactly the names they import. */
const NON_SPAWNING_IMPORTERS: Readonly<Record<string, readonly string[]>> = {};

/** The count each spawn must be preceded by in its function: one named spawn (`countWork` refuses `git.calls`). */
const GIT_COUNT = 'countGitSpawn(';

/** A spawn of git that does not go through the package: utils' hardened spawn at place git. */
const HARDENED_GIT_SPAWN = "spawnHardenedAt('git'";

const REPO_ROOT = resolveFromImportMeta(import.meta.url, '..', '..', '..');

/** The quotes a module specifier may sit in. */
const QUOTES = ["'", '"'];

/**
 * The names one import or export clause takes from the package, by their
 * exported spelling: `{ a as b }` takes `a`.
 *
 * @param clause - The text between `import`/`export` and `from`, whitespace collapsed
 * @returns The exported names, or {@link WHOLE_MODULE}
 */
function namesOfClause(clause: string): string[] {
  const open = clause.indexOf('{');
  const close = clause.indexOf('}');
  if (open === -1 || close < open) return [WHOLE_MODULE];
  const named = clause
    .slice(open + 1, close)
    .split(',')
    .map((part) => (part.trim().startsWith('type ') ? part.trim().slice('type '.length) : part.trim()))
    .map((part) => part.split(' as ')[0]?.trim() ?? '')
    .filter((name) => name !== '');
  // A default binding beside the braces is the module's default export.
  const before = clause.slice(0, open).trim();
  return before === '' || before === 'type' ? named : [...named, 'default'];
}

/**
 * Whether `text` ends with the keyword `word`, standing alone after one of `boundaries`.
 *
 * @param text - Collapsed source
 * @param word - The keyword
 * @param boundaries - What may stand just before it
 * @returns Whether it does
 */
function endsWithKeyword(text: string, word: string, boundaries: readonly string[]): boolean {
  return text === word || boundaries.some((boundary) => text.endsWith(`${boundary}${word}`));
}

/**
 * What the code just before one quoted specifier of the package takes from it.
 *
 * @param head - The collapsed source up to the specifier's opening quote
 * @returns The names, or `null` when the specifier is not an import (a string in code)
 */
function namesBefore(head: string): string[] | null {
  const text = head.trimEnd();
  // A dynamic import or require, or a side-effect import: the whole module.
  if (text.endsWith('import(') || text.endsWith('require(') || endsWithKeyword(text, 'import', [' ', ';', '}'])) {
    return [WHOLE_MODULE];
  }
  if (!endsWithKeyword(text, 'from', [' ', '}', '*'])) return null;
  const clauseEnd = text.length - 'from'.length;
  const keyword = Math.max(text.lastIndexOf('import ', clauseEnd), text.lastIndexOf('export ', clauseEnd));
  if (keyword === -1) return null;
  return namesOfClause(text.slice(keyword + 'import '.length, clauseEnd).trim());
}

/**
 * Where each quoted specifier of the package, or of a subpath of it, opens.
 *
 * @param text - Collapsed source
 * @returns The index of each opening quote
 */
function specifierStarts(text: string): number[] {
  const starts: number[] = [];
  for (const quote of QUOTES) {
    const opening = `${quote}${GIT_PACKAGE}`;
    for (let at = text.indexOf(opening); at !== -1; at = text.indexOf(opening, at + 1)) {
      const after = text.charAt(at + opening.length);
      if (after === quote || after === '/') starts.push(at);
    }
  }
  return starts;
}

/**
 * Every name a source takes from the package (or a subpath of it), sorted, or
 * `null` when it does not import it.
 *
 * @param source - One module's text
 * @returns The names, or `null`
 */
function gitPackageImports(source: string): string[] | null {
  const text = source.replaceAll(/\s+/gu, ' ').replaceAll('{ ', '{');
  const names = new Set<string>();
  for (const at of specifierStarts(text)) {
    for (const name of namesBefore(text.slice(0, at)) ?? []) names.add(name);
  }
  return names.size === 0 ? null : [...names].sort((a, b) => a.localeCompare(b));
}

/**
 * @param file - A repo-relative source path under `packages/<dir>/src/`
 * @returns Whether its package is published
 */
function isShipped(file: string): boolean {
  const dir = /^packages\/([^/]+)\//u.exec(file)?.[1] ?? '';
  const manifest = JSON.parse(readFileSync(safePath.join(REPO_ROOT, 'packages', dir, 'package.json'), 'utf-8')) as {
    private?: boolean;
  };
  return manifest.private !== true;
}

/** @returns Whether the file is a test helper that ships beside runtime code */
function isTestHelper(file: string): boolean {
  return file.includes('/src/testing/') || file.endsWith('/src/testing.ts') || file.includes('test-helpers');
}

/**
 * The call spellings, in one source, of the package's names that start git: the local name of a
 * named import (`{ a as b }` calls `b(`), or a namespace member (`* as git` calls `git.a(`).
 *
 * @param source - One module's text
 * @returns Each spelling up to and including its opening parenthesis
 */
function spawnCallSpellings(source: string): string[] {
  const text = source.replaceAll(/\s+/gu, ' ').replaceAll('{ ', '{');
  const spellings: string[] = [];
  for (const at of specifierStarts(text)) {
    const head = text.slice(0, at).trimEnd();
    const keyword = Math.max(head.lastIndexOf('import '), head.lastIndexOf('export '));
    const clause = head.slice(keyword + 'import '.length, head.length - 'from'.length).trim();
    const namespace = /^\* as (\w+)$/u.exec(clause)?.[1];
    if (namespace !== undefined) {
      spellings.push(...[...SPAWNING_NAMES].map((name) => `${namespace}.${name}(`));
      continue;
    }
    const open = clause.indexOf('{');
    const close = clause.indexOf('}');
    if (open === -1 || close < open) continue;
    for (const part of clause.slice(open + 1, close).split(',')) {
      const [exported, local] = part.trim().split(' as ').map((name) => name.trim());
      if (exported !== undefined && SPAWNING_NAMES.has(exported)) spellings.push(`${local ?? exported}(`);
    }
  }
  return spellings;
}

/**
 * Every git spawn in one source that its function does not count before it: neither a direct
 * {@link GIT_COUNT} nor a call to a function of the same module whose body makes one, between the
 * function's start and the spawn. A spawn outside any function is never counted.
 *
 * @param source - One module's text
 * @returns The spawns found, and the spelling of each uncounted one
 */
function gitSpawnCounts(source: string): { spawns: number; uncounted: string[] } {
  const starts = [...source.matchAll(/function (\w+)[<(]/gu)].map((match) => ({ name: match[1] ?? '', at: match.index }));
  const bodyOf = (index: number): string => source.slice(starts[index]?.at ?? 0, starts[index + 1]?.at ?? source.length);
  const counters = starts.filter((_, index) => bodyOf(index).includes(GIT_COUNT)).map(({ name }) => `${name}(`);
  const counts = [GIT_COUNT, ...counters];
  let spawns = 0;
  const uncounted: string[] = [];
  for (const spelling of [...spawnCallSpellings(source), HARDENED_GIT_SPAWN]) {
    for (let at = source.indexOf(spelling); at !== -1; at = source.indexOf(spelling, at + 1)) {
      if (/[\w.]/u.test(source.charAt(at - 1)) && !spelling.includes('.')) continue;
      spawns += 1;
      const fn = starts.findLastIndex((start) => start.at < at);
      const before = fn === -1 ? '' : source.slice(starts[fn]?.at ?? 0, at);
      const opener = `function ${starts[fn]?.name ?? ''}(`;
      if (!counts.some((count) => before.replace(opener, '').includes(count))) uncounted.push(spelling);
    }
  }
  return { spawns, uncounted };
}

/** @returns Whether any of `names` may start git */
function maySpawn(names: readonly string[]): boolean {
  return names.some((name) => name === WHOLE_MODULE || SPAWNING_NAMES.has(name));
}

describe('what a module takes from the git package', () => {
  it.each([
    ["import { executeGitCommand } from '@vibe-validate/git';", ['executeGitCommand']],
    ["import { executeGitCommand as run, GIT_MODE_SYMLINK } from '@vibe-validate/git';", ['executeGitCommand', 'GIT_MODE_SYMLINK']],
    ["import {\n  getGitTreeSnapshot as snap,\n} from \"@vibe-validate/git\";", ['getGitTreeSnapshot']],
    ["import * as git from '@vibe-validate/git';", ['*']],
    ["export { executeGitCommand as run } from '@vibe-validate/git';", ['executeGitCommand']],
    ["export * from '@vibe-validate/git';", ['*']],
    ["const git = await import('@vibe-validate/git');", ['*']],
    ["import type { GitRunOptions } from '@vibe-validate/git';", ['GitRunOptions']],
    ["import { executeGitCommand } from '@vibe-validate/git-other';", null],
    ["import { executeGitCommand } from '@vibe-validate/git/dist/run.js';", ['executeGitCommand']],
    ["import { getGitTreeSnapshot } from '@vibe-validate/git' // the snapshot\nconst x = 1;", ['getGitTreeSnapshot']],
    ["import { getGitTreeSnapshot } from '@vibe-validate/git'; // the snapshot", ['getGitTreeSnapshot']],
    ["import '@vibe-validate/git';", ['*']],
  ] as const)('%s', (source, expected) => {
    expect(gitPackageImports(source)).toEqual(expected);
  });
});

describe('which git spawns a module counts', () => {
  const imports = "import { executeGitCommand as run, getGitTreeSnapshot } from '@vibe-validate/git';\n";
  const helper = "function countIt(s) {\n  countGitSpawn(s);\n}\n";
  it.each([
    ['a counted named spawn', `${imports}export function a() {\n  countGitSpawn({ via: 'runGit' });\n  return run([]);\n}`, 1, []],
    ['a spawn counted through a helper', `${imports}${helper}export function a() {\n  countIt('x');\n  return getGitTreeSnapshot({});\n}`, 1, []],
    ['a spawn handed to a generic helper that counts', `${imports}function counted<T>(call: () => T): T {\n  countGitSpawn(s);\n  return call();\n}\nexport function a() {\n  return counted(() => run([]));\n}`, 1, []],
    ['an uncounted spawn', `${imports}${helper}export function a() {\n  return run([]);\n}`, 1, ['run(']],
    ['a count after the spawn', `${imports}export function a() {\n  const r = run([]);\n  countGitSpawn({ via: 'x' });\n  return r;\n}`, 1, ['run(']],
    ['a count in another function', `${imports}export function a() {\n  countGitSpawn({ via: 'x' });\n}\nexport function b() {\n  return run([]);\n}`, 1, ['run(']],
    ['an uncounted hardened spawn', "export function a() {\n  return spawnHardenedAt('git', 'git', []);\n}", 1, ["spawnHardenedAt('git'"]],
    ['a namespace spawn', "import * as git from '@vibe-validate/git';\nexport function a() {\n  return git.executeGitCommand([]);\n}", 1, ['git.executeGitCommand(']],
    ['a mere mention of the bound name', `${imports}export const name = 'getGitTreeSnapshot';`, 0, []],
  ] as const)('%s', (_, source, spawns, uncounted) => {
    expect(gitSpawnCounts(source)).toEqual({ spawns, uncounted });
  });
});

describe('git calls in shipped packages', () => {
  const sources = packageSources();
  const importers = new Map(
    [...sources]
      .filter(([file]) => isShipped(file) && !isTestHelper(file))
      .map(([file, source]) => [file, gitPackageImports(source)] as const)
      .filter((entry): entry is readonly [string, string[]] => entry[1] !== null),
  );

  it('lists every importer once, as a spawn site or a non-spawning module, and nothing else', () => {
    const listed = [...GIT_SPAWN_SITES, ...Object.keys(NON_SPAWNING_IMPORTERS)].sort((a, b) => a.localeCompare(b));
    expect([...importers.keys()].sort((a, b) => a.localeCompare(b))).toEqual(listed);
  });

  it.each(GIT_SPAWN_SITES)('%s may start git, and counts each spawn before it', (file) => {
    expect(maySpawn(importers.get(file) ?? [])).toBe(true);
    const { spawns, uncounted } = gitSpawnCounts(sources.get(file) ?? '');
    expect(uncounted).toEqual([]);
    // One per spawning name it imports, plus the object reader's hardened spawn: none slips past unseen.
    expect(spawns).toBe(SPAWNING_NAMES.size + 1);
  });

  it('lists exactly the importers that may start git as spawn sites, both ways', () => {
    const spawning = [...importers].filter(([, names]) => maySpawn(names)).map(([file]) => file);
    expect(spawning.toSorted((a, b) => a.localeCompare(b))).toEqual(GIT_SPAWN_SITES.toSorted((a, b) => a.localeCompare(b)));
  });

  it('lists exactly the importers that cannot start git, each with exactly its names, both ways', () => {
    const found = Object.fromEntries([...importers].filter(([, names]) => !maySpawn(names)));
    const listed = Object.fromEntries(
      Object.entries(NON_SPAWNING_IMPORTERS).map(([file, names]) => [file, [...names].sort((a, b) => a.localeCompare(b))]),
    );
    expect(found).toEqual(listed);
  });
});
