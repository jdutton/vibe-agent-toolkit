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
const PACKAGES: readonly PublishablePackage[] = ['a', 'b', 'c'].map((dir) => ({
  dir,
  name: `@x/${dir}`,
  manifest: { version: VERSION },
}));
const NAMES = PACKAGES.map((p) => p.name);
const [A, B, C] = ['@x/a', '@x/b', '@x/c'];
const OUTAGE = '503 Service Unavailable';

/** A registry holding, per package name, these versions; an `Error` is a read that fails; a name it lacks is a 404. */
function registry(state: Record<string, readonly string[] | Error>): RegistryGet {
  const byPath = new Map(Object.entries(state).map(([name, answer]) => [packumentPath(name), answer]));
  return (path) => {
    const answer = byPath.get(path);
    if (answer === undefined) return Promise.resolve();
    if (answer instanceof Error) return Promise.reject(answer);
    return Promise.resolve({ 'dist-tags': {}, versions: Object.fromEntries(answer.map((v) => [v, {}])) });
  };
}

/** Run the publish against `state`, `npm publish` failing for `failing`. Returns what npm was asked to publish, in order. */
async function run(
  state: Record<string, readonly string[] | Error>,
  options: { failing?: string; packages?: readonly PublishablePackage[]; asked?: string[] } = {},
): Promise<{ outcome: PublishOutcome; asked: string[]; waits: number[] }> {
  const asked = options.asked ?? [];
  const waits: number[] = [];
  const outcome = await publishPackages({
    packages: options.packages ?? PACKAGES,
    version: VERSION,
    get: registry(state),
    retry: {
      tries: 3,
      waitMs: 10,
      sleep: (ms) => {
        waits.push(ms);
        return Promise.resolve();
      },
    },
    publish: (pkg) => {
      asked.push(pkg.name);
      if (pkg.name === options.failing) throw new Error('npm exited 1');
    },
  });
  return { outcome, asked, waits };
}

describe('publishPackages', () => {
  it('publishes every package npm does not have at this version, in the order given', async () => {
    const { outcome, asked } = await run({ [A]: [OLDER], [B]: [OLDER] });
    expect(asked).toEqual(NAMES);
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

  it('retries a registry read, then stops: an outage is never "not on npm"', async () => {
    const { outcome, asked, waits } = await run({ [B]: new Error(OUTAGE) });
    expect(asked).toEqual([A]);
    expect(waits).toEqual([10, 10]);
    expect(outcome.unconfirmed).toEqual([B, C]);
    expect(outcome.failure).toContain(`could not ask npm whether ${B}@${VERSION} is already published`);
    expect(outcome.failure).toContain(OUTAGE);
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
