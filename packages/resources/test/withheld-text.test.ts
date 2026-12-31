/**
 * A file on the credentials list (`data-credential-files.ts`) keeps its place, its size and its
 * content identity in the projection, and nothing of its text. The decision is the parser kind
 * `withheld` in the content key, so it holds in every lane that reads by key, and a file with the
 * same bytes under an ordinary name is another blob.
 *
 * Every secret here is made up.
 */

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import { computeContentKey, contentKeyParts, isParsableContent, type KeyedContent, type ParserKind, WITHHELD_KIND } from '../src/content-key.js';
import { BLOB_NOT_TEXT, BLOB_TEXT_WITHHELD } from '../src/projection/blob-condition-codes.js';
import { BLOB_FINDING_CONDITION_CODES } from '../src/projection/blob-facts.js';
import { storableBlobFacts } from '../src/projection/blob-population.js';
import { notAdmittedRealizations } from '../src/projection/blob-refusals.js';
import { contentRoute } from '../src/projection/document-facts.js';
import type { AskedRoot, RunRoot } from '../src/projection/identity.js';
import type { Projection } from '../src/projection/projection.js';
import { createCollectionMimeResolver, parserKindForPath, parserKindForResolvedPath, tsRouteDecision, tsRoutingFor } from '../src/projection/router.js';
import { emptyBlobRows } from '../src/projection/store-hydration.js';
import { storedRoute } from '../src/projection/stored-admission.js';
import { ResourceRegistry } from '../src/resource-registry.js';
import { testContentKey } from '../src/testing.js';

import { crawlInRun, populateFilesystem } from './helpers/population-run.js';
import { setupTempCorpus } from './helpers/temp-corpus.js';
import { writeFileIn } from './test-helpers.js';

const TOKEN = 'vatMadeUpToken01';
/** Text every lane that looks inside a file would store some of: a path, a variable, an at-sign, a link, a heading, frontmatter. */
const TELLING = `---\npw: ${TOKEN}f\n---\n# ${TOKEN}h\n\n[${TOKEN}t](./${TOKEN}l.md)\n\nKEY=keys/${TOKEN}p.pem\n@${TOKEN}a\nPW=x$${TOKEN}v\n`;

/** One name of each glob shape the list has, and an ordinary neighbour of each. */
const LISTED = [
  '.env', '.env.md', '.env.local.txt', 'prod.env', '.ENV', '.npmrc', '.yarnrc.yml', '.netrc', '.ssh/notes.md', '.docker/config.json',
  '.aws/credentials', 'server.pem', 'id_ed25519', 'client_secret_1.json', '.env.html', '.env.js',
];
const ORDINARY = ['env.md', 'environment.txt', 'ssh/notes.md', 'config.json', 'credentials.md', 'npmrc', 'a.js'];

function runRoot(real: string, typed: string): RunRoot {
  return { id: 'root-1', real: real as RunRoot['real'], typed };
}

function keyed(parserKind: ParserKind, content: string): KeyedContent {
  const bytes = Buffer.from(content);
  return {
    content, key: computeContentKey(bytes, parserKind), parserKind, byteLength: bytes.byteLength,
    decoding: { encoding: 'utf-8', encodingSource: 'assumed', replacementCharacters: 0 },
  };
}

describe('the withheld parser kind', () => {
  it.each(LISTED)('is what %s routes to, wherever it lies', (path) => {
    expect(parserKindForPath(`/repo/${path}`)).toBe(WITHHELD_KIND);
    expect(parserKindForPath(`/repo/pkg/${path}`)).toBe(WITHHELD_KIND);
    expect(parserKindForPath(path)).toBe(WITHHELD_KIND);
    // `**` crosses no line break, and a folder above may hold one.
    expect(parserKindForPath(`/a\nb/${path}`)).toBe(WITHHELD_KIND);
  });

  it.each(ORDINARY)('is not what %s routes to', (path) => {
    expect(parserKindForPath(`/repo/${path}`)).not.toBe(WITHHELD_KIND);
  });

  it('beats the type a collection declares', () => {
    const resolver = createCollectionMimeResolver({ all: { include: ['**/*'], mimeType: 'text/markdown' } }, runRoot('/repo', '/repo'));
    expect(parserKindForResolvedPath('/repo/.npmrc', resolver, '/repo', 'look')).toBe(WITHHELD_KIND);
    expect(parserKindForResolvedPath('/repo/a.cfg', resolver, '/repo', 'look')).toBe('markdown');
  });

  it('judges a file by the real path of the root and by the typed one, asked under either', () => {
    const resolver = createCollectionMimeResolver(undefined, runRoot('/work/notes', '/home/me/.ssh/notes'));
    for (const path of ['/work/notes/a.md', '/home/me/.ssh/notes/a.md']) expect(parserKindForResolvedPath(path, resolver, '/work/notes', 'look'), path).toBe(WITHHELD_KIND);
    const real = createCollectionMimeResolver(undefined, runRoot('/home/me/.ssh/notes', '/work/notes'));
    expect(parserKindForResolvedPath('/work/notes/a.md', real, '/work/notes', 'look')).toBe(WITHHELD_KIND);
    expect(parserKindForResolvedPath('/elsewhere/a.md', real, '/work/notes', 'look'), 'outside the root').toBe('markdown');
  });

  it('keeps a run typed through a listed folder from the extents of one that was not, and no other run apart', () => {
    const under = (real: string, typed: string): string => createCollectionMimeResolver(undefined, runRoot(real, typed)).fingerprint;
    expect(under('/work/notes', '/home/me/.ssh/notes')).not.toBe(under('/work/notes', '/work/notes'));
    expect(under('/private/tmp/x', '/tmp/x')).toBe(under('/private/tmp/x', '/private/tmp/x'));
  });

  it('is decided with the root as typed: a population is not handed a root that lost it', () => {
    // @ts-expect-error a settled path is refused, so no lane can drop the typed one on its way to the decision
    const asked: AskedRoot = runRoot('/work/notes', '/home/me/.ssh/notes').real;
    expect(asked).toBe('/work/notes');
  });

  it('gives one text under two names two keys', () => {
    const [listed, plain] = [keyed(WITHHELD_KIND, TELLING), keyed('none', TELLING)];
    expect(listed.key).not.toBe(plain.key);
    expect(contentKeyParts(listed.key)).toEqual({ ...contentKeyParts(plain.key), parserKind: WITHHELD_KIND });
  });

  it('is no kind a parser takes, and its route gives counts and no text', () => {
    const content = keyed(WITHHELD_KIND, TELLING);
    expect(isParsableContent(content)).toBe(false);
    const route = contentRoute(content);
    if (route.kind !== 'withheld') throw new Error(`routed ${route.kind}`);
    // `content` is the text in hand, which no lane stores.
    const facts = { ...route.facts, content: '' };
    expect(JSON.stringify(facts)).not.toContain(TOKEN);
    expect(facts).toMatchObject({ links: [], headings: [], skillText: null, sizeBytes: Buffer.byteLength(TELLING) });
    expect(facts.estimatedTokenCount).toBeGreaterThan(0);
  });

  it('is never read as TypeScript, and the reason says so', () => {
    const root = runRoot('/repo', '/repo');
    const routing = tsRoutingFor(undefined);
    expect(tsRouteDecision({ root, path: '.env.js' }, routing)).toEqual({ unrouted: 'credentials' });
    expect(tsRouteDecision({ root: runRoot('/work', '/home/.ssh/work'), path: 'a.ts' }, routing)).toEqual({ unrouted: 'credentials' });
    expect(tsRouteDecision({ root, path: 'env.js' }, routing)).toEqual({ variant: 'js' });
  });

  it('is held to no parse input cap: an oversize listed document is too large to decode, and admission computes it', () => {
    const row = { contentState: 'oversize', mime: 'text/markdown', contentKey: null } as const;
    expect(storedRoute(row, WITHHELD_KIND)).toEqual({ kind: 'compute' });
    const rows = { blobConditions: [], resourceRealizations: ['.env.md', 'env.md'].map((path) => ({ ...row, path })) } as unknown as Projection;
    const root = safePath.resolve('/repo');
    const log = notAdmittedRealizations(rows, root);
    expect(log.unreadable.map(({ filePath }) => filePath)).toEqual([safePath.join(root, '.env.md')]);
    expect(log.parseRefused.map(({ filePath }) => filePath)).toEqual([safePath.join(root, 'env.md')]);
  });
});

describe('the store\'s write point', () => {
  const blob = testContentKey(WITHHELD_KIND, 'env');
  const reference = {
    blob, ordinal: 0, rawRef: `keys/${TOKEN}.pem`, text: '', syntacticForm: 'token', line: 1,
  };

  it('refuses a row holding text of a withheld file, naming the column and never the text', () => {
    const planted = { ...emptyBlobRows(), blobReferences: [reference] } as unknown as Parameters<typeof storableBlobFacts>[0];
    expect(() => storableBlobFacts(planted)).toThrow(/blob_references\.rawRef/);
    expect(() => storableBlobFacts(planted)).not.toThrow(new RegExp(TOKEN));
  });

  it('takes the same row of an ordinary file', () => {
    const planted = { ...emptyBlobRows(), blobReferences: [{ ...reference, blob: testContentKey('none', 'env') }] } as unknown as Parameters<typeof storableBlobFacts>[0];
    expect(storableBlobFacts(planted).blobReferences).toHaveLength(1);
  });

  it('refuses a condition of a withheld file whose message a parse wrote, and takes the ones VAT words', () => {
    const condition = (code: string, message: string): unknown => ({ ...emptyBlobRows(), blobConditions: [{ blob, code, ordinal: 0, severity: 'info', message, line: null }] });
    expect(() => storableBlobFacts(condition('PARSE_ODDITY', TOKEN) as Parameters<typeof storableBlobFacts>[0])).toThrow(/blob_conditions\.message/);
    // The second is a binary listed file's, a `.der`.
    for (const code of [BLOB_TEXT_WITHHELD, BLOB_NOT_TEXT]) expect(storableBlobFacts(condition(code, 'withheld') as Parameters<typeof storableBlobFacts>[0]).blobConditions).toHaveLength(1);
  });
});

describe('a population over listed files', () => {
  const named = setupTempCorpus('vat-withheld-named-', {
    '.env': `A=${TOKEN}\n`, '.env.md': '---\nbad: [\n---\n[a](./gone.md)\n', 'plain.md': '# Plain\n',
  });
  const fixture = setupTempCorpus('vat-withheld-', {
    '.env.md': TELLING,
    '.env.html': `<a id="${TOKEN}i" href="./${TOKEN}h.html">t</a>\n`,
    '.npmrc': `//registry.example/:_authToken=${TOKEN}n/x.pem\n`,
    'doc.md': '# Doc\n\n[a](./.env.md#vatmadeuptoken01h) [b](./.env.md) [c](./.env.gone.md)\n',
  });

  it('holds each listed file\'s place, size and one BLOB_TEXT_WITHHELD row, and none of its text', async () => {
    const projection = await populateFilesystem(fixture.root(), undefined);
    const keys = projection.resourceRealizations.filter(({ path }) => /^\.(?:env|npmrc)/.test(path)).map(({ contentKey }) => contentKey);
    expect(keys).toHaveLength(3);
    for (const key of keys) {
      expect(key).toMatch(/^withheld\./);
      expect(projection.blobs.find(({ contentKey }) => contentKey === key)).toMatchObject({ linkCount: 0, headingCount: 0, findingCount: 0, frontmatter: null, anchors: [] });
      expect(projection.blobConditions.filter(({ blob }) => blob === key).map(({ code, severity }) => [code, severity])).toEqual([[BLOB_TEXT_WITHHELD, 'info']]);
    }
    expect(JSON.stringify(projection)).not.toContain(TOKEN);
    expect(BLOB_FINDING_CONDITION_CODES).not.toContain(BLOB_TEXT_WITHHELD);
  });

  it('checks that a linked listed file exists, and says nothing of an anchor into one', async () => {
    const root = fixture.root();
    const registry = new ResourceRegistry({ baseDir: root });
    await crawlInRun(registry, { ignoredRefusals: 'record', dataClaims: 'none', unreadable: 'refuse', outputs: [], baseDir: root, include: ['**/*.md'] });
    const { issues } = await registry.validate();
    expect(issues.filter(({ code }) => code !== 'DOCUMENT_WITHHELD').map(({ code, message }) => [code, /\.env[.a-z]*/.exec(message)?.[0]])).toEqual([['LINK_BROKEN_FILE', '.env.gone.md']]);
  });

  it('names each document it counted and did not read, and no listed file that is none', async () => {
    const root = named.root();
    writeFileIn(root, '.ssh/page.html', '<p <b>\n');
    const registry = new ResourceRegistry({ baseDir: root });
    await crawlInRun(registry, { ignoredRefusals: 'record', dataClaims: 'none', unreadable: 'refuse', outputs: [], baseDir: root, include: ['**/*'] });

    const { issues } = await registry.validate();

    expect(registry.getAllResources().map(({ filePath }) => safePath.relative(root, filePath))).toEqual(expect.arrayContaining(['.env', '.env.md', 'plain.md']));
    expect(issues.map(({ code, severity, location }) => [code, severity, location])).toEqual([
      ['DOCUMENT_WITHHELD', 'warning', '.env.md'], ['DOCUMENT_WITHHELD', 'warning', '.ssh/page.html'],
    ]);
    expect(issues.map(({ message }) => /(?:Rename|Move) the file/.exec(message)?.[0])).toEqual(['Rename the file', 'Move the file']);
  });
});
