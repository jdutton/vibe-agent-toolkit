import { describe, expect, it } from 'vitest';

import { mapGlobInertFindings, mapsRoutingFor, mapUnusedFindings, routeForMap } from '../src/projection/map-routing.js';
import { mapsReachedBy } from '../src/projection/statement-relations.js';
import type { MapConfig } from '../src/schemas/project-config.js';

import { rootAt } from './helpers/run-root.js';

const RAW = { raw: true } as const;

function routingOf(map: Partial<MapConfig>, unmapped: string[] = []): ReturnType<typeof mapsRoutingFor> {
  return mapsRoutingFor({ resources: { maps: { raw_words: { module: './rule.ts', include: ['**'], ...map } }, unmapped } });
}

/** What becomes of `path` for the one map. */
function routed(path: string, map: Partial<MapConfig> = {}, reads: { kinds: { raw?: true }; keepsText: boolean } = { kinds: RAW, keepsText: true }, unmapped: string[] = [], root = '/repo'): string {
  const answer = routeForMap({ root: rootAt(root), path }, 'raw_words', reads, routingOf(map, unmapped));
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
});

describe('the maps a statement reaches', () => {
  it('is every map whose table it names, whatever the table, and none it only aliases or quotes as text', () => {
    const sql = "SELECT x AS raw_c__t FROM raw_a__hits JOIN [Raw_B__routes] USING (path) WHERE y = 'raw_d__t'";
    expect(mapsReachedBy(sql, ['raw_a', 'raw_b', 'raw_c', 'raw_d', 'raw'])).toEqual(['raw_a', 'raw_b']);
  });
});
