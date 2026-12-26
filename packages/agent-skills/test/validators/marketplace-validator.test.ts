import { rmSync, writeFileSync } from 'node:fs';

import { readWorkCounters, safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { withSyncFsRefused } from '@vibe-agent-toolkit/utils/testing';
import { describe, expect, it } from 'vitest';

import { marketplaceListsItself, validateMarketplace } from '../../src/validators/marketplace-validator.js';
import {
  assertSingleError,
  assertSingleUnreadable,
  assertValidationSuccess,
  createTestMarketplace,
  setupTempDir,
} from '../test-helpers.js';

const manifestOf = (marketplacePath: string): string => safePath.join(marketplacePath, '.claude-plugin', 'marketplace.json');

/** A marketplace in `tempDir` whose manifest holds `text`. */
function withManifest(tempDir: string, text: string): string {
  const dir = createTestMarketplace(tempDir, {});
  writeFileSync(manifestOf(dir), text);
  return dir;
}

describe('marketplaceListsItself', () => {
  const { getTempDir } = setupTempDir('marketplace-lists-itself-');

  it.each([
    ['its own directory', '{"plugins":[{"source":"./"}]}', true],
    ['its own directory after another', String.raw`{"plugins":[null,{"source":"./sub"},{"source":".\\"}]}`, true],
    ['its own directory, after a byte-order mark', '\uFEFF{"plugins":[{"source":"."}]}', true],
    ['another directory alone', '{"plugins":[{"source":"./sub"}]}', false],
    ['a remote alone', '{"plugins":[{"source":{"source":"github","repo":"o/r"}}]}', false],
    ['no plugins', '{}', false],
    ['null for a manifest', 'null', false],
    ['text that is not JSON', '{ not json', false],
  ])('answers for %s', (_what, text, expected) => {
    expect(marketplaceListsItself(withManifest(getTempDir(), text))).toBe(expected);
  });

  it('takes a marketplace.json that is a directory for one that lists nothing', () => {
    const dir = withManifest(getTempDir(), '{}');
    rmSync(manifestOf(dir));
    mkdirSyncReal(manifestOf(dir));
    expect(marketplaceListsItself(dir)).toBe(false);
  });

  it('throws when the system refuses the manifest, which is no answer', async () => {
    const dir = withManifest(getTempDir(), '{"plugins":[]}');
    await withSyncFsRefused('openSync', manifestOf(dir), 'EACCES', async () => {
      expect(() => marketplaceListsItself(dir)).toThrow(/EACCES/);
    });
  });

  it('reads the manifest once, and no other file', () => {
    const text = '{"plugins":[{"source":"./"}]}';
    const dir = withManifest(getTempDir(), text);
    const before = readWorkCounters()['io.fs.readBytes'];
    marketplaceListsItself(dir);
    expect(readWorkCounters()['io.fs.readBytes'] - before).toBe(text.length);
  });
});

describe('validateMarketplace', () => {
  const { getTempDir } = setupTempDir('marketplace-validator-test-');

  const validMarketplaceData = {
    name: 'test-marketplace',
    owner: { name: 'Test Org' },
    plugins: [
      {
        name: 'test-plugin',
        source: './test-plugin',
      },
    ],
  };

  it('should validate a valid marketplace directory', async () => {
    const tempDir = getTempDir();
    const marketplacePath = createTestMarketplace(tempDir, validMarketplaceData);

    const result = await validateMarketplace(marketplacePath);

    assertValidationSuccess(result);
    expect(result.type).toBe('marketplace');
  });

  it('should return error when marketplace.json is missing', async () => {
    const tempDir = getTempDir();
    const missingPath = safePath.resolve(tempDir, 'missing-marketplace');

    const result = await validateMarketplace(missingPath);

    assertSingleError(result, 'MARKETPLACE_MISSING_MANIFEST');
  });

  it('should return error when marketplace.json has invalid JSON', async () => {
    const tempDir = getTempDir();
    const marketplacePath = createTestMarketplace(tempDir, validMarketplaceData);

    // Overwrite with invalid JSON
    const fs = await import('node:fs');
    fs.writeFileSync(
      safePath.join(marketplacePath, '.claude-plugin', 'marketplace.json'),
      '{ invalid json }',
    );

    const result = await validateMarketplace(marketplacePath);

    assertSingleError(result, 'MARKETPLACE_INVALID_JSON');
  });

  it('accepts a marketplace.json with a byte-order mark, which Claude loads', async () => {
    const marketplacePath = createTestMarketplace(getTempDir(), validMarketplaceData);
    writeFileSync(manifestOf(marketplacePath), `\uFEFF${JSON.stringify(validMarketplaceData)}`);

    assertValidationSuccess(await validateMarketplace(marketplacePath));
  });

  it('reports a marketplace.json holding null by its schema', async () => {
    const marketplacePath = createTestMarketplace(getTempDir(), validMarketplaceData);
    writeFileSync(manifestOf(marketplacePath), 'null');

    assertSingleError(await validateMarketplace(marketplacePath), 'MARKETPLACE_INVALID_SCHEMA');
  });

  it('names the encoding of a marketplace.json Claude does not load', async () => {
    const marketplacePath = createTestMarketplace(getTempDir(), validMarketplaceData);
    writeFileSync(safePath.join(marketplacePath, '.claude-plugin', 'marketplace.json'), Buffer.from('\uFEFF{"name":"m"}', 'utf16le'));

    const result = await validateMarketplace(marketplacePath);

    assertSingleError(result, 'MARKETPLACE_INVALID_JSON');
    expect(result.issues[0]?.message).toContain('it is written as UTF-16');
  });

  it('reports a marketplace.json the OS will not read as unreadable, not as invalid JSON', async () => {
    const marketplacePath = createTestMarketplace(getTempDir(), validMarketplaceData);
    const manifest = safePath.join(marketplacePath, '.claude-plugin', 'marketplace.json');
    const fs = await import('node:fs');
    fs.rmSync(manifest);
    mkdirSyncReal(manifest);

    const result = await validateMarketplace(marketplacePath);

    assertSingleUnreadable(result, '.claude-plugin/marketplace.json', 'EISDIR');
  });

  it.skipIf(process.platform === 'win32' || process.getuid?.() === 0)(
    'reports a permission-denied marketplace.json as unreadable, not as invalid JSON',
    async () => {
      const marketplacePath = createTestMarketplace(getTempDir(), validMarketplaceData);
      const manifest = safePath.join(marketplacePath, '.claude-plugin', 'marketplace.json');
      const fs = await import('node:fs');
      fs.chmodSync(manifest, 0o000);
      try {
        const result = await validateMarketplace(marketplacePath);
        assertSingleUnreadable(result, '.claude-plugin/marketplace.json', 'EACCES');
      } finally {
        fs.chmodSync(manifest, 0o644);
      }
    },
  );

  it('should return error when marketplace.json fails schema validation', async () => {
    const tempDir = getTempDir();
    const marketplacePath = createTestMarketplace(tempDir, {
      name: 'test',
      // Missing required fields: owner, plugins
    });

    const result = await validateMarketplace(marketplacePath);

    expect(result.summary.errors).toBeGreaterThan(0);
    expect(result.issues.length).toBeGreaterThan(0);
    expect(
      result.issues.every((issue) => issue.code === 'MARKETPLACE_INVALID_SCHEMA'),
    ).toBe(true);
  });

  it('should return success with metadata for valid marketplace', async () => {
    const tempDir = getTempDir();
    const marketplacePath = createTestMarketplace(tempDir, {
      ...validMarketplaceData,
      description: 'A test marketplace',
      version: '1.0.0',
    });

    const result = await validateMarketplace(marketplacePath);

    assertValidationSuccess(result);
    expect(result.metadata?.name).toBe('test-marketplace');
    expect(result.metadata?.description).toBe('A test marketplace');
    expect(result.metadata?.version).toBe('1.0.0');
  });

  it('publishes how many entries the manifest declares, and how many are local', async () => {
    // A string `source` is a relative path into the marketplace's own tree; an
    // object `source` names a remote. The count and the source list are what
    // let a consumer tell "validated no plugin because none is local" from
    // "validated none of the ones that are" — the denominator `vat claude
    // marketplace validate` was missing when it reported success over an absent
    // `plugins/`.
    const tempDir = getTempDir();
    const marketplacePath = createTestMarketplace(tempDir, {
      ...validMarketplaceData,
      plugins: [
        { name: 'local-a', source: './plugins/local-a' },
        { name: 'local-b', source: './plugins/local-b' },
        { name: 'remote', source: { source: 'github', repo: 'org/remote' } },
      ],
    });

    const result = await validateMarketplace(marketplacePath);

    assertValidationSuccess(result);
    expect(result.metadata?.pluginEntries).toBe(3);
    // The SOURCES, not a count: a count lets a walk of the wrong directories
    // satisfy the denominator by number (`vat claude marketplace validate`
    // shipped that — an undeclared `plugins/b` counted for a declared `a`).
    // Verbatim, so the consumer resolves them against the root it chose.
    expect(result.metadata?.localPluginSources).toEqual([
      { name: 'local-a', source: './plugins/local-a' },
      { name: 'local-b', source: './plugins/local-b' },
    ]);
  });

  it.each([
    ['an absolute source', '/etc'],
    ['a backslash traversal', String.raw`plugins\..\..\x`],
  ])('refuses %s at the manifest, and publishes NO local sources for a consumer to walk', async (_label, source) => {
    // 🔑 `localPluginSources` is the list the CLI resolves against the root and
    // ENTERS. A source that leaves the root must never reach it: the manifest
    // is refused by name (field), the run is `error`, and there is no metadata
    // at all — so the consumer that keys off it cannot walk the good sibling
    // either, let alone the escaping one.
    const tempDir = getTempDir();
    const marketplacePath = createTestMarketplace(tempDir, {
      ...validMarketplaceData,
      plugins: [
        { name: 'ok', source: './plugins/ok' },
        { name: 'escapee', source },
      ],
    });

    const result = await validateMarketplace(marketplacePath);

    assertSingleError(result, 'MARKETPLACE_INVALID_SCHEMA');
    expect(result.issues[0]?.field).toBe('plugins.1.source');
    expect(result.issues[0]?.message).toContain('Claude Code');
    expect(result.metadata).toBeUndefined();
  });
});
