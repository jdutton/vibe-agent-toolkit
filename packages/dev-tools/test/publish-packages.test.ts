/**
 * The publish step's decisions, offline: the registry is an injected
 * `RegistryGet` and `npm publish` an injected function, so nothing here can publish.
 */
import { describe, expect, it } from 'vitest';

import { packumentPath, type RegistryGet } from '../src/npm-registry-guard.js';
import {
  outcomeLines,
  type PublishablePackage,
  type PublishOutcome,
  publishPackages,
  releaseTag,
} from '../src/publish-packages.js';

const VERSION = '1.0.0-rc.2';
const OLDER = '1.0.0-rc.1';
const NEWER = '1.0.0-rc.3';
const STABLE = '1.0.0';
const packagesAt = (version: string): PublishablePackage[] =>
  ['a', 'b', 'c'].map((dir) => ({ dir, name: `@x/${dir}`, manifest: { version } }));
const PACKAGES = packagesAt(VERSION);
const NAMES = PACKAGES.map((p) => p.name);
const [A, B, C] = ['@x/a', '@x/b', '@x/c'];
const OUTAGE = '503 Service Unavailable';

/** What npm holds, per package name: versions, versions with dist-tags, or an `Error` for a read that fails. A name it lacks is a 404. */
type State = Record<string, readonly string[] | { versions: readonly string[]; tags: Record<string, string> } | Error>;

/** A registry holding `state`; every path read is added to `reads`. */
function registry(state: State, reads: string[]): RegistryGet {
  const byPath = new Map(Object.entries(state).map(([name, answer]) => [packumentPath(name), answer]));
  return (path) => {
    reads.push(path);
    const answer = byPath.get(path);
    if (answer === undefined) return Promise.resolve();
    if (answer instanceof Error) return Promise.reject(answer);
    const { versions, tags } = 'tags' in answer ? answer : { versions: answer, tags: {} };
    return Promise.resolve({ 'dist-tags': tags, versions: Object.fromEntries(versions.map((v) => [v, {}])) });
  };
}

/** Run the publish against `state`, `npm publish` failing for `failing`. Returns what npm was asked to publish, in order. */
async function run(
  state: State,
  options: { failing?: string; packages?: readonly PublishablePackage[]; asked?: string[]; reads?: string[]; version?: string; dryRun?: boolean } = {},
): Promise<{ outcome: PublishOutcome; asked: string[]; reads: string[] }> {
  const asked = options.asked ?? [];
  const reads = options.reads ?? [];
  const outcome = await publishPackages({
    packages: options.packages ?? PACKAGES,
    version: options.version ?? VERSION,
    dryRun: options.dryRun ?? false,
    get: registry(state, reads),
    retry: { tries: 3, waitMs: 10, sleep: () => Promise.resolve() },
    publish: (pkg) => {
      asked.push(pkg.name);
      if (pkg.name === options.failing) throw new Error('npm exited 1');
    },
  });
  return { outcome, asked, reads };
}

describe('publishPackages', () => {
  it('publishes every package npm does not have at this version, in the order given', async () => {
    const { outcome, asked, reads } = await run({ [A]: [OLDER], [B]: [OLDER] });
    expect(asked).toEqual(NAMES);
    expect(reads).toEqual(NAMES.map(packumentPath));
    expect(outcome).toEqual({ alreadyOnNpm: [], published: NAMES, unconfirmed: [] });
  });

  it('skips a package whose exact version is already on npm, so a re-run finishes a partial publish', async () => {
    const { outcome, asked } = await run({ [A]: [OLDER, VERSION], [B]: [OLDER], [C]: [OLDER] });
    expect(asked).toEqual([B, C]);
    expect(outcome).toEqual({ alreadyOnNpm: [A], published: [B, C], unconfirmed: [] });
  });

  it('stops at the first failed publish: nothing that depends on it goes out', async () => {
    const { outcome, asked } = await run({}, { failing: B });
    expect(asked).toEqual([A, B]);
    expect(outcome).toEqual({
      alreadyOnNpm: [],
      published: [A],
      unconfirmed: [B, C],
      failure: `npm publish failed for ${B}: npm exited 1`,
    });
  });

  it('publishes nothing when any package cannot be read: an outage is never "not on npm"', async () => {
    const asked: string[] = [];
    const reads: string[] = [];
    await expect(run({ [B]: new Error(OUTAGE) }, { asked, reads })).rejects.toThrow(`could not read ${B} from npm: ${OUTAGE}`);
    expect(asked).toEqual([]);
    expect(reads.filter((path) => path === packumentPath(B))).toHaveLength(3);
  });

  it('publishes nothing when a newer release already holds the tag, even with every package on npm', async () => {
    const superseded = { versions: [VERSION, NEWER], tags: { next: NEWER } };
    for (const state of [{ [C]: superseded }, { [A]: superseded, [B]: superseded, [C]: superseded }]) {
      const asked: string[] = [];
      await expect(run(state, { asked })).rejects.toThrow(`${C} (next = ${NEWER})`);
      expect(asked).toEqual([]);
    }
  });

  it('checks only the tag it would move: a stable release goes out while next is ahead', async () => {
    const ahead = { versions: [NEWER], tags: { latest: '0.9.0', next: '1.1.0-rc.1' } };
    const stable = { version: STABLE, packages: packagesAt(STABLE) };
    expect((await run({ [A]: ahead }, stable)).asked).toEqual(NAMES);
    await expect(run({ [A]: { versions: [], tags: { latest: '1.0.1' } } }, stable)).rejects.toThrow(`${A} (latest = 1.0.1)`);
  });

  it('asks npm to publish nothing on a dry run, and still says what it would publish', async () => {
    const { outcome, asked } = await run({ [A]: [VERSION] }, { dryRun: true });
    expect(asked).toEqual([]);
    expect(outcome).toEqual({ alreadyOnNpm: [A], published: [B, C], unconfirmed: [] });
  });

  it('refuses before publishing anything when a manifest carries another version', async () => {
    const asked: string[] = [];
    const packages = [...PACKAGES.slice(0, 2), { dir: 'c', name: C, manifest: { version: OLDER } }];
    await expect(run({}, { packages, asked })).rejects.toThrow(`${C} (${OLDER})`);
    expect(asked).toEqual([]);
  });
});

describe('outcomeLines', () => {
  it('names what is out, what is not, and that a re-run finishes the rest', () => {
    const text = outcomeLines(
      { alreadyOnNpm: [A], published: [B], unconfirmed: [C], failure: 'npm publish failed for @x/c: npm exited 1' },
      VERSION,
    ).join('\n');
    expect(text).toContain('npm publish failed for @x/c');
    expect(text).toContain(`On npm at ${VERSION}: ${A}, ${B}`);
    expect(text).toContain(`Not confirmed on npm: ${C}`);
    expect(text).toMatch(/re-run/i);
  });

  it('says none rather than leaving the list blank when nothing went out', () => {
    const text = outcomeLines({ alreadyOnNpm: [], published: [], unconfirmed: NAMES, failure: 'x' }, VERSION).join('\n');
    expect(text).toContain(`On npm at ${VERSION}: none`);
  });

  it('counts what this run published apart from what was already there', () => {
    const text = outcomeLines({ alreadyOnNpm: [A], published: [B, C], unconfirmed: [] }, VERSION).join('\n');
    expect(text).toContain('2 published');
    expect(text).toContain('1 already on npm');
  });
});

describe('releaseTag', () => {
  it('sends a prerelease to next and a stable release to latest', () => {
    expect(releaseTag('1.0.0-rc.1')).toBe('next');
    expect(releaseTag('1.0.0')).toBe('latest');
  });
});
