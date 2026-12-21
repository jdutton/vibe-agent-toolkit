/**
 * Unit tests for the QA snapshot's on-disk layout.
 *
 * Scope is `store.ts` only. `capture.ts` spawns processes and crawls a corpus,
 * which belongs in an integration test — a unit test that did it would be slow
 * and would fail for reasons that have nothing to do with the layout.
 *
 * The cases below are the ones where a *wrong* answer is worse than an error:
 * a stale artifact surviving a re-capture reads as "unchanged", a missing one
 * read as an empty string reads as a wholesale deletion, and a CRLF checkout
 * would diff against a macOS capture on every line.
 */

import { existsSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { diffSnapshots, installFaultFs, setupSyncTempDirSuite, snapshotTree } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { readSnapshot, snapshotPaths, writeSnapshot } from '../../src/qa-snapshot/store.js';
import {
  MANIFEST_FILENAME,
  type LaneManifestEntry,
  type SnapshotManifest,
} from '../../src/qa-snapshot/types.js';

const RESOURCES_ARTIFACT = 'oracle/enumeration.resources.txt';
const AUDIT_ARTIFACT = 'oracle/enumeration.audit.txt';
const PARSE_FACT_ARTIFACT = 'oracle/parse-facts.txt';

const RESOURCES_TEXT = '# enumeration-snapshot\nlane: resources\n';
const AUDIT_TEXT = '# enumeration-snapshot\nlane: audit\n';
const PARSE_FACT_TEXT = '# parse-fact-snapshot\nblobCount: 3\n';
const STRAY_TEXT = 'a file the user cares about\n';

const suite = setupSyncTempDirSuite('vat-qa-snapshot-store');

/**
 * A fresh, not-yet-created snapshot directory inside this test's temp dir.
 *
 * @returns An absolute path that does not exist yet
 */
function snapshotDir(): string {
  return safePath.join(suite.getTempDir(), 'snap');
}

/**
 * Absolute path of one artifact inside a snapshot directory.
 *
 * @param dir - The snapshot directory
 * @param name - Artifact path relative to it
 * @returns The absolute path
 */
function artifactPath(dir: string, name: string): string {
  return safePath.join(safePath.resolve(dir), name);
}

/**
 * A minimal lane manifest entry.
 *
 * @param laneId - Lane the entry describes
 * @param artifact - Artifact path it names
 * @returns The entry
 */
function laneEntry(laneId: LaneManifestEntry['laneId'], artifact: string): LaneManifestEntry {
  return {
    laneId,
    artifact,
    route: 'git-ls-files',
    orderPortable: true,
    enumeratedCount: 2,
    admittedCount: 2,
    collisionCount: 0,
    restatementDriftCount: 0,
    buildError: null,
  };
}

/**
 * A manifest with every required field filled in.
 *
 * @param overrides - Fields this test cares about
 * @returns The manifest
 */
function makeManifest(overrides: Partial<SnapshotManifest> = {}): SnapshotManifest {
  return {
    vatVersion: '0.0.0-test',
    cacheNamespace: '0.1.42',
    capturedAtIso: '2026-01-01T00:00:00.000Z',
    corpusRoot: '/corpus',
    corpusLabel: 'fixture',
    platform: 'linux',
    nodeVersion: 'v22.0.0',
    corpusGitHead: null,
    corpusGitDirty: null,
    lanes: [],
    parseFactArtifact: null,
    parseFactBlobCount: null,
    parseFactKeyDisagreementCount: null,
    warnings: [],
    ...overrides,
  };
}

/**
 * Write a one-lane snapshot, the shape most cases start from.
 *
 * @param dir - Snapshot directory to write
 * @returns Nothing
 */
async function writeOneLaneSnapshot(dir: string): Promise<void> {
  await writeSnapshot(
    dir,
    makeManifest({ lanes: [laneEntry('resources', RESOURCES_ARTIFACT)] }),
    new Map([[RESOURCES_ARTIFACT, RESOURCES_TEXT]]),
  );
}

describe('qa-snapshot store', () => {
  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(suite.beforeEach);

  it('names the manifest and the oracle artifact subdirectory', () => {
    const dir = snapshotDir();
    const root = safePath.resolve(dir);

    expect(snapshotPaths(dir)).toEqual({
      manifest: `${root}/${MANIFEST_FILENAME}`,
      oracleDir: `${root}/oracle`,
    });
  });

  it('round-trips a manifest and every artifact it names', async () => {
    const dir = snapshotDir();
    const manifest = makeManifest({
      lanes: [laneEntry('resources', RESOURCES_ARTIFACT)],
      parseFactArtifact: PARSE_FACT_ARTIFACT,
      parseFactBlobCount: 3,
      parseFactKeyDisagreementCount: 0,
    });
    const artifacts = new Map([
      [RESOURCES_ARTIFACT, RESOURCES_TEXT],
      [PARSE_FACT_ARTIFACT, PARSE_FACT_TEXT],
    ]);

    await writeSnapshot(dir, manifest, artifacts);
    const loaded = readSnapshot(dir);

    expect(loaded.dir).toBe(safePath.resolve(dir));
    expect(loaded.manifest).toEqual(manifest);
    expect(Object.fromEntries(loaded.artifacts)).toEqual(Object.fromEntries(artifacts));
  });

  it('normalizes CRLF artifacts to LF on read', async () => {
    const dir = snapshotDir();
    await writeOneLaneSnapshot(dir);

    writeFileSync(artifactPath(dir, RESOURCES_ARTIFACT), 'a\r\nb\r\n', 'utf8');

    expect(readSnapshot(dir).artifacts.get(RESOURCES_ARTIFACT)).toBe('a\nb\n');
  });

  it('refuses to write into a non-empty directory that is not a snapshot, and leaves it untouched', async () => {
    const dir = snapshotDir();
    mkdirSyncReal(dir, { recursive: true });
    const stray = safePath.join(safePath.resolve(dir), 'notes.txt');
    writeFileSync(stray, STRAY_TEXT, 'utf8');

    await expect(writeSnapshot(dir, makeManifest(), new Map())).rejects.toThrow(/not a snapshot directory/i);

    expect(readdirSync(safePath.resolve(dir))).toEqual(['notes.txt']);
    expect(readFileSync(stray, 'utf8')).toBe(STRAY_TEXT);
  });

  it('drops an artifact the new manifest does not name when re-writing a snapshot', async () => {
    const dir = snapshotDir();
    await writeSnapshot(
      dir,
      makeManifest({
        lanes: [laneEntry('resources', RESOURCES_ARTIFACT), laneEntry('audit', AUDIT_ARTIFACT)],
      }),
      new Map([
        [RESOURCES_ARTIFACT, RESOURCES_TEXT],
        [AUDIT_ARTIFACT, AUDIT_TEXT],
      ]),
    );
    expect(existsSync(artifactPath(dir, AUDIT_ARTIFACT))).toBe(true);

    await writeOneLaneSnapshot(dir);

    // A survivor would read to a later comparison as "unchanged".
    expect(existsSync(artifactPath(dir, AUDIT_ARTIFACT))).toBe(false);
    expect([...readSnapshot(dir).artifacts.keys()]).toEqual([RESOURCES_ARTIFACT]);
  });

  it('leaves the previous snapshot byte-equal when a re-capture cannot be written', async () => {
    const dir = snapshotDir();
    await writeOneLaneSnapshot(dir);
    const before = snapshotTree(safePath.resolve(dir));
    // The new artifacts are written into the oracle's staged tree beside it: refuse one there.
    const session = installFaultFs({
      within: safePath.resolve(dir),
      faults: [{ family: 'write', path: (path) => path.includes('/.oracle.vat-staged-'), errno: 'ENOSPC' }],
    });
    try {
      await expect(writeSnapshot(dir, makeManifest({ lanes: [laneEntry('audit', AUDIT_ARTIFACT)] }), new Map([[AUDIT_ARTIFACT, AUDIT_TEXT]])))
        .rejects.toMatchObject({ code: 'FS_FAULT' });
    } finally {
      session.restore();
    }

    expect(diffSnapshots(before, snapshotTree(safePath.resolve(dir)))).toEqual([]);
    expect([...readSnapshot(dir).artifacts.keys()]).toEqual([RESOURCES_ARTIFACT]);
  });

  it('refuses an artifact outside the oracle directory, writing nothing', async () => {
    const dir = snapshotDir();
    await expect(writeSnapshot(dir, makeManifest(), new Map([['loose.txt', 'x']]))).rejects.toThrow(/not under oracle\//);
    expect(existsSync(safePath.resolve(dir))).toBe(false);
  });

  it('refuses to load a snapshot whose manifest names a missing artifact, naming the file', async () => {
    const dir = snapshotDir();
    await writeSnapshot(
      dir,
      makeManifest({ lanes: [laneEntry('resources', RESOURCES_ARTIFACT)] }),
      new Map(),
    );

    expect(() => readSnapshot(dir)).toThrow(RESOURCES_ARTIFACT);
  });

  it('refuses a manifest from the build that still stamped a formatVersion', async () => {
    // The strict schema does this now, and does it without an integer anybody
    // had to move. Before, `formatVersion` sat in front of a blind
    // `parsed as SnapshotManifest` cast — so a manifest whose SHAPE was wrong
    // sailed through as long as the number matched.
    const dir = snapshotDir();
    await writeOneLaneSnapshot(dir);
    writeFileSync(
      snapshotPaths(dir).manifest,
      JSON.stringify({ ...makeManifest(), formatVersion: 2 }),
      'utf8',
    );

    expect(() => readSnapshot(dir)).toThrow(/formatVersion/);
    expect(() => readSnapshot(dir)).toThrow(/Not a manifest this build can read/);
  });

  it('refuses a manifest missing a field this build requires — the case the integer never caught', async () => {
    const dir = snapshotDir();
    await writeOneLaneSnapshot(dir);
    const withoutPlatform = Object.fromEntries(
      Object.entries(makeManifest()).filter(([key]) => key !== 'platform'),
    );
    writeFileSync(snapshotPaths(dir).manifest, JSON.stringify(withoutPlatform), 'utf8');

    expect(() => readSnapshot(dir)).toThrow(/platform/);
  });

  it('refuses a lane naming an enumeration route this build does not model', async () => {
    const dir = snapshotDir();
    await writeOneLaneSnapshot(dir);
    const manifest = makeManifest({ lanes: [laneEntry('resources', RESOURCES_ARTIFACT)] });
    writeFileSync(
      snapshotPaths(dir).manifest,
      JSON.stringify({
        ...manifest,
        lanes: manifest.lanes.map((lane) => ({ ...lane, route: 'telepathy' })),
      }),
      'utf8',
    );

    expect(() => readSnapshot(dir)).toThrow(/route/);
  });
});
