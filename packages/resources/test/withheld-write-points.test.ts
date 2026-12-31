/**
 * What files a text asks the decision that came with it: the parse cache and both write points of the
 * store refuse a file on the credentials list by its key, and the decision is the router's, taken for
 * the place the file has by either spelling of the root. `withheld-text.test.ts` holds what the lanes
 * make of such a file; this one holds what stops a lane that forgot.
 *
 * Every secret here is made up.
 */

import { copyFileSync, readdirSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import type { GitMembers } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, mkdirSyncReal, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { contentKeyParts, isWithheldKey, keyContent, readContentWithKey } from '../src/content-key.js';
import { parseMarkdownContent } from '../src/link-parser.js';
import { ParseCache, persistFromWorker } from '../src/parse-cache.js';
import { isParseLimitError } from '../src/parse-limits.js';
import { storableBlobFacts } from '../src/projection/blob-population.js';
import { buildClaudeContextPopulation } from '../src/projection/claude-context-population.js';
import { type ColumnRoles, FILE_TEXT, projectionColumnTypes } from '../src/projection/column-kinds.js';
import { placeOfMember } from '../src/projection/crawl-source.js';
import { lookUpPlace, runRootOf } from '../src/projection/identity.js';
import { storedRowSetSpecs } from '../src/projection/map-row-sets.js';
import { createCollectionMimeResolver, decideCopy, decideFile, decideKeyed, decideMarkdown, decidePath, decideResolvedPath, decideUnrecorded, isWithheld, parserKindForPath, wayOffCredentialsList } from '../src/projection/router.js';
import { emptyBlobRows } from '../src/projection/store-hydration.js';
import { assertWholeRowSet, type WholeRowSet } from '../src/projection/store.js';
import { ResourceRegistry } from '../src/resource-registry.js';
import { testContentKey } from '../src/testing.js';

import { crawlInRun, inOwnRun, populateFilesystem } from './helpers/population-run.js';
import { setupTempCorpus } from './helpers/temp-corpus.js';

const TOKEN = 'vatMadeUpToken02';
const LISTED = '/repo/.env.md';
const PLAIN = '/repo/env.md';

describe('a decision', () => {
  it('has a contract parse a listed document and file it as withheld, and any other as what it is', () => {
    expect(decideMarkdown(LISTED)).toEqual({ path: LISTED, parserKind: 'markdown', filedAs: 'withheld' });
    expect(decideMarkdown(PLAIN)).toEqual({ path: PLAIN, parserKind: 'markdown', filedAs: 'markdown' });
    expect(decidePath(LISTED)).toEqual({ path: LISTED, parserKind: 'withheld', filedAs: 'withheld' });
  });

  it('judges a copy by its source, whichever of the two names is listed', () => {
    expect(decideCopy(PLAIN, decideMarkdown(LISTED))).toEqual({ path: PLAIN, parserKind: 'markdown', filedAs: 'withheld' });
    expect(decideCopy(LISTED, decideMarkdown(PLAIN))).toEqual({ path: LISTED, parserKind: 'markdown', filedAs: 'markdown' });
  });

  it('files nothing of a document whose origin nobody recorded', () => {
    expect(isWithheld(decideUnrecorded(PLAIN, 'html'))).toBe(true);
  });

  it('is the key\'s own when a file is read again', () => {
    expect(decideKeyed(PLAIN, testContentKey('withheld', 'x'))).toMatchObject({ parserKind: 'withheld', filedAs: 'withheld' });
  });

  it('names the way off the list that works: a new name, or another folder', () => {
    expect(wayOffCredentialsList(LISTED)).toMatch(/^Rename the file/);
    expect(wayOffCredentialsList('/repo/.ssh/notes.md')).toMatch(/^Move the file/);
  });
});

describe('the parse cache', () => {
  const corpus = setupTempCorpus('vat-withheld-cache-', {});
  const text = `# ${TOKEN}\n`;

  it.each([[LISTED, false], [PLAIN, true]])('a parse of %s is filed: %s', async (path, isFiled) => {
    const cache = new ParseCache({ cacheDir: corpus.root(), enabled: true });
    const keyed = keyContent(text, decideMarkdown(path));
    expect(await persistFromWorker(cache, keyed.key, parseMarkdownContent(text, keyed.byteLength))).toBe(isFiled);
    expect(await cache.get(keyed) !== null).toBe(isFiled);
  });

  it('serves nothing under a withheld key, though an entry lies where it would', async () => {
    const root = corpus.root();
    const cache = new ParseCache({ cacheDir: root, enabled: true });
    const plain = keyContent(text, decideMarkdown(PLAIN));
    await persistFromWorker(cache, plain.key, parseMarkdownContent(text, plain.byteLength));
    const entries = readdirSync(root, { recursive: true, encoding: 'utf-8' }).filter((entry) => entry.endsWith('.json'));
    expect(entries).toHaveLength(1);
    for (const entry of entries) copyFileSync(safePath.join(root, entry), safePath.join(root, entry.replace('markdown.', 'withheld.')));
    const { key } = keyContent(text, decideMarkdown(LISTED));
    expect(await cache.get({ ...plain, key })).toBeNull();
  });
});

/** Every column of a row-set table that holds a file's text: the ones that say so, and a scalar, which is a value of the file. */
const TEXT_TABLES = storedRowSetSpecs().flatMap((spec) => {
  const { instance, key, name, variants } = spec;
  const roles: ColumnRoles = spec.columnRoles;
  return projectionColumnTypes(spec).filter(([column, { kind }]) => kind === 'scalar' || roles[column] === FILE_TEXT)
    .map(([column]) => ({ instance, key, name, column, variant: variants[0] ?? '' }));
});

/** A whole row set of `contentKey`, its rows empty but for one of `key`, which holds `value`. */
function planted(contentKey: string, { instance, key, column, variant }: Omit<(typeof TEXT_TABLES)[number], 'name'>, value: unknown, keepsText = true): [WholeRowSet, ReturnType<typeof storedRowSetSpecs>] {
  const tables = storedRowSetSpecs().filter((spec) => spec.instance === instance);
  const own = { blob: contentKey, variant };
  const head = (isHead: boolean): object[] => (isHead ? [own] : []);
  const rows = Object.fromEntries(tables.map((table) => [table.key, table.key === key ? [{ ...own, [column]: value }] : head(table.head)]));
  return [{ id: { contentKey, instance, variant }, keepsText, rows } as unknown as WholeRowSet, tables];
}

const WITHHELD = testContentKey('withheld', 'env');

/** Whether the write of what an allowlisted variant kept passes, its rows a root, one kept key and `more`. */
function keptOf(variant: 'ini' | 'yarnrc', more: readonly object[], root: object = {}, conditions: readonly object[] = []): void {
  const own = { blob: WITHHELD, variant };
  const key = variant === 'ini' ? 'link-workspace-packages' : 'nodeLinker';
  const node = { ...own, doc: 0, pointer: '', key: null, type: 'object', value: null, lexeme: null, tag: null };
  const nodes = [{ ...node, ordinal: 0, ...root }, { ...node, ordinal: 1, pointer: `/${key}`, key, type: 'string', value: 'pnp' }, ...more.map((row, at) => ({ ...node, ordinal: at + 2, ...row }))];
  const tables = storedRowSetSpecs().filter(({ instance }) => instance === 'data');
  const rows = { dataFiles: [own], dataDocuments: [], dataNodes: nodes, dataConditions: conditions.map((row) => ({ ...own, doc: 0, ...row })) };
  assertWholeRowSet({ id: { contentKey: WITHHELD, instance: 'data', variant }, keepsText: true, rows } as unknown as WholeRowSet, tables);
}

describe('the write point of a row set', () => {
  const text = (column: string): string => (column === 'row' ? JSON.stringify([1, TOKEN]) : TOKEN);

  it('has a text table of every instance to refuse', () => {
    expect(new Set(TEXT_TABLES.map(({ instance }) => instance))).toEqual(new Set(storedRowSetSpecs().map(({ instance }) => instance)));
  });

  it.each(TEXT_TABLES)('refuses the $column of $name for a withheld file, naming the column and never the text', (table) => {
    const refused = (): void => { assertWholeRowSet(...planted(WITHHELD, table, text(table.column))); };
    expect(refused).toThrow(`${table.name}.${table.column} holds text`);
    expect(refused).not.toThrow(TOKEN);
    expect(() => { assertWholeRowSet(...planted(testContentKey('none', 'env'), table, text(table.column))); }).not.toThrow();
  });

  it('takes the variants whose reviewed allowlist kept no secret, and the rows of a map that declares no free text', () => {
    const rows = TEXT_TABLES.find(({ name }) => name === 'map_rows');
    if (rows === undefined) throw new Error('no such table');
    for (const variant of ['ini', 'yarnrc'] as const) expect(() => { keptOf(variant, []); }, variant).not.toThrow();
    // What the map declares decides, and no value: `prod` is a word of its own list, and a variant named `ini` exempts no map.
    expect(() => { assertWholeRowSet(...planted(WITHHELD, rows, '[1,"prod"]', false)); }).not.toThrow();
    expect(() => { assertWholeRowSet(...planted(WITHHELD, { ...rows, variant: 'ini' }, '[1,"prod"]')); }).toThrow('map_rows.row holds text');
    const failures = TEXT_TABLES.find(({ name }) => name === 'map_failures');
    if (failures === undefined) throw new Error('no such table');
    expect(() => { assertWholeRowSet(...planted(WITHHELD, failures, TOKEN, false)); }, 'what its module threw is still text').toThrow('map_failures.thrown holds text');
  });

  it.each([
    ['a root that is a text', [], { type: 'string', value: TOKEN }, [], 'data__nodes.value'],
    ['a root that is a number', [], { type: 'number', value: 1, lexeme: '1' }, [], 'data__nodes.value'],
    ['a root that is a list', [], { type: 'array' }, [], 'data__nodes.type'],
    ['a tag on a kept key', [{ pointer: '/nodeLinker', key: 'nodeLinker', type: 'string', value: 'x', tag: `!${TOKEN}` }], {}, [], 'data__nodes.tag'],
    ['a key off the list', [{ pointer: '/httpProxy', key: 'httpProxy', type: 'string', value: TOKEN }], {}, [], 'data__nodes.pointer'],
    ['an auth key under a kept one', [{ pointer: '/npmScopes/a/npmAuthToken', key: 'npmAuthToken', type: 'string', value: TOKEN }], {}, [], 'data__nodes.pointer'],
    ['a key that is not the one its pointer names', [{ pointer: '/nodeLinker', key: TOKEN, type: 'string', value: 'x' }], {}, [], 'data__nodes.key'],
    ['a condition about no kept node', [], {}, [{ node: null, message: TOKEN }], 'data__conditions.message'],
    ['a condition about a node that is not there', [], {}, [{ node: 9, message: TOKEN }], 'data__conditions.message'],
  ])('refuses what no allowlist keeps, whatever variant names it: %s', (_case, more, root, conditions, column) => {
    const refused = (): void => { keptOf('yarnrc', more, root, conditions); };
    expect(refused).toThrow(`${column} holds text`);
    expect(refused).not.toThrow(TOKEN);
  });

  it('takes a condition about a kept node', () => {
    expect(() => { keptOf('yarnrc', [], {}, [{ node: 1, message: 'nodeLinker is repeated' }]); }).not.toThrow();
  });

  it('judges a key it cannot read as a withheld file\'s, here and in the blob tier', () => {
    const unread = 'no-such-key';
    const [table] = TEXT_TABLES;
    if (table === undefined) throw new Error('no text table');
    expect(() => { assertWholeRowSet(...planted(unread, table, text(table.column))); }).toThrow(/holds text of no-such-key/);
    const reference = { blob: unread, ordinal: 0, rawRef: TOKEN, text: '', syntacticForm: 'token', line: 1 };
    expect(() => storableBlobFacts({ ...emptyBlobRows(), blobReferences: [reference] } as unknown as Parameters<typeof storableBlobFacts>[0])).toThrow(/blob_references\.rawRef/);
  });
});

describe('a file on the list, in a project', () => {
  const corpus = setupTempCorpus('vat-withheld-place-', { '.env.md': `---\npw: ${TOKEN}\n---\n`, 'plain.md': '---\npw: x\n---\n', 's.json': '{"type":"object","required":["title"]}' });

  it('is held to no input cap where only its size and identity are read, and to the cap where a contract has it parsed', async () => {
    const file = safePath.join(corpus.root(), '.env.md');
    expect(isWithheldKey((await readContentWithKey(decidePath(file), 4)).key)).toBe(true);
    await expect(readContentWithKey(decideMarkdown(file), 4)).rejects.toSatisfy(isParseLimitError);
  });

  it('is judged by no frontmatter schema, and said to be, which still judges the file beside it', async () => {
    const root = corpus.root();
    const registry = new ResourceRegistry({ baseDir: root, config: { resources: { collections: { all: { include: ['**/*.md'], validation: { frontmatterSchema: 's.json', mode: 'strict' } } } } } });
    await crawlInRun(registry, { ignoredRefusals: 'record', dataClaims: 'none', unreadable: 'refuse', outputs: [], baseDir: root, include: ['**/*.md'] });
    const { issues } = await registry.validate();
    expect(issues.map(({ code, location }) => [code, location])).toEqual([['DOCUMENT_WITHHELD', '.env.md'], ['FRONTMATTER_SCHEMA_ERROR', 'plain.md']]);
  });
});

const LINKS = symlinkCapability();

describe.skipIf(LINKS === null)('a link, judged by its own name and by where it leads', () => {
  const corpus = setupTempCorpus('vat-withheld-linked-', { '.env.md': `# ${TOKEN}\n`, 'plain.md': '# Plain\n' });

  /** Every link of the project, by name, with what it leads to. */
  const LINKED = { 'linked.md': '.ssh/notes.md', 'env-link.md': '.env.md', 'chain.md': 'linked.md', 'keys/notes.md': '.ssh/notes.md', 'sub/.env.md': 'plain.md' } as const;

  function plant(): string {
    const root = corpus.root();
    for (const dir of ['sub', '.ssh']) mkdirSyncReal(safePath.join(root, dir));
    writeFileSync(safePath.join(root, '.ssh/notes.md'), `# ${TOKEN}\n`);
    if (LINKS === null) return root;
    createSymlink(LINKS, safePath.join(root, '.ssh'), safePath.join(root, 'keys'), 'dir');
    for (const [name, target] of Object.entries(LINKED)) if (name !== 'keys/notes.md') createSymlink(LINKS, safePath.join(root, target), safePath.join(root, name), 'file');
    return root;
  }

  it('is withheld by every way to a decision, with a root and with none', () => {
    const root = plant();
    const run = runRootOf(root);
    const resolver = createCollectionMimeResolver(undefined, run);
    const makers = {
      decidePath: (path: string) => decidePath(path),
      decideMarkdown: (path: string) => decideMarkdown(path),
      decideFile: (path: string) => decideFile(path, 'text/markdown', run, 'look'),
      decideResolvedPath: (path: string) => decideResolvedPath(path, resolver, root, 'look'),
    };
    const answered = Object.entries(makers).map(([maker, decide]) => [maker, Object.keys(LINKED).filter((name) => !isWithheld(decide(safePath.join(root, name)))), isWithheld(decide(safePath.join(root, 'plain.md')))]);
    expect(answered).toEqual(Object.keys(makers).map((maker) => [maker, [], false]));
    expect(Object.keys(LINKED).map((name) => parserKindForPath(safePath.join(root, name)))).toEqual(Object.keys(LINKED).map(() => 'withheld'));
  });

  it('is judged by no word about another path', () => {
    const root = plant();
    const ofPlain = lookUpPlace(safePath.join(root, 'plain.md'), undefined);
    expect(isWithheld(decideFile(safePath.join(root, 'linked.md'), 'text/markdown', undefined, ofPlain))).toBe(true);
    expect(isWithheld(decideFile(safePath.join(root, 'plain.md'), 'text/markdown', undefined, ofPlain))).toBe(false);
    const vouched = placeOfMember({ memberAt: () => ({}) } as unknown as GitMembers, safePath.join(root, 'plain.md'));
    if (vouched === undefined) throw new Error('nothing was vouched for');
    expect(isWithheld(decideFile(safePath.join(root, 'linked.md'), 'text/markdown', undefined, vouched)), 'vouched for by the crawl').toBe(true);
    expect(isWithheld(decideFile(safePath.join(root, 'plain.md'), 'text/markdown', undefined, vouched))).toBe(false);
  });

  it('has the advice name what lists it, the folder, the name or both', () => {
    const root = plant();
    expect(wayOffCredentialsList(safePath.join(root, 'linked.md'))).toMatch(/^Move the file/);
    expect(wayOffCredentialsList(safePath.join(root, 'env-link.md'))).toMatch(/^Rename the file/);
    expect(wayOffCredentialsList(safePath.join(root, '.ssh/.env.md'))).toMatch(/^Move the file .* and rename it/);
  });

  it('files nothing of it from a registry', async () => {
    const root = plant();
    const registry = new ResourceRegistry({ baseDir: root });
    const { contentKey } = await registry.addResource(safePath.join(root, 'linked.md'));
    expect(isWithheldKey(contentKey)).toBe(true);
  });
});

describe.skipIf(LINKS === null)('a project one of whose two paths lies in a credentials folder', () => {
  const corpus = setupTempCorpus('vat-withheld-link-', {});

  /** The project at its real path, and a link to it: one of the two names is `.ssh`. */
  function plant(listed: 'real' | 'typed'): string {
    const root = corpus.root();
    const real = safePath.join(root, listed === 'real' ? '.ssh' : 'plain');
    mkdirSyncReal(real);
    writeFileSync(safePath.join(real, 'CLAUDE.md'), `# ${TOKEN}\n\n@keys/${TOKEN}.md\n`);
    const typed = safePath.join(root, listed === 'real' ? 'project' : '.ssh/project');
    if (listed === 'typed') mkdirSyncReal(safePath.join(root, '.ssh'));
    if (LINKS !== null) createSymlink(LINKS, real, typed, 'dir');
    return typed;
  }

  it.each(['real', 'typed'] as const)('withholds its files in every population of a run, opened through the link: the %s one', async (listed) => {
    const typed = plant(listed);
    const direct = new ResourceRegistry({ baseDir: typed });
    const added = await direct.addResource(safePath.join(typed, 'CLAUDE.md'));
    // Its root is the crawl's, though it judged a file before it had one.
    const crawled = new ResourceRegistry();
    writeFileSync(safePath.join(corpus.root(), 'before.md'), '# Before\n');
    await crawled.addResource(safePath.join(corpus.root(), 'before.md'));
    await crawlInRun(crawled, { ignoredRefusals: 'record', dataClaims: 'none', unreadable: 'refuse', outputs: [], baseDir: typed, include: ['**/*.md'] });
    const populated = await populateFilesystem(typed, undefined);
    const { projection } = await inOwnRun(buildClaudeContextPopulation, { root: typed });

    const kinds = {
      'a registry of its own': [added.contentKey],
      'a run\'s registry': crawled.getAllResources().filter(({ filePath }) => !filePath.endsWith('before.md')).map(({ contentKey }) => contentKey),
      'the files of a run': populated.resourceRealizations.flatMap(({ contentKey }) => contentKey ?? []),
      'claude context': projection.resourceRealizations.flatMap(({ contentKey }) => contentKey ?? []),
    };
    expect(Object.fromEntries(Object.entries(kinds).map(([lane, keys]) => [lane, [...new Set(keys.map((key) => contentKeyParts(key).parserKind))]])))
      .toEqual(Object.fromEntries(Object.keys(kinds).map((lane) => [lane, ['withheld']])));
    expect(JSON.stringify([populated, projection])).not.toContain(TOKEN);
  });
});
