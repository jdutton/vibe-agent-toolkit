/**
 * The data-claim decider: which declaring collections claim one ROOT-RELATIVE path. A path is
 * claimable by a data or announced extension (or, by name, a credentials file read as `ini`), never
 * under `node_modules` or `resources.exclude`, and matched by the collection's own globs against the
 * path inside the project, so where the project is checked out never decides a claim.
 */

import { sep } from 'node:path';

import { readWorkCounters, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { __resetWorkCountersForTest } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { compileCollectionMatcher } from '../src/collection-matcher.js';
import { compileDataClaims, dataClaimsFor, dataClaimSpecFor, NO_DATA_CLAIMS, NO_DATA_CLAIMS_SPEC } from '../src/projection/data-claims.js';
import { ProjectConfigSchema, type ResourcesConfig } from '../src/schemas/project-config.js';

const CFG = { include: ['config/**/*.{json,yaml,yml,jsonl}', 'config/**/.npmrc'], validation: { dataSchema: 's.json' } };
/** `config/b.json` spelled with the host's own separator: a backslash on Windows, which the decider normalizes. */
const NATIVE_SEPARATOR_PATH = ['config', 'b.json'].join(sep);
const DOCS = { include: ['docs/**/*.md'], validation: { frontmatterSchema: 'f.json' } };
const SRC = { include: ['src/**/*.json'], validation: { dataSchema: 's.json' } };

/** A parsed `resources` block: the collections given, plus any other keys. */
function resourcesWith(collections: Record<string, unknown>, rest: Record<string, unknown> = {}): ResourcesConfig {
  const resources = ProjectConfigSchema.parse({ resources: { collections, ...rest } }).resources;
  if (resources === undefined) throw new Error('a parsed resources block');
  return resources;
}

/** The collection names claiming `path` under `resources`. */
function claimants(resources: ResourcesConfig, path: string): string[] {
  return dataClaimsFor(resources).claimsOf(path).map(({ collection }) => collection);
}

describe('compileDataClaims: claimable files only', () => {
  const resources = resourcesWith({ cfg: CFG, docs: DOCS });

  it.each(['config/a.json', 'config/a.yml', 'config/a.jsonl', 'config/.npmrc', NATIVE_SEPARATOR_PATH])('%s is claimed once, by cfg', (path) => {
    expect(claimants(resources, path)).toEqual(['cfg']);
  });

  it('carries the collection, its dataSchema and its validation block on a claim', () => {
    expect(dataClaimsFor(resources).claimsOf('config/a.json')).toEqual([{ collection: 'cfg', dataSchema: 's.json', validation: CFG.validation }]);
  });

  it.each(['config/a.toml', 'docs/a.md'])('%s is not claimed', (path) => {
    expect(claimants(resources, path)).toEqual([]);
  });

  it('names only the declaring collections, in config order', () => {
    expect(dataClaimsFor(resources).declared).toEqual(['cfg']);
  });
});

describe('compileDataClaims: a directory include claims every data file under it', () => {
  const resources = resourcesWith({ dir: { include: ['config', 'more/'], exclude: ['config/legacy'], validation: { dataSchema: 's.json' } } });

  it.each([
    'config/a.json', 'config/b.jsonc', 'config/c.yaml', 'config/d.yml', 'config/e.jsonl', 'config/f.ndjson',
    'config/sub/g.yaml', 'config/.npmrc', 'more/h.yml',
  ])('%s is claimed by the directory include', (path) => {
    expect(claimants(resources, path)).toEqual(['dir']);
  });

  it.each(['config/a.md', 'config/a.toml', 'other/a.yaml', 'config/legacy/a.yaml'])('%s is not claimed', (path) => {
    expect(claimants(resources, path)).toEqual([]);
  });

  it('claims a plain file path named as an include, as the directory reading takes it whole', () => {
    const one = resourcesWith({ one: { include: ['config/bad.json'], validation: { dataSchema: 's.json' } } });
    expect(claimants(one, 'config/bad.json')).toEqual(['one']);
    expect(claimants(one, 'config/good.json')).toEqual([]);
  });

  it('keeps a root-level glob\'s collection meaning: it matches the base name at any depth', () => {
    const anywhere = resourcesWith({ any: { include: ['*.json'], validation: { dataSchema: 's.json' } } });
    expect(claimants(anywhere, 'a.json')).toEqual(['any']);
    expect(claimants(anywhere, 'deep/er/a.json')).toEqual(['any']);
  });
});

describe('compileDataClaims: anchored at the project root', () => {
  it('never claims a file because a directory above the project matches the glob', () => {
    // A project checked out under a directory named `src`: no file is written, the decider never reads one.
    const projectRoot = safePath.join(normalizedTmpdir(), 'x', 'src', 'proj');
    const file = safePath.join(projectRoot, 'a.json');
    // Control: the collection's own matcher, given the absolute path, would take it.
    expect(compileCollectionMatcher(SRC)(file)).toBe(true);
    const relative = safePath.relative(projectRoot, file);
    expect(toForwardSlash(relative)).toBe('a.json');
    const resources = resourcesWith({ src: SRC });
    expect(claimants(resources, relative)).toEqual([]);
    expect(claimants(resources, 'src/a.json')).toEqual(['src']);
  });
});

describe('compileDataClaims: an entry is a path inside the project root', () => {
  const claimedBy = (include: string[], path: string): string[] =>
    claimants(resourcesWith({ c: { include, validation: { dataSchema: 's.json' } } }), path);

  it.each([
    [['config/*.json'], 'config/a.json', ['c']],
    [['config/*.json'], 'packages/x/config/a.json', []],
    [['config'], 'config/sub/a.yaml', ['c']],
    [['config'], 'packages/x/config/a.yaml', []],
    [['config/a.json'], 'packages/x/config/a.json', []],
    [['**/config/*.json'], 'packages/x/config/a.json', ['c']],
    [['**/config/*.json'], 'config/a.json', ['c']],
    [['*.json'], 'packages/x/config/a.json', ['c']],
    // A leading `./` names the project root, as the entry without it does.
    [['./config'], 'config/sub/a.yaml', ['c']],
    [['./config'], 'packages/x/config/a.yaml', []],
    [['./config/*.json'], 'config/a.json', ['c']],
    [['./config/*.json'], 'packages/x/config/a.json', []],
    [['./*.json'], 'a.json', ['c']],
    [['./*.json'], 'config/a.json', []],
  ])('%j claims %s: %j', (include, path, expected) => {
    expect(claimedBy(include, path)).toEqual(expected);
  });

  it('never claims a path that leaves the project root, whatever its globs match', () => {
    const resources = resourcesWith({ c: { include: ['**/*.json'], validation: { dataSchema: 's.json' } } });
    expect(claimants(resources, 'config/a.json')).toEqual(['c']);
    for (const path of ['../config/a.json', '../a.json', '/abs/a.json']) expect(claimants(resources, path)).toEqual([]);
  });

  it('anchors an exclude entry too', () => {
    const resources = resourcesWith({ c: { include: ['**/*.json'], exclude: ['legacy'], validation: { dataSchema: 's.json' } } });
    expect(claimants(resources, 'legacy/a.json')).toEqual([]);
    expect(claimants(resources, 'packages/legacy/a.json')).toEqual(['c']);
  });
});

describe('compileDataClaims: what is never claimed', () => {
  it('drops a node_modules path whatever resources.exclude says', () => {
    expect(claimants(resourcesWith({ cfg: CFG }, { exclude: [] }), 'node_modules/config/a.json')).toEqual([]);
    expect(claimants(resourcesWith({ cfg: CFG }), 'node_modules/config/a.json')).toEqual([]);
  });

  it('never claims a credentials file VAT does not read, even under a claiming glob', () => {
    const everything = resourcesWith({ all: { include: ['config/**'], validation: { dataSchema: 's.json' } } });
    expect(claimants(everything, 'config/.env')).toEqual([]);
    expect(claimants(everything, 'config/.netrc')).toEqual([]);
    expect(claimants(everything, 'config/.npmrc')).toEqual(['all']);
  });

  it('drops a path under resources.exclude', () => {
    const resources = resourcesWith({ cfg: CFG }, { exclude: ['config/private/**'] });
    expect(claimants(resources, 'config/private/a.json')).toEqual([]);
    expect(claimants(resources, 'config/public/a.json')).toEqual(['cfg']);
  });
});

describe('compileDataClaims: several declaring collections', () => {
  it('answers every claimant, in config order', () => {
    const resources = resourcesWith({ cfg: CFG, also: { include: ['config/*.json'], validation: { dataSchema: 't.json' } } });
    expect(dataClaimsFor(resources).claimsOf('config/a.json')).toEqual([
      { collection: 'cfg', dataSchema: 's.json', validation: CFG.validation },
      { collection: 'also', dataSchema: 't.json', validation: { dataSchema: 't.json' } },
    ]);
  });
});

describe('dataClaimSpecFor: plain data', () => {
  it('survives a JSON round trip', () => {
    const spec = dataClaimSpecFor(resourcesWith({ cfg: CFG, docs: DOCS }, { exclude: ['x/**'] }));
    // A JSON round trip, not a structured clone: the claim is that the spec is JSON-plain data.
    const text = JSON.stringify(spec);
    expect(JSON.parse(text)).toStrictEqual(spec);
    expect(spec.collections.map(([name]) => name)).toEqual(['cfg']);
    expect(spec.exclude).toEqual(['x/**']);
  });

  it('is NO_DATA_CLAIMS_SPEC itself when no collection declares a dataSchema', () => {
    expect(dataClaimSpecFor(resourcesWith({ docs: DOCS }))).toBe(NO_DATA_CLAIMS_SPEC);
    expect(dataClaimSpecFor(undefined)).toBe(NO_DATA_CLAIMS_SPEC);
    expect(dataClaimsFor(undefined)).toBe(NO_DATA_CLAIMS);
  });
});

describe('compileDataClaims: compiles once', () => {
  it('compiles one matcher per declaring collection, never per call, and none for an empty spec', () => {
    const spec = dataClaimSpecFor(resourcesWith({ cfg: CFG, docs: DOCS }));
    __resetWorkCountersForTest();
    const decide = compileDataClaims(spec);
    for (const path of ['config/a.json', 'config/b.yml', 'docs/a.md', 'x.json', 'config/.npmrc']) decide(path);
    expect(readWorkCounters()['collection.matchers.compiled']).toBe(1);

    __resetWorkCountersForTest();
    const none = compileDataClaims(NO_DATA_CLAIMS_SPEC);
    for (const path of ['config/a.json', 'x.json']) expect(none(path)).toEqual([]);
    expect(readWorkCounters()['collection.matchers.compiled']).toBe(0);
  });
});
