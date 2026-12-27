#!/usr/bin/env tsx
/**
 * Publish every public workspace package to npm, dependencies first.
 *
 * Resumable: a package already on npm at this version is skipped. No rollback:
 * trusted publishing does not cover `npm unpublish` or `npm deprecate`.
 *
 * Usage: bun run publish-packages VERSION [--dry-run]
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import semver from 'semver';

import { isEntrypoint, log, PROJECT_ROOT, safeExecSync } from './common.js';
import { NPM_REGISTRY, type NpmRelease, type ReadRetry, readRelease, type RegistryGet, registryGet, sleepMs, withRetry } from './npm-registry-guard.js';
import { publishedPackagesInDependencyOrder, type WorkspacePackage } from './workspace-graph.js';

export type PublishablePackage = Pick<WorkspacePackage, 'dir' | 'name' | 'manifest'>;

/** Package names by what happened to them; `failure` is set exactly when the publish stopped early. */
export interface PublishOutcome {
  readonly alreadyOnNpm: readonly string[];
  readonly published: readonly string[];
  /** The package that failed and every one after it. */
  readonly unconfirmed: readonly string[];
  readonly failure?: string;
}

export interface PublishOptions {
  /** In publish order: dependencies first. */
  readonly packages: readonly PublishablePackage[];
  readonly version: string;
  readonly get: RegistryGet;
  readonly retry: ReadRetry;
  /** Decide everything, but never call `publish`: `published` is then what would be. */
  readonly dryRun: boolean;
  /** Publish one package; throws when npm does. */
  readonly publish: (pkg: PublishablePackage) => void;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Publish what npm does not have yet, in order, stopping at the first failure. Throws when it must not start. */
export async function publishPackages(options: PublishOptions): Promise<PublishOutcome> {
  const { packages, version, get, retry, dryRun, publish } = options;
  // npm publishes the manifest's version, while the registry is asked about `version`.
  const mismatched = packages.filter((pkg) => pkg.manifest['version'] !== version);
  if (mismatched.length > 0) {
    const list = mismatched.map((pkg) => `${pkg.name} (${String(pkg.manifest['version'])})`).join(', ');
    throw new Error(`Nothing was published: asked for ${version}, but package.json disagrees for ${list}`);
  }

  const tag = releaseTag(version);
  const read = async (pkg: PublishablePackage): Promise<{ pkg: PublishablePackage } & NpmRelease> => {
    try {
      return { pkg, ...(await withRetry(() => readRelease(get, pkg.name, version, tag), retry)) };
    } catch (error) {
      throw new Error(`Nothing was published: could not read ${pkg.name} from npm: ${reason(error)}`, { cause: error });
    }
  };
  const releases = await Promise.all(packages.map(read));

  const ahead = releases.filter(({ tagged }) => tagged !== undefined && semver.gt(tagged, version));
  if (ahead.length > 0) {
    const list = ahead.map(({ pkg, tagged }) => `${pkg.name} (${tag} = ${String(tagged)})`).join(', ');
    throw new Error(`Nothing was published: a release newer than ${version} is out, and this would move ${tag} back for ${list}`);
  }

  const alreadyOnNpm = releases.filter(({ onNpm }) => onNpm).map(({ pkg }) => pkg.name);
  const missing = releases.filter(({ onNpm }) => !onNpm).map(({ pkg }) => pkg);
  const published: string[] = [];
  for (const pkg of missing) {
    try {
      if (!dryRun) publish(pkg);
    } catch (error) {
      const unconfirmed = missing.slice(published.length).map(({ name }) => name);
      return { alreadyOnNpm, published, unconfirmed, failure: `npm publish failed for ${pkg.name}: ${reason(error)}` };
    }
    published.push(pkg.name);
  }
  return { alreadyOnNpm, published, unconfirmed: [] };
}

/** What to tell the maintainer. */
export function outcomeLines(outcome: PublishOutcome, version: string): string[] {
  const { alreadyOnNpm, published, unconfirmed, failure } = outcome;
  if (failure === undefined) {
    return [`✅ ${version}: ${published.length} published, ${alreadyOnNpm.length} already on npm`];
  }
  const list = (names: readonly string[]): string => (names.length === 0 ? 'none' : names.join(', '));
  return [
    `❌ Publish stopped: ${failure}`,
    `   On npm at ${version}: ${list([...alreadyOnNpm, ...published])}`,
    `   Not confirmed on npm: ${list(unconfirmed)}`,
    '   Fix the cause, then re-run this job (or this command): it skips what is on npm and publishes the rest.',
    '   If npm said the version already exists, its registry has not caught up yet: wait a few minutes first.',
  ];
}

/** The dist-tag a version is published under. */
export function releaseTag(version: string): 'latest' | 'next' {
  return semver.prerelease(version) === null ? 'latest' : 'next';
}

function npmPublish(pkg: PublishablePackage, version: string): void {
  const args = ['publish', '--access', 'public', '--tag', releaseTag(version)];
  // Trusted publishing would add provenance itself, but drops it silently when it cannot; the flag fails instead.
  if (process.env['GITHUB_ACTIONS']) args.push('--provenance');
  safeExecSync('npm', args, { cwd: safePath.join(PROJECT_ROOT, 'packages', pkg.dir), stdio: 'inherit' });
}

async function main(argv: readonly string[]): Promise<number> {
  const dryRun = argv.includes('--dry-run');
  const [version, ...extra] = argv.filter((arg) => arg !== '--dry-run');
  if (version === undefined || extra.length > 0 || semver.valid(version) === null) {
    console.error('Usage: publish-packages.ts VERSION [--dry-run]');
    return ExitCode.ERROR;
  }

  const outcome = await publishPackages({
    packages: publishedPackagesInDependencyOrder(PROJECT_ROOT),
    version,
    get: registryGet(NPM_REGISTRY),
    retry: { tries: 3, waitMs: 5000, sleep: sleepMs },
    dryRun,
    publish: (pkg) => {
      log(`\n📦 Publishing ${pkg.name}@${version} with tag @${releaseTag(version)}`, 'blue');
      npmPublish(pkg, version);
    },
  });

  const failed = outcome.failure !== undefined;
  if (dryRun) {
    log(`[DRY-RUN] Nothing was published. Would publish with tag @${releaseTag(version)}: ${outcome.published.join(', ') || 'none'}`, 'yellow');
    return ExitCode.OK;
  }
  for (const line of outcomeLines(outcome, version)) log(line, failed ? 'red' : 'green');
  return failed ? ExitCode.ERROR : ExitCode.OK;
}

if (isEntrypoint(import.meta.url)) {
  try {
    process.exitCode = await main(process.argv.slice(2));
  } catch (error) {
    log(`❌ ${reason(error)}`, 'red');
    process.exitCode = ExitCode.ERROR;
  }
}
