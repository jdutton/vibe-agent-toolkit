import { describe, expect, it } from 'vitest';

import { mimeTypeForPath } from '../src/mime-type.js';
import type { MapKinds } from '../src/modules/declaration.js';
import { type MapCandidate, mapGlobInertFindings, mapsRoutingFor, mapUnusedFindings, routeForMap } from '../src/projection/map-routing.js';
import { decideFile, isWithheld } from '../src/projection/router.js';
import type { MapConfig } from '../src/schemas/project-config.js';

import { rootAt } from './helpers/run-root.js';

const RAW = { raw: true } as const;
const YAML = { yaml: true } as const;

function routingOf(map: Partial<MapConfig>, unmapped: string[] = []): ReturnType<typeof mapsRoutingFor> {
  return mapsRoutingFor({ resources: { maps: { raw_words: { module: './rule.ts', include: ['**'], ...map } }, unmapped } });
}

const candidate = (path: string, mime: string | null, root = '/repo'): MapCandidate => ({ path, mime, isListed: () => isWithheld(decideFile(`${root}/${path}`, mime, rootAt(root), 'look')) });

/** What becomes of `path` for the one map. */
function routed(path: string, map: Partial<MapConfig> = {}, reads: { kinds: MapKinds; keepsText: boolean } = { kinds: RAW, keepsText: true }, unmapped: string[] = [], root = '/repo'): string {
  const answer = routeForMap(candidate(path, mimeTypeForPath(path), root), 'raw_words', reads, routingOf(map, unmapped));
  return 'kind' in answer ? `${answer.became} ${answer.kind}` : answer.became;
}

describe('which files a map gets', () => {
  it('gets what `include` matches and neither `exclude`, `unmapped` nor node_modules takes away', () => {
    const map = { include: ['src/**'], exclude: ['src/gen/**'] };
    expect(['src/.a', 'docs/a', 'src/gen/a', 'src/node_modules/p/a', 'src/old/a'].map((path) => routed(path, map, undefined, ['src/old/**'])))
      .toEqual(['mapped raw', 'not chosen', 'not chosen', 'not chosen', 'not chosen']);
  });

  it('drops a file of a kind its module does not list, a credential file too', () => {
    expect([routed('a.tsx', {}, { kinds: {}, keepsText: true }), routed('.env', {}, { kinds: {}, keepsText: true })]).toEqual(['dropped', 'dropped']);
  });

  it('withholds from a map that keeps free text a file whose folder above the project names it, and one that `data` reads by an allowlist', () => {
    const folder = ['gh/hosts.yml', 'hosts.yml'].map((path) => routed(path, {}, undefined, [], '/home/u/.config'));
    expect([...folder, ...['.npmrc', 'a/.yarnrc.yml', '.yarnrc.yaml'].map((path) => routed(path))]).toEqual(['withheld raw', 'mapped raw', 'withheld raw', 'withheld raw', 'withheld raw']);
  });

  it('refuses a credential file to a map that keeps free text, and to no other', () => {
    expect([routed('Deep/ID_RSA'), routed('Deep/ID_RSA', {}, { kinds: RAW, keepsText: false }), routed('src/env.ts')]).toEqual(['withheld raw', 'mapped raw', 'mapped raw']);
  });
});

describe('the kind a file arrives as', () => {
  const DATA = { json: true, jsonc: true, jsonl: true, yaml: true } as const;
  const arrives = (path: string, kinds: MapKinds, data: { jsonc?: string[]; include?: string[]; exclude?: string[] } = {}, mime = mimeTypeForPath(path)): string => {
    const routing = mapsRoutingFor({ resources: { maps: { raw_words: { module: './rule.ts', include: ['**'] } }, extractors: { data } } });
    const answer = routeForMap(candidate(path, mime), 'raw_words', { kinds, keepsText: false }, routing);
    return 'kind' in answer ? `${answer.became} ${answer.kind}` : answer.became;
  };

  it('is what `data` reads its path as: by a default, else by its extension, whatever its letters', () => {
    expect(['a.json', 'a/tsconfig.base.json', 'jsconfig.json', 'a.JSONC', 'a.jsonl', 'a.ndjson', 'a.yaml', 'a.Yml', 'package.json'].map((path) => arrives(path, DATA)))
      .toEqual(['json', 'jsonc', 'jsonc', 'jsonc', 'jsonl', 'jsonl', 'yaml', 'yaml', 'json'].map((kind) => `mapped ${kind}`));
  });

  it("is `jsonc` by `data`'s own list, whose `include` and `exclude` play no part", () => {
    expect([arrives('app/settings.json', DATA, { jsonc: ['app/**'] }), arrives('b.json', DATA, { include: ['a/**'], exclude: ['b.json'] })]).toEqual(['mapped jsonc', 'mapped json']);
  });

  it('is what a collection types it as, where the type is one of data', () => {
    expect([arrives('a.txt', DATA, {}, 'Application/YAML; charset=utf-8'), arrives('a.json', DATA, {}, 'application/x-ndjson'), arrives('a.json', DATA, {}, 'text/markdown'), arrives('a.json', { ...DATA, raw: true }, {}, 'text/markdown')])
      .toEqual(['mapped yaml', 'mapped jsonl', 'dropped', 'mapped raw']);
  });

  it('is its extension\'s where a collection\'s type is one VAT does not name, which says nothing', () => {
    expect([arrives('a.json', DATA, {}, 'application/schema+json'), arrives('a.yaml', DATA, {}, 'text/yaml'), arrives('a.conf', DATA, {}, 'text/yaml')]).toEqual(['mapped json', 'mapped yaml', 'dropped']);
  });

  it("is `jsonc` by `data`'s own list or by a default, before any type a collection declares", () => {
    expect([arrives('app/a.json', DATA, { jsonc: ['app/**'] }, 'application/yaml'), arrives('app/a.json', DATA, { jsonc: ['app/**'] }, 'text/markdown'), arrives('tsconfig.json', DATA, {}, 'text/markdown')])
      .toEqual(['mapped jsonc', 'mapped jsonc', 'mapped jsonc']);
  });

  const SCRIPTS = { ts: true, tsx: true, dts: true, js: true } as const;

  it('is what `ts` reads its path as: by its extension, in the letters TypeScript takes', () => {
    expect(['a.ts', 'a.mts', 'a.cts', 'a.d.ts', 'a.d.json.ts', 'a.tsx', 'a.js', 'a.jsx', 'a.mjs', 'a.cjs', 'a.TS', 'a.json'].map((path) => arrives(path, SCRIPTS)))
      .toEqual([...['ts', 'ts', 'ts', 'dts', 'dts', 'tsx', 'js', 'js', 'js', 'js'].map((kind) => `mapped ${kind}`), 'dropped', 'dropped']);
  });

  it('is only `dts` for a declaration file: a map of `ts` alone drops it', () => {
    expect([arrives('a.d.ts', { ts: true }), arrives('a.d.ts', { ts: true, raw: true })]).toEqual(['dropped', 'mapped raw']);
  });

  it.each(['text/x-typescript', 'text/javascript'])('is what its path says of a script that a collection types as a script: %s', (mime) => {
    expect(['a.ts', 'a.tsx', 'a.d.ts', 'a.mts', 'a.cts', 'a.js', 'a.jsx'].map((path) => arrives(path, SCRIPTS, {}, mime))).toEqual(['ts', 'tsx', 'dts', 'ts', 'ts', 'js', 'js'].map((kind) => `mapped ${kind}`));
  });

  it('is what a collection types it as, where the path is no script\'s or the type takes it from being one', () => {
    expect([arrives('bin/tool', SCRIPTS, {}, 'text/javascript'), arrives('a.txt', SCRIPTS, {}, 'text/x-typescript'), arrives('a.ts', { ...SCRIPTS, raw: true }, {}, 'text/markdown'), arrives('a.ts', SCRIPTS, {}, 'text/markdown')])
      .toEqual(['mapped js', 'mapped ts', 'mapped raw', 'dropped']);
  });

  const MARKDOWN = { markdown: true } as const;
  const BESIDE = { ...DATA, ...SCRIPTS, ...MARKDOWN, raw: true } as const;

  it('is `markdown` for what VAT itself reads as Markdown: by its extension, or as a text of no other kind', () => {
    expect(['a.md', 'a.MD', 'a.markdown', 'a.txt', 'README', 'LICENSE', 'a.html', 'a.ts', 'a.json', 'a.png'].map((path) => arrives(path, BESIDE)))
      .toEqual(['markdown', 'markdown', 'markdown', 'markdown', 'markdown', 'markdown', 'raw', 'ts', 'json', 'raw'].map((kind) => `mapped ${kind}`));
  });

  it('is `markdown` for a file of any name that a collection types as Markdown, but for those `data` lists or has a default for', () => {
    expect(['a.ts', 'a.json', 'a.conf', 'tsconfig.json'].map((path) => arrives(path, BESIDE, {}, 'text/markdown; charset=utf-8'))).toEqual(['mapped markdown', 'mapped markdown', 'mapped markdown', 'mapped jsonc']);
    expect([arrives('a.md', BESIDE, {}, 'application/yaml'), arrives('a.md', BESIDE, {}, 'text/x-typescript'), arrives('a.ts', SCRIPTS, {}, 'text/markdown')]).toEqual(['mapped yaml', 'mapped ts', 'dropped']);
  });

  it('is never `markdown` for a credential file', () => {
    expect([routed('.env.md', {}, { kinds: MARKDOWN, keepsText: false }), routed('.env.md', {}, { kinds: BESIDE, keepsText: false }), routed('.env.md', {}, { kinds: BESIDE, keepsText: true })])
      .toEqual(['withheld markdown', 'mapped raw', 'withheld raw']);
  });

  it('is `raw` only for a map that does not list its own', () => {
    expect([arrives('a.json', { json: true, raw: true }), arrives('a.json', { yaml: true, raw: true }), arrives('a.json', RAW), arrives('a.md', { yaml: true, raw: true }), arrives('a.json', YAML)])
      .toEqual(['mapped json', 'mapped raw', 'mapped raw', 'mapped raw', 'dropped']);
  });

  it('is `raw` for a credential file, and only to a map that lists it and keeps no text: any other gets no rows of it', () => {
    const files = ['.yarnrc.yml', 'a/prod.tfvars.json', 'client_secret_1.json'];
    const to = (kinds: MapKinds, keepsText: boolean): string[] => files.map((path) => routed(path, {}, { kinds, keepsText }));
    expect(to({ ...DATA, raw: true }, false)).toEqual(['mapped raw', 'mapped raw', 'mapped raw']);
    expect(to({ ...DATA, raw: true }, true)).toEqual(['withheld raw', 'withheld raw', 'withheld raw']);
    expect(to(DATA, false)).toEqual(['withheld yaml', 'withheld json', 'withheld json']);
  });

  it('is none of data for `.npmrc` and `.env`, so a map of data drops them', () => {
    expect(['.npmrc', '.env', 'a.md'].map((path) => routed(path, {}, { kinds: DATA, keepsText: true }))).toEqual(['dropped', 'dropped', 'dropped']);
  });
});

describe('MAP_GLOB_INERT', () => {
  const PATHS = ['src/a.ts', 'src/gen/b.ts', 'src/node_modules/c.ts'];
  const inert = (map: Partial<MapConfig>, unmapped: string[] = []): string[] => mapGlobInertFindings(PATHS, ['raw_words'], routingOf(map, unmapped)).map(({ field, message }) => `${field ?? ''} ${/"(.*?)"/.exec(message)?.[1] ?? ''}`);

  it('names an `include` glob that matches nothing beside one that matches', () => {
    expect(inert({ include: ['src/*.ts', 'lib/**', 'src/node_modules/**'] })).toEqual(['resources.maps.raw_words.include lib/**', 'resources.maps.raw_words.include src/node_modules/**']);
  });

  it('counts a file the map excludes as a match', () => {
    expect(inert({ include: ['src/*.ts', 'src/gen/**'], exclude: ['src/gen/**'] })).toEqual([]);
  });

  it('leaves a map no file reaches to the checks it breaks, and one that may be empty alone', () => {
    expect([inert({ include: ['lib/**'] }), inert({ include: ['src/**', 'lib/**'], allowEmpty: true })]).toEqual([[], []]);
  });

  it('names an `unmapped` glob that matches nothing, only in a run that reaches a map', () => {
    const routing = routingOf({}, ['src/**', 'old/**']);
    expect(mapGlobInertFindings(PATHS, ['raw_words'], routing)).toMatchObject([{ code: 'MAP_GLOB_INERT', severity: 'warning', field: 'resources.unmapped' }]);
    expect(mapGlobInertFindings(PATHS, [], routing)).toEqual([]);
  });
});

describe('MAP_UNUSED', () => {
  it('names each map no check reaches, by its `sql` or its `examined`', () => {
    const map = { module: './rule.ts', include: ['**'] };
    const check = (sql: string, examined?: string) => ({ description: 'd', sql, ...(examined !== undefined && { examined }) });
    const maps = { by_sql: map, by_examined: map, in_text: map, by_nobody: map };
    const checks = { a: check('SELECT * FROM "BY_SQL__hits"'), b: check("SELECT 'in_text__hits'", 'SELECT COUNT(*) FROM by_examined__routes') };
    expect(mapUnusedFindings({ resources: { maps, checks } }).map(({ code, severity, field }) => [code, severity, field]))
      .toEqual([['MAP_UNUSED', 'warning', 'resources.maps.in_text'], ['MAP_UNUSED', 'warning', 'resources.maps.by_nobody']]);
  });

  it('names a map only an unused reduce reads, and that reduce, and no map or reduce a check reaches through others', () => {
    const map = { module: './rule.ts', include: ['**'] };
    const over = (table: string) => ({ module: './reduce.ts', rows: { all: `SELECT * FROM ${table}` } });
    const maps = { map_used: map, map_idle: map };
    const reduces = { sum_top: over('sum_low__t'), sum_low: over('map_used__t'), sum_idle: over('map_idle__t') };
    const checks = { a: { description: 'd', sql: 'SELECT * FROM sum_top__t' } };
    expect(mapUnusedFindings({ resources: { maps, reduces, checks } }).map(({ field, message }) => [field, /the (?:map|reduce) `\w+`/u.exec(message)?.[0]]))
      .toEqual([['resources.maps.map_idle', 'the map `map_idle`'], ['resources.reduces.sum_idle', 'the reduce `sum_idle`']]);
  });
});
