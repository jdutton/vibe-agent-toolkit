/**
 * `vatCacheNamespace` reads VAT's OWN `package.json` for the version. The
 * `no-blind-catch` split: a manifest that is not at a candidate path is "try
 * the next"; a manifest that IS there but the OS refuses, or that is not JSON,
 * is a broken install and must not quietly become the `unknown` namespace —
 * which would file every cache entry under a bucket no other build reads.
 *
 * Its own file because the mock is module-wide: `node:fs` is replaced for every
 * module this file imports, and the memo inside `vatCacheNamespace` has to be
 * defeated with `vi.resetModules()` before each import. The mock replaces the
 * default object too: the io module calls the kernel through it.
 */

import type * as NodeFs from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

type ManifestBehaviour = 'real' | { readonly throws: unknown };

const manifest = vi.hoisted(() => ({ behaviour: 'real' as ManifestBehaviour }));

vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof NodeFs>();
  // One implementation behind `readFileSync`'s overloads: its widest overload's
  // options, and the cast is the overload set itself.
  const readFileSync = ((path: NodeFs.PathOrFileDescriptor, options?: Parameters<typeof actual.readFileSync>[1]) => {
    if (manifest.behaviour !== 'real' && String(path).endsWith('package.json')) {
      throw manifest.behaviour.throws;
    }
    return actual.readFileSync(path, options);
  }) as typeof actual.readFileSync;
  const patched = { ...actual, readFileSync };
  return { ...patched, default: patched };
});

async function namespaceFromFreshModule(): Promise<string> {
  vi.resetModules();
  const { vatCacheNamespace } = await import('../src/cache-namespace.js');
  return vatCacheNamespace();
}

describe('vatCacheNamespace — the manifest read', () => {
  beforeEach(() => {
    manifest.behaviour = 'real';
  });

  afterEach(() => {
    manifest.behaviour = 'real';
  });

  it('reads the version from the real manifest (positive control)', async () => {
    expect(await namespaceFromFreshModule()).toMatch(/^\d+\.\d+\.\d+/u);
  });

  it('reads one manifest once, as a file of VAT\'s own install', async () => {
    vi.resetModules();
    // The counters of the module graph the fresh import builds, not of the one this file loaded.
    const { withPlaceKindSnapshot } = await import('@vibe-agent-toolkit/utils/io');
    const { ioMovedBy } = await import('@vibe-agent-toolkit/utils/testing');
    const { ownManifest } = await import('../src/cache-namespace.js');
    const elsewhere = withPlaceKindSnapshot(safePath.resolve('no-such-project-root'), () => ioMovedBy(() => [ownManifest(), ownManifest()]));

    const moved = await elsewhere;
    // `src/` holds no manifest, so the first candidate is found beside it: one read.
    expect(moved).toMatchObject({ 'io.fs.reads': 1, 'io.place.vatInstall': 1, 'io.place.unintended': 0, 'io.place.purposeMismatch': 0 });
  });

  it('falls through to "unknown" only when NO candidate manifest is there', async () => {
    manifest.behaviour = { throws: Object.assign(new Error('ENOENT: no such file'), { code: 'ENOENT' }) };

    expect(await namespaceFromFreshModule()).toMatch(/^unknown/u);
  });

  it('throws when the OS refuses the manifest, rather than filing the cache under "unknown"', async () => {
    const refusal = Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
    manifest.behaviour = { throws: refusal };

    await expect(namespaceFromFreshModule()).rejects.toBe(refusal);
  });

  it('throws when the manifest is not JSON', async () => {
    const corrupt = new SyntaxError('Unexpected token in JSON');
    manifest.behaviour = { throws: corrupt };

    await expect(namespaceFromFreshModule()).rejects.toBe(corrupt);
  });
});
