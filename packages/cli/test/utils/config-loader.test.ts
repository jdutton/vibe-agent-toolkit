import * as fs from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { setupSyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { describe, it, expect, beforeEach, beforeAll, afterAll } from 'vitest';

import {
  ConfigLoadError,
  loadConfig,
  loadConfigCached,
  resetLoadedConfigCache,
} from '../../src/utils/config-loader.js';

/**
 * Load a config and capture what the loader wrote to stderr. The loader writes
 * its warning straight to stderr, so that is where it has to be caught;
 * asserting on a return value would pass with nothing printed.
 */
function loadConfigCapturingStderr(dir: string): { config: ReturnType<typeof loadConfig>; writes: string[] } {
  const writes: string[] = [];
  const originalWrite = process.stderr.write.bind(process.stderr);
  process.stderr.write = ((chunk: string | Uint8Array): boolean => {
    writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return true;
  }) as typeof process.stderr.write;
  try {
    return { config: loadConfig(dir, 'source'), writes };
  } finally {
    process.stderr.write = originalWrite;
  }
}

describe('loadConfig', () => {
  const suite = setupSyncTempDirSuite('vat-config');
  let tempDir: string;
  const CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
  });

  it('should return undefined when no file exists', () => {
    const result = loadConfig(tempDir, 'source');
    expect(result).toBeUndefined();
  });

  it('should load and parse valid config file', () => {
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    const configContent = `resources:
  exclude:
    - "node_modules/**"
  collections:
    docs:
      include:
        - "docs/**/*.md"
`;
    fs.writeFileSync(configPath, configContent);

    const result = loadConfig(tempDir, 'source');
    expect(result?.resources?.exclude).toEqual(['node_modules/**']);
    expect(result?.resources?.collections?.['docs']?.include).toEqual(['docs/**/*.md']);
  });

  it('should throw on invalid config schema', () => {
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    const configContent = `resources: 42\n`; // a section of the wrong type refuses
    fs.writeFileSync(configPath, configContent);

    expect(() => loadConfig(tempDir, 'source')).toThrow();
  });

  it('warns about a version key, naming it and the file, and drops it', () => {
    // The npm package version is the only version VAT has; the root key is
    // deleted and an unrecognized key like any other.
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    fs.writeFileSync(configPath, `version: 2\nresources:\n  exclude: ['node_modules/**']\n`);
    const { config, writes } = loadConfigCapturingStderr(tempDir);

    expect(config?.resources?.exclude).toEqual(['node_modules/**']);
    expect(writes.join('')).toContain('unrecognized key "version"');
    expect(writes.join('')).toContain(configPath);
  });

  it('WARNS about a key VAT removed, in words the adopter can act on, and loads anyway', () => {
    // The BLOCKER the crucible found: `resources.metadata` was accepted and
    // silently stripped for releases, then became a hard config-load failure
    // that took out all five verbs on a real adopter tree — reported as a raw
    // JSON dump naming neither the file nor a remedy.
    //
    // ⚠️ This test used to assert the REFUSAL, and so defended it. The diagnosis
    // was always right and the exit code never was: a key VAT has no field for
    // is a key VAT was already discarding, and it blocked commands that never
    // read the section it sat in. Every assertion about the MESSAGE is kept —
    // that half was the point — and only the outcome changed.
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    fs.writeFileSync(configPath, 'resources:\n  metadata:\n    frontmatter: true\n');

    const { config, writes: warnings } = loadConfigCapturingStderr(tempDir);

    // It LOADED, and the unknown key is gone from what VAT will act on.
    expect(config).toBeDefined();
    expect((config?.resources as Record<string, unknown> | undefined)?.['metadata']).toBeUndefined();

    const message = warnings.join('');
    expect(message).toContain(configPath);
    expect(message).toContain('resources: unrecognized key "metadata"');
    expect(message).toContain('a key this version of VAT does not have');
    expect(message).toContain('Accepted here:');
    expect(message).toContain('warning rather than a refusal');
    // The regression guard: `ZodError.message` is the issue array, serialized.
    expect(message).not.toContain('"code":');
  });

  it('warns about the removed `linkAuth.cache`, and keeps the provider beside it', () => {
    fs.writeFileSync(
      safePath.join(tempDir, CONFIG_FILENAME),
      'resources:\n  linkAuth:\n    cache:\n      ttlMinutes: 5\n    providers:\n      - use: github\n',
    );

    const { config, writes } = loadConfigCapturingStderr(tempDir);

    expect(writes.join('')).toContain('resources.linkAuth: unrecognized key "cache"');
    expect(config?.resources?.linkAuth).toEqual({ providers: [{ use: 'github' }] });
  });

  it('still REFUSES a config it would otherwise misread', () => {
    // The boundary the downgrade must not cross: a wrong type means VAT would
    // act on a config it misunderstood, which is a different thing from a word
    // it does not know.
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    fs.writeFileSync(configPath, 'skills:\n  include: not-an-array\n');

    expect(() => loadConfig(tempDir, 'source')).toThrow(/expected array/);
  });

  it('should throw on invalid YAML syntax', () => {
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    const configContent = `invalid: yaml: syntax:\n`;
    fs.writeFileSync(configPath, configContent);

    expect(() => loadConfig(tempDir, 'source')).toThrow();
  });

  it('should load config with resource collections', () => {
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    const configContent = `resources:
  exclude:
    - "**/node_modules/**"
    - "**/dist/**"
  collections:
    project-docs:
      include:
        - "./docs/**/*.md"
        - "./README.md"
    examples:
      include:
        - "./examples/**/*.yaml"
      validation:
        mode: permissive
`;
    fs.writeFileSync(configPath, configContent);

    const result = loadConfig(tempDir, 'source');
    expect(result?.resources?.collections).toBeDefined();
    expect(result?.resources?.collections?.['project-docs']).toBeDefined();
    expect(result?.resources?.collections?.['project-docs']?.include).toEqual([
      './docs/**/*.md',
      './README.md',
    ]);
    expect(result?.resources?.collections?.['examples']?.validation?.mode).toBe('permissive');
  });

  it('should load config with claude: section', () => {
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    const configContent = `claude:
  marketplaces:
    my-tools:
      owner:
        name: My Org
      plugins:
        - name: my-tools
          description: My tools plugin
          skills: "*"
`;
    fs.writeFileSync(configPath, configContent);

    const result = loadConfig(tempDir, 'source');
    expect(result?.claude).toBeDefined();
    expect(result?.claude?.marketplaces?.['my-tools']).toBeDefined();
    expect(result?.claude?.marketplaces?.['my-tools']?.owner?.name).toBe('My Org');
    expect(result?.claude?.marketplaces?.['my-tools']?.plugins?.[0]?.name).toBe('my-tools');
    expect(result?.claude?.marketplaces?.['my-tools']?.plugins?.[0]?.description).toBe('My tools plugin');
  });

  it('should load complete config with resources and claude sections', () => {
    const configPath = safePath.join(tempDir, CONFIG_FILENAME);
    const configContent = `resources:
  exclude:
    - "**/node_modules/**"
  collections:
    docs:
      include:
        - "./docs/**/*.md"
claude:
  marketplaces:
    vat-skills:
      owner:
        name: vibe-agent-toolkit contributors
      plugins:
        - name: vat-development-agents
          description: VAT development agents plugin
          skills: "*"
`;
    fs.writeFileSync(configPath, configContent);

    const result = loadConfig(tempDir, 'source');
    expect(result?.resources?.collections?.['docs']).toBeDefined();
    expect(result?.claude?.marketplaces?.['vat-skills']?.owner?.name).toBe(
      'vibe-agent-toolkit contributors'
    );
  });
});

const CACHED_CONFIG_FILENAME = 'vibe-agent-toolkit.config.yaml';
const VALID_CONFIG_YAML = '{}\n';

function writeConfigToDir(dir: string, content: string): string {
  const configPath = safePath.join(dir, CACHED_CONFIG_FILENAME);
  fs.writeFileSync(configPath, content, 'utf-8');
  return configPath;
}

describe('loadConfigCached (Layer 2 cache — spec §8 / §13.5)', () => {
  const suite = setupSyncTempDirSuite('vat-config-cached');
  let tempDir: string;

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);

  beforeEach(() => {
    suite.beforeEach();
    tempDir = suite.getTempDir();
    resetLoadedConfigCache();
  });

  it('returns cached config without re-parsing on second call', () => {
    writeConfigToDir(tempDir, VALID_CONFIG_YAML);

    const first = loadConfigCached(tempDir, 'source');
    expect(first).toEqual({});

    // Mutate to broken yaml. If the cache hits, we still get the previous
    // parsed result — proving the second call did not re-parse.
    writeConfigToDir(tempDir, ':::: not yaml :::\n');

    const second = loadConfigCached(tempDir, 'source');
    expect(second).toBe(first); // same object reference proves cache hit
  });

  it('caches "not found" as undefined (no re-stat per call)', () => {
    // tempDir has no config file. First call returns undefined.
    const first = loadConfigCached(tempDir, 'source');
    expect(first).toBeUndefined();

    // Even if we now write a config, the cached undefined wins until reset.
    writeConfigToDir(tempDir, VALID_CONFIG_YAML);

    const second = loadConfigCached(tempDir, 'source');
    expect(second).toBeUndefined();
  });

  it('resetLoadedConfigCache() clears the cache', () => {
    // Same setup as above: cache `undefined` then mutate.
    const first = loadConfigCached(tempDir, 'source');
    expect(first).toBeUndefined();

    writeConfigToDir(tempDir, VALID_CONFIG_YAML);
    resetLoadedConfigCache();

    const fresh = loadConfigCached(tempDir, 'source');
    expect(fresh).toEqual({});
  });

  it('warns ONCE per config path across calls, and again after a reset', () => {
    // 🚨 The guard this pins had ZERO coverage. `setupSyncTempDirSuite` mints a
    // fresh directory per test, so every existing test used a distinct
    // `configPath` and none ever re-entered the ledger: deleting BOTH the
    // `warnedConfigPaths` guard lines AND `warnedConfigPaths.clear()` from
    // `resetLoadedConfigCache` left the whole suite green. In one real `vat audit`
    // run `loadConfig` is reached from four places, so the missed mutation is four
    // duplicate warning blocks — the "hundreds of identical lines" the ledger
    // exists to prevent.
    writeConfigToDir(tempDir, 'resources:\n  metadata:\n    frontmatter: true\n');

    const warnings: string[] = [];
    const originalWrite = process.stderr.write.bind(process.stderr);
    process.stderr.write = ((chunk: string | Uint8Array): boolean => {
      warnings.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
      return true;
    }) as typeof process.stderr.write;
    try {
      // TWO loads of the SAME config. `loadConfigCached` short-circuits on the
      // second, so `loadConfig` is called directly as well — the ledger, not the
      // parse cache, has to be what silences the repeat.
      loadConfigCached(tempDir, 'source');
      loadConfig(tempDir, 'source');
      loadConfig(tempDir, 'source');

      expect(warnings).toHaveLength(1);

      // The ledger is part of the cache's state: a reset must let the warning
      // through again, or a test that edits a fixture between runs sees nothing.
      resetLoadedConfigCache();
      loadConfig(tempDir, 'source');
      expect(warnings).toHaveLength(2);
    } finally {
      process.stderr.write = originalWrite;
    }
  });

  it('throws ConfigLoadError for a broken config (not silently undefined) and caches the error', () => {
    // A present-but-broken config is a hard error, distinct from an absent one:
    // silently returning undefined here is what regressed `vat skill review` and
    // would let `vat skill test` stage the wrong subject.
    // `version:` is accepted whatever its value, so the broken shape is a
    // section of the wrong type.
    writeConfigToDir(tempDir, 'resources: 42\n');

    expect(() => loadConfigCached(tempDir, 'source')).toThrow(ConfigLoadError);

    // The error is cached: even fixing the file re-throws the SAME error without
    // re-parsing, until the cache is reset (mirrors the success-cache behavior).
    writeConfigToDir(tempDir, VALID_CONFIG_YAML);
    expect(() => loadConfigCached(tempDir, 'source')).toThrow(ConfigLoadError);

    // After a reset, the now-valid file parses cleanly.
    resetLoadedConfigCache();
    expect(loadConfigCached(tempDir, 'source')).toBeDefined();
  });
});
