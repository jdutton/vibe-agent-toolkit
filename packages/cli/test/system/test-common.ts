/**
 * Common imports and utilities for system tests
 * Extracts common setup to reduce duplication across test files
 */

import type { ChildProcess, SpawnOptionsWithoutStdio, SpawnSyncReturns } from 'node:child_process';
import { spawn as nodeSpawn } from 'node:child_process';
import * as fs from 'node:fs';
import { dirname as pathDirname, join as pathJoin, resolve as pathResolve } from 'node:path';
import { fileURLToPath as urlFileURLToPath, pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { killProcessTree } from '@vibe-agent-toolkit/utils/process';
import { createTempDir, removeTempDir, tempDirTracker } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, expect, onTestFinished } from 'vitest';
import { getCurrentTest } from 'vitest/suite';
import * as yaml from 'yaml';

// Re-export commonly used functions
export { spawnSync } from 'node:child_process';
export * as fs from 'node:fs';
export { dirname } from 'node:path';
export const join = safePath.join.bind(safePath);
export { fileURLToPath } from 'node:url';
export { describe, expect } from 'vitest';
export { safePath } from '@vibe-agent-toolkit/utils';

/**
 * Get bin path from current test file location
 */
export function getBinPath(testFileUrl: string): string {
  const testDir = pathDirname(urlFileURLToPath(testFileUrl));
  return pathResolve(testDir, '../../dist/bin.js');
}

/**
 * Get wrapper path from current test file location
 */
export function getWrapperPath(testFileUrl: string): string {
  const testDir = pathDirname(urlFileURLToPath(testFileUrl));
  return pathResolve(testDir, '../../dist/bin/vat.js');
}

/**
 * Get fixture path from current test file location
 * @param testFileUrl - import.meta.url from the test file
 * @param fixtureName - Name of the fixture directory (e.g., 'skills-minimal')
 * @returns Absolute path to the fixture directory
 */
export function getFixturePath(testFileUrl: string, fixtureName: string): string {
  const testDir = pathDirname(urlFileURLToPath(testFileUrl));
  return pathResolve(testDir, '../fixtures', fixtureName);
}

/**
 * Get the monorepo root from current test file location (test files live at
 * packages/cli/test/system/, so the root is 4 levels up). Resolving relative to
 * the test file — not process.cwd() — keeps this correct whether vitest is
 * invoked from the monorepo root or from packages/cli directly.
 * @param testFileUrl - import.meta.url from the test file
 */
/**
 * The `nodeArgs` that load the in-process fault injector into a spawned binary before it runs
 * (`VAT_FAULT_FS` says what to fail). A `file:` URL, never a path: node's `--import` reads a
 * Windows absolute path's drive letter as a URL scheme and refuses to load it.
 */
export function faultPreloadArgs(testFileUrl: string): readonly string[] {
  const preload = safePath.join(getMonorepoRoot(testFileUrl), 'packages', 'utils', 'dist', 'testing', 'fault-fs-preload.js');
  return ['--import', pathToFileURL(preload).href];
}

export function getMonorepoRoot(testFileUrl: string): string {
  const testDir = pathDirname(urlFileURLToPath(testFileUrl));
  return pathResolve(testDir, '../../../..');
}

/**
 * Create a temporary directory for testing
 * Automatically generates a unique directory name
 */
export function createTestTempDir(prefix: string): string {
  return createTempDir(prefix);
}

/**
 * Write a tree of files under `dir`: each key a `/`-separated path relative to
 * it, each value the file's UTF-8 content. Parent directories are created.
 */
export function writeFileTree(dir: string, files: Readonly<Record<string, string>>): void {
  for (const [relative, content] of Object.entries(files)) {
    const target = safePath.join(dir, relative);
    mkdirSyncReal(pathDirname(target), { recursive: true });
    fs.writeFileSync(target, content, 'utf-8');
  }
}

/** A project config that collects every markdown file and every `skills/<name>/SKILL.md`. */
export const MARKDOWN_AND_SKILLS_CONFIG =
  'resources:\n  include:\n    - "**/*.md"\nskills:\n  include:\n    - "skills/**/SKILL.md"\n';

/**
 * The smallest tree a store-unavailable suite needs: a README and one skill that both link one doc,
 * under {@link MARKDOWN_AND_SKILLS_CONFIG}, so every phase enumerates.
 */
export function oneDocOneSkillTree(): Readonly<Record<string, string>> {
  return {
    'vibe-agent-toolkit.config.yaml': MARKDOWN_AND_SKILLS_CONFIG,
    'README.md': '# Corpus\n\nSee [the guide](./docs/guide.md).\n',
    'docs/guide.md': '# Guide\n',
    'skills/one/SKILL.md': `${createSkillMarkdown('one')}\nSee [the guide](../../docs/guide.md).\n`,
  };
}

/**
 * Clean up a temporary directory.
 *
 * `force: true` already tolerates a directory that is gone, and the retries
 * are Node's own remedy for the transient `EBUSY` / `EPERM` a just-closed
 * handle produces on Windows. Anything left after that is a real failure of
 * the teardown, and a teardown that swallows it hides a leaking fixture.
 */
export function cleanupTestTempDir(tempDir: string): void {
  removeTempDir(tempDir);
}

/**
 * Create a tracked temp dir factory for use in test suites.
 *
 * Returns a `createTempDir` function that tracks created directories, and a
 * `cleanupTempDirs` function that removes them all. Use this instead of
 * duplicating the tracking boilerplate in every suite setup function.
 *
 * @example
 * ```typescript
 * const { createTempDir, cleanupTempDirs } = createTempDirTracker(TEMP_DIR_PREFIX);
 * afterEach(() => cleanupTempDirs());
 * ```
 */
export function createTempDirTracker(prefix: string): {
  createTempDir: () => string;
  cleanupTempDirs: () => void;
} {
  const tracker = tempDirTracker(prefix);
  return { createTempDir: tracker.create, cleanupTempDirs: tracker.cleanupAll };
}

/**
 * Create a test suite context with a resolved binPath and a temp dir tracker.
 *
 * Extracts the boilerplate that every framework-test suite needs:
 * - `let binPath: string` resolved in beforeAll
 * - `createTempDir / cleanupTempDirs` via createTempDirTracker
 *
 * Usage (call OUTSIDE `describe`, then reference inside `describe`):
 * ```typescript
 * const ctx = createSuiteContext(TEMP_DIR_PREFIX, import.meta.url);
 * describe('my suite', () => {
 *   beforeAll(ctx.setup);
 *   afterEach(ctx.cleanup);
 *   it('...', () => {
 *     const tempDir = ctx.createTempDir();
 *     const result = executeCli(ctx.binPath, [...]);
 *   });
 * });
 * ```
 */
export function createSuiteContext(
  prefix: string,
  testFileUrl: string,
): {
  binPath: string;
  setup: () => void;
  cleanup: () => void;
  createTempDir: () => string;
} {
  let binPath = '';
  const { createTempDir, cleanupTempDirs } = createTempDirTracker(prefix);

  return {
    get binPath() { return binPath; },
    setup() { binPath = getBinPath(testFileUrl); },
    cleanup: cleanupTempDirs,
    createTempDir,
  };
}

/**
 * Create an isolated package + home directory pair inside a temp dir.
 * Used by postinstall and uninstall tests that need a fake npm package context
 * and a fake Claude home directory.
 */
export function createPackageAndHomeContext(tempDir: string, packagePath = 'package'): {
  packageDir: string;
  fakeHome: string;
} {
  const packageDir = pathJoin(tempDir, packagePath);
  const fakeHome = pathJoin(tempDir, 'home');
  mkdirSyncReal(packageDir, { recursive: true });
  mkdirSyncReal(fakeHome, { recursive: true });
  return { packageDir, fakeHome };
}

/** {@link createPackageAndHomeContext} with the package where `npm install -g` puts one the user named. */
export function createInstalledPackageContext(tempDir: string, packageName: string): { packageDir: string; fakeHome: string } {
  return createPackageAndHomeContext(tempDir, pathJoin('prefix', 'lib', 'node_modules', packageName));
}

/** What npm tells the postinstall hook of the package {@link createInstalledPackageContext} placed at `packageDir`, its name unscoped. */
export function npmPostinstallEnv(packageDir: string, packageName: string): Record<string, string> {
  return {
    npm_config_global: 'true',
    npm_config_global_prefix: pathJoin(packageDir, '..', '..', '..'),
    npm_lifecycle_event: 'postinstall',
    npm_command: 'install',
    npm_package_name: packageName,
  };
}

/**
 * Write a test file with proper ESLint suppressions
 * Path is controlled by test code, so security warning is suppressed
 */
export function writeTestFile(filePath: string, content: string): void {
  fs.writeFileSync(filePath, content, 'utf-8');
}

/**
 * Merge base environment with overrides, deduplicating case-insensitive keys.
 *
 * On Windows, environment variable names are case-insensitive. A plain object spread
 * `{ ...process.env, npm_config_global: 'true' }` can produce an object with BOTH
 * `NPM_CONFIG_GLOBAL` (from process.env, uppercase as Windows stores it) AND
 * `npm_config_global` (our lowercase override) as *separate* JavaScript properties.
 * Node.js passes both to Windows `CreateProcess`, and its behavior for duplicate
 * case-insensitive names is undefined — the uppercase version from process.env
 * often wins, silently defeating our intended override.
 *
 * This function builds the merged env so that each case-insensitive key appears
 * exactly once, with the override value winning.
 */
function mergeEnvWithOverrides(overrides: Record<string, string>): NodeJS.ProcessEnv {
  // Start with process.env and then apply overrides, removing any existing
  // case-insensitive duplicate before setting each override value.
  const merged: NodeJS.ProcessEnv = { ...process.env };

  for (const [overrideKey, overrideValue] of Object.entries(overrides)) {
    // Remove any existing key that is case-insensitively equivalent to the override key
    // (handles Windows normalizing npm_config_global → NPM_CONFIG_GLOBAL).
    const lowerOverride = overrideKey.toLowerCase();
    for (const existingKey of Object.keys(merged)) {
      if (existingKey !== overrideKey && existingKey.toLowerCase() === lowerOverride) {
        delete merged[existingKey];
      }
    }
    merged[overrideKey] = overrideValue;
  }

  return merged;
}

/**
 * For a run that must reach a server on 127.0.0.1: the machine's own proxy, which the command would
 * otherwise use, is asked for nothing there. In both cases, because the lower-case name is read first.
 */
export const NO_PROXY_ENV = { NO_PROXY: '127.0.0.1', no_proxy: '127.0.0.1' } as const;

/** What a spawned command may print on either stream before it is killed, unless the caller states more. */
const DEFAULT_COLLECT_MAX_BUFFER = 10 * 1024 * 1024;

/** Where the process keeps {@link startedCommands}, so every evaluation of this module shares one set and one set of signal handlers. */
const STARTED_COMMANDS = Symbol.for('vibe-agent-toolkit.test.startedCommands');

/**
 * The signals that end a test process before any test teardown runs: a terminal's Ctrl-C (SIGINT,
 * to the whole foreground group, the test process included), vitest stopping a fork at the end of
 * a run or on cancel (SIGTERM, then SIGKILL 500 ms later, which nothing can catch), and a closed
 * terminal (SIGHUP). A started command leads its own process group, so none of these reach it.
 */
const ENDING_SIGNALS: readonly NodeJS.Signals[] = ['SIGINT', 'SIGTERM', 'SIGHUP'];

/** What a started command has printed so far, and whether its output has ended. */
interface CommandOutput {
  stdout: string;
  stderr: string;
  hasEnded: boolean;
}

/** The characters of each stream, and of the arguments, that {@link sayIfStillOpen} shows. */
const SHOWN_CHARACTERS = 4000;

/** Every command {@link spawnAndCollect} started that its teardown has not yet ended. */
const startedCommands = sharedStartedCommands();

/**
 * The process's one set of started commands, created with the handlers that end them on an
 * {@link ENDING_SIGNALS} signal: each ends every started command's group, then lets the signal do
 * what it would have (with no other listener left, it is raised again, now with its default
 * action). Installed once per process, however many test files evaluate this module.
 *
 * @returns The set
 */
function sharedStartedCommands(): Set<ChildProcess> {
  const holder = globalThis as unknown as Record<symbol, Set<ChildProcess> | undefined>;
  const existing = holder[STARTED_COMMANDS];
  if (existing !== undefined) return existing;
  const created = new Set<ChildProcess>();
  holder[STARTED_COMMANDS] = created;
  for (const signal of ENDING_SIGNALS) {
    const onSignal = (): void => {
      for (const started of created) endStartedCommand(started);
      process.off(signal, onSignal);
      if (process.listenerCount(signal) === 0) process.kill(process.pid, signal);
    };
    process.on(signal, onSignal);
  }
  // A SIGINT or SIGTERM sent to the vitest process alone (`kill <pid>`, a CI step cancelled) ends
  // it with `process.exit` and no fork is stopped or signalled; the fork learns of it only as its
  // IPC channel closing.
  process.once('disconnect', () => {
    for (const started of created) endStartedCommand(started);
  });
  return created;
}

/**
 * End `child` and every process it started, unless they have ended.
 *
 * Asked only while the child still runs: once it has exited and been reaped its pid is free, and
 * the operating system may hand it to an unrelated process at once (on POSIX, to an unrelated
 * process group's leader). So a grandchild still running after the child exited is not reached.
 *
 * The child leads its own process group (spawned `detached` on POSIX), so the one process-tree kill
 * ({@link killProcessTree}) reaches a grandchild the child started (`bun run vat` starts `node`);
 * on Windows it is `taskkill /T` by absolute path.
 *
 * @param child - A command {@link spawnAndCollect} started
 */
function endStartedCommand(child: ChildProcess): void {
  startedCommands.delete(child);
  if (child.exitCode !== null || child.signalCode !== null) return;
  killProcessTree(child, { groupLeader: true, throughChild: false });
}

/**
 * Whether Node has told this process that a command exited, which comes after the system stops
 * knowing its pid: what the teardown says of a command follows this, not the pid.
 *
 * @param pid - The pid of a command {@link spawnAndCollect} started whose test has not ended
 * @returns `true` once its exit has arrived
 */
export function startedCommandExited(pid: number): boolean {
  return [...startedCommands].some((child) => child.pid === pid && (child.exitCode !== null || child.signalCode !== null));
}

/** What ends the commands this file started outside a test. */
const endsWithFile: Array<() => void> = [];

/**
 * Say, when a test ends before its command's output has, what the command had done: a test that timed
 * out says only that it did. Nothing is said of a command whose output ended.
 *
 * @param child - A command {@link spawnAndCollect} started
 * @param output - What it has printed
 * @param startedAt - When it was started, by `performance.now()`
 */
function sayIfStillOpen(child: ChildProcess, output: CommandOutput, startedAt: number): void {
  if (output.hasEnded) return;
  const ending = child.exitCode ?? child.signalCode;
  const state = ending === null ? 'still running' : `exited with ${String(ending)}, its output still open`;
  const shown = (text: string): string => (text.length > SHOWN_CHARACTERS ? `[${String(text.length - SHOWN_CHARACTERS)} characters before] ${text.slice(-SHOWN_CHARACTERS)}` : text);
  console.error([
    `A command was ${state} after ${String(Math.round(performance.now() - startedAt))} ms, when its test ended: ${shown(child.spawnargs.join(' '))}`,
    `stdout (${String(output.stdout.length)} characters): ${shown(output.stdout)}`,
    `stderr (${String(output.stderr.length)} characters): ${shown(output.stderr)}`,
  ].join('\n'));
}

/**
 * Tie `child` to the test that started it: it ends when that test finishes, whether it passed,
 * failed or timed out (a timed-out test stops awaiting its command but never stopped the command).
 * A command started outside a test (`beforeAll`) ends when its file's tests do, below.
 *
 * @param child - A command {@link spawnAndCollect} just started
 * @param output - What it prints, for {@link sayIfStillOpen}
 */
function endWithItsTest(child: ChildProcess, output: CommandOutput): void {
  startedCommands.add(child);
  const startedAt = performance.now();
  const end = (): void => {
    sayIfStillOpen(child, output, startedAt);
    endStartedCommand(child);
  };
  if (getCurrentTest() === undefined) endsWithFile.push(end);
  else onTestFinished(end);
}

// Registered on the file that imports this module (each file evaluates it afresh), so a command a
// `beforeAll` started ends with that file. Not a worker `exit` handler: vitest stops its forks with
// SIGTERM, whose default action runs none, so a command left to it outlived the file.
afterAll(() => {
  for (const end of endsWithFile) end();
  // Deleting the entry being visited is safe in a Set's for-of.
  for (const started of startedCommands) endStartedCommand(started);
});

function spawnAndCollect(
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio,
  maxBuffer = DEFAULT_COLLECT_MAX_BUFFER,
): Promise<SpawnSyncReturns<string>> {

  return new Promise((resolvePromise) => {
    const child = nodeSpawn(command, args, { ...options, detached: process.platform !== 'win32' });
    const output: CommandOutput = { stdout: '', stderr: '', hasEnded: false };
    endWithItsTest(child, output);

    let stdoutBytes = 0;
    let stderrBytes = 0;
    let truncated = false;
    let spawnError: Error | undefined;

    const truncateIfNeeded = () => {
      if (truncated) return;
      if (stdoutBytes > maxBuffer || stderrBytes > maxBuffer) {
        truncated = true;
        child.kill();
      }
    };

    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');

    child.stdout?.on('data', (chunk: string) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf-8');
      output.stdout += chunk;
      truncateIfNeeded();
    });

    child.stderr?.on('data', (chunk: string) => {
      stderrBytes += Buffer.byteLength(chunk, 'utf-8');
      output.stderr += chunk;
      truncateIfNeeded();
    });

    child.on('error', (err) => {
      spawnError = err;
    });

    child.on('close', (status, signal) => {
      output.hasEnded = true;
      const { stdout, stderr } = output;
      const result: SpawnSyncReturns<string> = {
        pid: child.pid ?? 0,
        output: [null, stdout, stderr],
        stdout,
        stderr,
        status,
        signal,
      };
      if (spawnError) {
        result.error = spawnError;
      }
      resolvePromise(result);
    });
  });
}

/**
 * Execute CLI command and return result
 * Handles ESLint suppressions for test execution
 *
 * `nodeArgs` go to node itself, before the binary: `['--import', preload]` runs a module first.
 * `maxBuffer` is the bytes either stream may carry before the run is killed (10 MiB unless stated):
 * a caller whose document is measured larger states the measured size.
 */
export function executeCli(
  binPath: string,
  args: string[],
  options?: { cwd?: string; env?: Record<string, string>; nodeArgs?: readonly string[]; maxBuffer?: number }
): Promise<SpawnSyncReturns<string>> {
  return spawnAndCollect('node', [...(options?.nodeArgs ?? []), binPath, ...args], {
    cwd: options?.cwd,
    env: options?.env ? mergeEnvWithOverrides(options.env) : undefined,
  }, options?.maxBuffer);
}

/**
 * Execute CLI command and parse YAML output
 * Returns both the raw result and parsed YAML
 */
export async function executeCliAndParseYaml(
  binPath: string,
  args: string[],
  options?: { cwd?: string; env?: Record<string, string> }
): Promise<{
  result: SpawnSyncReturns<string>;
  parsed: Record<string, unknown>;
}> {
  const result = await executeCli(binPath, args, options);

  // Parse YAML output (use parseAllDocuments to handle document markers)
  const docs = yaml.parseAllDocuments(result.stdout).map((d) => d.toJSON() as Record<string, unknown>);
  const parsed = docs[0] ?? {};

  return { result, parsed };
}

/**
 * Run `vat skills build` then `vat claude plugin build` for a prepared temp
 * project, asserting both exit 0, and return the parsed plugin-build result.
 * Shared by every `claude-plugin-build-*.system.test.ts` fixture — they all
 * need the skills pool built before the plugin build can select from it.
 */
export async function buildSkillsThenPlugin(
  binPath: string,
  tempDir: string,
): Promise<{ result: SpawnSyncReturns<string>; parsed: Record<string, unknown> }> {
  const sb = await executeCliAndParseYaml(binPath, ['skills', 'build'], { cwd: tempDir });
  expect(sb.result.status).toBe(0);

  const pb = await executeCliAndParseYaml(binPath, ['claude', 'plugin', 'build'], { cwd: tempDir });
  expect(pb.result.status).toBe(0);
  return pb;
}

/**
 * Execute bun run vat command (for testing the wrapper)
 * Used specifically for bin-wrapper tests
 * @param testFileUrl - import.meta.url from the calling test file
 * @param args - Arguments to pass to vat command
 * @param options - Optional execution options
 */
export function executeBunVat(
  testFileUrl: string,
  args: string[],
  options?: { cwd?: string }
): Promise<SpawnSyncReturns<string>> {
  return spawnAndCollect('bun', ['run', 'vat', ...args], {
    cwd: options?.cwd ?? getMonorepoRoot(testFileUrl),
  });
}

/**
 * Build an env object that overrides the home directory for both Unix and Windows.
 *
 * `os.homedir()` reads different env vars depending on platform:
 *   - Unix/macOS → `HOME`
 *   - Windows    → `USERPROFILE`
 *
 * Always set both so tests that spawn child processes receive the fake home on
 * every platform. Pass the result as (or merge into) `options.env` whenever a
 * spawned process calls `os.homedir()` internally.
 *
 * @example
 * ```typescript
 * executeCli(binPath, args, {
 *   cwd: packageDir,
 *   env: { ...npmPostinstallEnv(packageDir, PACKAGE_NAME), ...fakeHomeEnv(fakeHome) },
 * });
 * ```
 */
export function fakeHomeEnv(fakeHome: string): Record<string, string> {
  return {
    HOME: fakeHome,
    // Windows: os.homedir() reads USERPROFILE, not HOME. Set both to ensure
    // the fake directory is used on all platforms.
    USERPROFILE: fakeHome,
    // Override CLAUDE_CONFIG_DIR so the CLI uses the fake home's .claude dir,
    // not any shell-level CLAUDE_CONFIG_DIR that may be set in the test runner's env.
    CLAUDE_CONFIG_DIR: pathJoin(fakeHome, '.claude'),
  };
}

/**
 * A scratch directory for one suite whose runs must not reach the real home,
 * Claude config or temp directory: `home/.claude` and `tmp` are created under
 * it, and {@link isolatedScratchEnv} points the CLI at them.
 *
 * @param prefix - The scratch directory's name prefix under the OS temp dir
 * @returns The scratch directory
 */
export function createIsolatedScratch(prefix: string): string {
  const scratch = fs.mkdtempSync(safePath.join(normalizedTmpdir(), prefix));
  mkdirSyncReal(safePath.join(scratch, 'home', '.claude'), { recursive: true });
  mkdirSyncReal(safePath.join(scratch, 'tmp'), { recursive: true });
  return scratch;
}

/**
 * The environment that aims a CLI run at an {@link createIsolatedScratch}
 * directory: `HOME`, `USERPROFILE`, `CLAUDE_CONFIG_DIR`, and the temp directory
 * under all three names — `TMPDIR` on POSIX; `TEMP`, then `TMP`, on Windows, where
 * setting `TMPDIR` alone left the run in the shared `%TEMP%`.
 *
 * @param scratch - The scratch directory
 * @returns The environment entries
 */
export function isolatedScratchEnv(scratch: string): Record<string, string> {
  const tmp = safePath.join(scratch, 'tmp');
  return { ...fakeHomeEnv(safePath.join(scratch, 'home')), TMPDIR: tmp, TEMP: tmp, TMP: tmp };
}

/**
 * Initialize a git working repo at `sourceRepo` with `bareRemote` configured as
 * `origin`, set test identity, and create a single initial commit on `main`
 * pushed to the remote so refs exist for subsequent tag operations.
 *
 * Caller must have already created both directories and run `git init --bare`
 * on `bareRemote`. This helper is shared by integration tests that need a real
 * git fixture (multi-plugin marketplace).
 */
export function initGitRepoWithRemote(sourceRepo: string, bareRemote: string): void {
  runGitOrThrow(['init', '-q', '-b', 'main'], { cwd: sourceRepo });
  runGitOrThrow(['config', 'user.email', 'test@test'], { cwd: sourceRepo });
  runGitOrThrow(['config', 'user.name', 'test'], { cwd: sourceRepo });
  runGitOrThrow(['remote', 'add', 'origin', bareRemote], { cwd: sourceRepo });
}

/**
 * Stage all files in `sourceRepo`, create an initial commit, and push `main`
 * to `origin`. Pairs with `initGitRepoWithRemote`.
 */
export function commitAllAndPushMain(sourceRepo: string): void {
  runGitOrThrow(['add', '-A'], { cwd: sourceRepo });
  runGitOrThrow(['commit', '-q', '-m', 'init'], { cwd: sourceRepo });
  runGitOrThrow(['push', '-q', 'origin', 'main'], { cwd: sourceRepo });
}

/**
 * Skills test fixture - VAT skill metadata (new format: just skill name strings)
 */
export interface TestVatSkill {
  name: string;
}

/**
 * Create package.json content for skills testing.
 * In the new API, vat.skills is a flat string array (just names for npm discoverability).
 * Build config comes from vibe-agent-toolkit.config.yaml, not package.json.
 *
 * @param packageName - Name of the package
 * @param skills - Array of skill configurations (only name is used)
 * @returns Package.json content as string
 */
export function createSkillsPackageJson(packageName: string, skills: TestVatSkill[]): string {
  return JSON.stringify({
    name: packageName,
    version: '1.0.0',
    vat: {
      version: '1.0',
      type: 'agent-bundle',
      skills: skills.map(s => s.name),
    },
  });
}

/**
 * Create a vibe-agent-toolkit.config.yaml content for skills build testing.
 * The new skills build reads globs from this config instead of package.json.
 *
 * @param includeGlobs - Glob patterns for finding SKILL.md files
 * @param excludeGlobs - Optional exclude patterns
 * @returns YAML config content as string
 */
export function createSkillsConfigYaml(
  includeGlobs: string[],
  excludeGlobs?: string[]
): string {
  let content = `skills:\n  include:\n`;
  for (const glob of includeGlobs) {
    content += `    - "${glob}"\n`;
  }
  if (excludeGlobs && excludeGlobs.length > 0) {
    content += `  exclude:\n`;
    for (const glob of excludeGlobs) {
      content += `    - "${glob}"\n`;
    }
  }
  return content;
}

/**
 * Create a SKILL.md markdown file content
 * @param skillName - Name of the skill
 * @param description - Optional description
 * @returns SKILL.md content
 */
export function createSkillMarkdown(skillName: string, description?: string): string {
  // Ensure description meets minimum length requirement (50 chars)
  const desc = description ?? `${skillName} - comprehensive test skill for validation and packaging`;
  return `---
name: ${skillName}
description: ${desc}
version: 1.0.0
---

# ${skillName}

This is ${description ?? 'a test skill'}.
`;
}

