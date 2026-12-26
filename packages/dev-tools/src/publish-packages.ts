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
import { isVersionPublished, NPM_REGISTRY, type ReadRetry, type RegistryGet, registryGet, sleepMs, withRetry } from './npm-registry-guard.js';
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
  /** Publish one package; throws when npm does. */
  readonly publish: (pkg: PublishablePackage) => void;
}

function reason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Publish `pkg` unless npm has it at `version`. Returns why the run must stop, or which of the two it was. */
async function publishOne(
  pkg: PublishablePackage,
  { version, get, retry, publish }: PublishOptions,
): Promise<'alreadyOnNpm' | 'published' | { readonly failure: string }> {
  let onNpm: boolean;
  try {
    onNpm = await withRetry(() => isVersionPublished(get, pkg.name, version), retry);
  } catch (error) {
    return { failure: `could not ask npm whether ${pkg.name}@${version} is already published: ${reason(error)}` };
  }
  if (onNpm) return 'alreadyOnNpm';
  try {
    publish(pkg);
  } catch (error) {
    return { failure: `npm publish failed for ${pkg.name}: ${reason(error)}` };
  }
  return 'published';
}

/** Publish `queue` in order, adding to `done`, until it is empty or a package fails. */
async function publishQueue(
  queue: readonly PublishablePackage[],
  options: PublishOptions,
  done: { readonly alreadyOnNpm: string[]; readonly published: string[] },
): Promise<PublishOutcome> {
  const [pkg, ...rest] = queue;
  if (pkg === undefined) return { ...done, unconfirmed: [] };
  const result = await publishOne(pkg, options);
  if (typeof result === 'object') return { ...done, unconfirmed: queue.map((p) => p.name), failure: result.failure };
  done[result].push(pkg.name);
  return publishQueue(rest, options, done);
}

/** Publish what npm does not have yet, in order, stopping at the first failure. */
export async function publishPackages(options: PublishOptions): Promise<PublishOutcome> {
  const { packages, version } = options;
  // npm publishes the manifest's version, while the registry is asked about `version`.
  const mismatched = packages.filter((pkg) => pkg.manifest['version'] !== version);
  if (mismatched.length > 0) {
    const list = mismatched.map((pkg) => `${pkg.name} (${String(pkg.manifest['version'])})`).join(', ');
    throw new Error(`Nothing was published: asked for ${version}, but package.json disagrees for ${list}`);
  }
  return await publishQueue(packages, options, { alreadyOnNpm: [], published: [] });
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
    publish: (pkg) => {
      log(`\n📦 ${dryRun ? '[DRY-RUN] Would publish' : 'Publishing'} ${pkg.name}@${version} with tag @${releaseTag(version)}`, 'blue');
      if (!dryRun) npmPublish(pkg, version);
    },
  });

  const failed = outcome.failure !== undefined;
  if (dryRun) log('[DRY-RUN] Nothing was published; "published" below means "would be".', 'yellow');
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
