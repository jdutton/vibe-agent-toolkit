/**
 * One project opened directly and through a link, over one store: each answers as if it had run first, and a file that
 * holds credentials by either path is given to nothing.
 */

import { readFileSync, rmSync, writeFileSync } from 'node:fs';

import { type ResourceCheck, runRootOf } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, describe, expect, it, vi } from 'vitest';

import { evaluateChangedFilesLens } from '../../src/utils/changed-files-lens.js';
import { filesUnder, storeFilesUnder } from '../helpers/projection-store-probe.js';
import { ask, askAll, checkRun, queryLaneDirs } from '../helpers/query-lane-asks.js';

import { executeCli, getBinPath } from './test-common.js';

const LINKS = symlinkCapability();
const TOKEN = 'made-up-token-73';
const CHECKS: Readonly<Record<string, ResourceCheck>> = { lines: { description: 'lines', sql: "SELECT path FROM raw_t__lines WHERE line = 'never'" } };
const TREE = {
  'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: {
    extractors: { data: { include: ['*.json'] } }, maps: { raw_t: { module: './m.ts', include: ['*.json'] } }, checks: CHECKS,
  } }),
  'm.ts': "import { defineMap } from 'vibe-agent-toolkit/authoring';\nexport default defineMap({ input: { kinds: ['raw'] }, tables: { lines: { line: { type: 'text', max: 1024 } } }, map: ({ text }) => ({ lines: [{ line: text }] }) });\n",
  'config.json': `{"auth":"keys/${TOKEN}.pem"}`,
  'plain.json': '{"a":1}',
};
const ROUTES = ['raw_t__routes', 'data__routes'].map((table) => `SELECT path, state, code FROM ${table} WHERE path IN ('config.json', 'plain.json') ORDER BY path`);
const EVERY_TEXT = ['SELECT * FROM raw_t__lines', 'SELECT * FROM data__nodes', 'SELECT * FROM blob_references'];

const FACTS = (path: string): unknown => ({ path, state: 'facts', code: null });
const READ = [[FACTS('config.json'), FACTS('plain.json')], [FACTS('config.json'), FACTS('plain.json')]];
const WITHHELD = [[{ path: 'config.json', state: 'refused', code: 'MAP_CREDENTIAL_FILE' }, FACTS('plain.json')], [FACTS('plain.json')]];

const dirs = queryLaneDirs();
afterEach(() => { vi.unstubAllEnvs(); });
afterAll(() => { dirs.removeAll(); });

/** A link to `target`, `name` in a fresh folder. */
function linkTo(target: string, name: string, folder = dirs.freshCache()): string {
  const link = safePath.join(folder, name);
  if (LINKS !== null) createSymlink(LINKS, target, link, 'dir');
  return link;
}

/** Where a case's project lies, what each path to it answers, and that link. */
const PLACES: Readonly<Record<string, () => { direct: string; linked: string; answers: { direct: unknown; linked: unknown } }>> = {
  'a plain link to a credentials folder': () => {
    const direct = dirs.plantTree(TREE, '.docker');
    return { direct, linked: linkTo(direct, 'project'), answers: { direct: WITHHELD, linked: WITHHELD } };
  },
  'a link named as a credentials folder': () => {
    const direct = dirs.plantTree(TREE);
    return { direct, linked: linkTo(direct, '.docker'), answers: { direct: READ, linked: WITHHELD } };
  },
  'a linked folder above the project': () => {
    const direct = dirs.plantTree(TREE, 'project');
    return { direct, linked: safePath.join(linkTo(safePath.join(direct, '..'), 'above'), 'project'), answers: { direct: READ, linked: READ } };
  },
  'a link lying inside another repository': () => {
    const direct = dirs.plantTree(TREE);
    return { direct, linked: linkTo(direct, 'sub', dirs.plantTree({ 'README.md': '# Outer\n' })), answers: { direct: READ, linked: READ } };
  },
};

describe.skipIf(LINKS === null)('a project opened directly and through a link, over one store', () => {
  const orders = [['linked', 'direct'], ['direct', 'linked']] as const;
  it.each(Object.keys(PLACES).flatMap((place) => orders.map((order) => ({ place, order, first: order[0] }))))('$place, $first first', async ({ place, order }) => {
    const at = (PLACES[place] as (typeof PLACES)[string])();
    const cache = dirs.freshCache();
    const said: unknown[] = [];
    let mayHold = false;
    for (const by of order) {
      const { rows, findings } = await askAll(at[by], [...ROUTES, ...EVERY_TEXT]);
      const shown: string[] = [];
      const checked = await checkRun(at[by], CHECKS, shown);
      said.push(rows.slice(0, ROUTES.length));
      expect(checked.issues.filter(({ code }) => code === 'RESOURCE_CHECK_BROKEN')).toEqual([]);
      const withheld = at.answers[by] === WITHHELD;
      mayHold ||= !withheld;
      if (withheld) expect(JSON.stringify([rows, findings, checked, shown])).not.toContain(TOKEN);
      // Where the file may be read it is: a withheld token is not a lost one.
      else expect(rows.slice(ROUTES.length).map((table) => JSON.stringify(table).includes(TOKEN))).toEqual([true, true, true]);
      expect(checked.issues.filter(({ code }) => code === 'DATA_CREDENTIAL_FILE_NOT_ROUTED').map(({ location }) => location)).toEqual(withheld ? ['config.json'] : []);
      const files = storeFilesUnder(cache);
      expect(files).toHaveLength(1);
      if (!mayHold) expect(files.some((file) => readFileSync(file).includes(TOKEN))).toBe(false);
    }
    expect(said).toEqual(order.map((by) => at.answers[by]));
  });
});

it.skipIf(LINKS === null)('a second run through the link is served from the store, and withholds as the first', async () => {
  const direct = dirs.plantTree(TREE, '.docker');
  const linked = linkTo(direct, 'project');
  dirs.freshCache();
  const [first, second] = [await askAll(linked, [...ROUTES, ...EVERY_TEXT]), await askAll(linked, [...ROUTES, ...EVERY_TEXT])];
  expect(second.population).toBe('store');
  expect(second.rows).toEqual(first.rows);
  expect(JSON.stringify(second)).not.toContain(TOKEN);
});

it.skipIf(LINKS === null).each([['named as', undefined, '.ssh'], ['to', '.ssh', 'project']])('validate through a link %s a credentials folder stores and says nothing of a listed file\'s text', async (_, folder, name) => {
  const direct = dirs.plantTree({
    'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { include: ['**/*.md'] } }),
    'CLAUDE.md': '# P\n\n@notes.md\n',
    'notes.md': `# ${TOKEN}\n\n@keys/${TOKEN}.md and [gone](./${TOKEN}.md)\n`,
  }, folder);
  const cache = dirs.freshCache();
  const { status, stdout, stderr } = await executeCli(getBinPath(import.meta.url), ['resources', 'validate', linkTo(direct, name)], { cwd: direct, env: { VAT_CACHE_DIR: cache } });
  expect(status, stderr).toBe(0);
  const stored = filesUnder(cache);
  expect(stored.length).toBeGreaterThan(0);
  expect(stored.filter((file) => readFileSync(file).includes(TOKEN))).toEqual([]);
  expect(`${stdout}${stderr}`).not.toContain(TOKEN);
});

/** A project below its repository's top, whose files name one another by absolute path in both spellings. */
function plantNamingItself(): { direct: string; linked: string } {
  const files = {
    'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { collections: { docs: { include: ['docs/*.md'] } }, extractors: { data: { include: ['*.json'] } }, typescript: { configs: ['tsconfig.json'] } } }),
    'docs/b.md': '# B\n', 'docs/c.md': '# C\n', 'src/b.ts': 'export const b = 1;\n', 'src/c.ts': 'export const c = 1;\n',
    'tsconfig.base.json': '{"compilerOptions":{"strict":true}}',
  };
  const direct = dirs.plantTree(Object.fromEntries(Object.entries(files).map(([path, text]) => [`app/${path}`, text])));
  const project = safePath.join(direct, 'app');
  const linked = linkTo(project, 'project');
  const own = {
    'CLAUDE.md': `# P\n\n@${project}/docs/b.md\n@${linked}/docs/c.md\n`,
    'docs/a.md': `# A\n\n[b](${project}/docs/b.md) [c](${linked}/docs/c.md)\n`,
    'src/a.ts': `import { b } from '${project}/src/b.js';\nimport { c } from '${linked}/src/c.js';\nexport const a = b + c;\n`,
    'tsconfig.json': '{"extends":"./tsconfig.base.json","include":["src"]}',
    '.gitignore': 'ignored.md\n', 'ignored.md': '# Ignored\n',
  };
  for (const [path, text] of Object.entries(own)) writeFileSync(safePath.join(project, path), text);
  return { direct: project, linked };
}

describe.skipIf(LINKS === null)('what a project is told when its root is a link', () => {
  const relations = [
    'resource_realizations', 'edges', 'edge_resolutions', 'claude_context_chains', 'claude_context_loads', 'git_content',
    'ts_imports', 'ts_import_targets', 'tsconfig_configs', 'tsconfig_files',
  ];

  it.each(['direct', 'linked'] as const)('is every row the project opened directly has, also where a file names another by absolute path: %s first', async (first) => {
    const places = plantNamingItself();
    dirs.freshCache();
    const every = relations.map((relation) => `SELECT * FROM ${relation}`);
    const one = await askAll(places[first], every);
    const other = await askAll(places[first === 'direct' ? 'linked' : 'direct'], every);
    expect(other.population).toBe('store');
    expect(other.rows).toEqual(one.rows);
    expect(one.rows.map((rows, at) => [relations[at], (rows as unknown[]).length]).filter(([, count]) => count === 0)).toEqual([]);
  });

  it('is what changed since a commit, in the repository its real path lies in', () => {
    const { direct, linked } = plantNamingItself();
    const changed = evaluateChangedFilesLens(runRootOf(direct), 'HEAD');
    expect(changed).toMatchObject({ rows: { changedFiles: expect.arrayContaining([expect.objectContaining({ path: 'docs/a.md' })]) } });
    expect(evaluateChangedFilesLens(runRootOf(linked), 'HEAD')).toEqual(changed);
  });

  it('names the path typed, though the stored row holds the real one', async () => {
    const direct = dirs.plantTree(TREE);
    const linked = linkTo(direct, 'project');
    expect((await ask(linked, 'SELECT path FROM roots')).rows).toEqual([{ path: direct }]);
    // One git stopped answering for, and one that never was a repository.
    rmSync(safePath.join(direct, '.git'), { recursive: true });
    const bare = dirs.freshCache();
    for (const [real, link] of [[direct, linked], [bare, linkTo(bare, 'bare')]] as const) {
      const warnings: string[] = [];
      const refused = await ask(link, 'SELECT * FROM git_content', warnings).then(() => 'answered', String);
      expect(refused).toContain(`"${link}"`);
      expect(evaluateChangedFilesLens(runRootOf(link), 'HEAD')).toMatchObject({ refused: expect.stringContaining(`"${link}"`) });
      expect([refused, ...warnings].join('\n')).not.toContain(real);
    }
  });
});

describe.skipIf(LINKS === null)('a folder reached by --cwd', () => {
  it.each([['no path argument', []], ['a relative one', ['src']]])('is the folder a link leads to, its project with it, and on Windows the link itself, for a command with %s', async (_, argument) => {
    const project = dirs.plantTree({
      'src/a.md': '# A\n',
      'src/src/b.md': '# B\n',
      'vibe-agent-toolkit.config.yaml': JSON.stringify({ resources: { include: ['**/*.md'], checks: { none: { description: 'none', sql: 'SELECT path FROM resource_realizations' } } } }),
    });
    const real = safePath.join(project, 'src');
    // The link lies where no project is: judged by its own name, the check would find none and pass.
    const link = linkTo(real, 'sub');
    const checked = async (cwd: string): Promise<unknown> => {
      const { status, stdout } = await executeCli(getBinPath(import.meta.url), ['--cwd', cwd, 'resources', 'check', ...argument], { cwd: safePath.join(link, '..'), env: { VAT_CACHE_DIR: dirs.freshCache() } });
      return { status, said: stdout.replaceAll(/(?:duration|population)(?:Ms|Secs): \S+/g, '') };
    };
    const direct = await checked(real);
    expect(direct).toMatchObject({ status: 1 });
    // Windows' current folder keeps the link's name, so the project is looked for where the link lies.
    const through = process.platform === 'win32' ? { status: 0, said: expect.stringContaining(`root: ${link}`) } : direct;
    expect(await checked(link)).toEqual(through);
  });
});
