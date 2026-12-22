/**
 * The I/O boundary at run time: four real commands of the built CLI run under the lab's io counter
 * (`lab/dist/facets/io/counter.cjs`), and what Node saw is held against what the source says.
 *
 * 1. No VAT file outside `io/<area>/primitives.ts` calls `node:fs` or `node:child_process` without
 *    an entry for it: the source scan has no blind spot these commands reach.
 * 2. Each `io.fs.*` and `io.process.*` operation counter equals the calls the primitives made.
 *
 * Outside the equality, because the counter cannot see them:
 * - what a primitive does through an open FileHandle (its stat, reads, writes and chmod). A command
 *   that opens one may count more of those than the lab saw, never fewer;
 * - the git processes `@vibe-validate/git` starts itself. One call of it is one count, so the spawns
 *   lie between the primitives' own and those plus the library's;
 * - PATH searches, module resolution, dynamic imports, bytes and places, which are no `node:fs` call.
 *
 * No command here reaches {@link NOT_EXERCISED}, nor the primitives `opendirNamesSync`, `rmSync`,
 * `rmdir`, `unlink`, `mkdtemp`, `symlinkSync`, `spawnSync` and `zipOfLocalFolder`.
 *
 * Worker threads: the counter loads in them and writes a dump per thread, but only for a thread that
 * closes itself. A parked or terminated one writes none, and two closing together can write one file
 * name. So `skills build` runs with one parse thread, never parked, that files its own cache entries:
 * its primitives' calls and the counts it sent its parent are both in the equality. The others run as
 * shipped, where a parse thread calls no primitive and a lost dump moves nothing.
 *
 * Every command has its own home, Claude directory, temp directory and cache under one scratch
 * directory. System tier: it runs the built CLI, once over this repository's `docs/`.
 */

import { spawn } from 'node:child_process';
import { cpSync, readdirSync, readFileSync } from 'node:fs';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { runGitOrThrow } from '@vibe-agent-toolkit/utils/git';
import { createSymlink, mkdirSyncReal, resolveFromImportMeta, symlinkCapability, VAT_CACHE_DIR_ENV, WORK_COUNTERS_ENV } from '@vibe-agent-toolkit/utils/io';
import { buildHostileTree, createTempDir, NODE_EXECUTABLE, plantFiles, removeTempDir, underTemp } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { type IoDump, readDumps } from '../../../lab/src/facets/io/dump.js';
import { readWorkDumps } from '../../../lab/src/facets/work/dump.js';
import { type CallSite, countReadings, directIo, memberFindings } from '../../src/io-boundary/attribution.js';
import { IO_BOUNDARY_PERMANENT } from '../../src/io-boundary/permanent.js';
import { IO_BOUNDARY_TEMPORARY } from '../../src/io-boundary/temporary-entries.generated.js';
import { packageSources } from '../../src/package-sources.js';

const REPO_ROOT = resolveFromImportMeta(import.meta.url, '..', '..', '..', '..');
const VAT = safePath.join(REPO_ROOT, 'packages/cli/dist/bin.js');
const COUNTER = safePath.join(REPO_ROOT, 'packages/lab/dist/facets/io/counter.cjs');
const SKILLS_FIXTURE = safePath.join(REPO_ROOT, 'packages/cli/test/fixtures/skills-minimal');
const PRIMITIVE_SOURCE = /^packages\/utils\/src\/io\/[^/]+\/primitives\.ts$/;
const PRIMITIVE_SITE = /packages\/utils\/dist\/io\/[^/]+\/primitives\.js:/;

const VALIDATE = 'resources validate docs/';
const AUDIT = 'audit, over the hostile tree';
const BUILD = 'skills build, over an earlier output';
const INSTALL = 'claude plugin install, into a temp home';
const NAMES = [VALIDATE, AUDIT, BUILD, INSTALL] as const;
type Name = (typeof NAMES)[number];

/** Operations none of the four performs: `existsSync` answers only a missing asset reference. */
const NOT_EXERCISED = ['io.fs.access'];
/** Performed only where the fixtures can hold a link. */
const NEED_A_LINK = new Set(['io.fs.readlink', 'io.fs.symlink']);

interface Command {
  readonly args: readonly string[];
  readonly cwd: string;
  /** The exit codes that mean it ran to its verdict. */
  readonly exits: readonly number[];
  readonly env: Readonly<Record<string, string>>;
}

interface Run {
  readonly status: number | null;
  readonly stderr: string;
  /** Its home directory. */
  readonly home: string;
  readonly sites: readonly CallSite[];
  readonly counters: ReadonlyMap<string, number>;
  /** How many dumps, one per process or thread, hold a call from a primitive. */
  readonly dumpsWithPrimitives: number;
}

/** Null where this machine cannot make a link. */
const links = symlinkCapability();
let scratch = '';
let hostile: ReturnType<typeof buildHostileTree> | undefined;
const runs = new Map<Name, Run>();

/** Plant what the commands read under `base`. */
function plantCommands(base: string): Readonly<Record<Name, Command>> {
  const [hostileBase, skills, plugin] = ['hostile', 'skills', 'package'].map((name) => safePath.join(base, name)) as [string, string, string];
  mkdirSyncReal(hostileBase);
  hostile = buildHostileTree(hostileBase);
  plantFiles(hostile.root, { 'skills/plain/SKILL.md': '---\nname: plain\ndescription: A planted skill the audit has to read\n---\n\n# Plain\n' });

  cpSync(SKILLS_FIXTURE, skills, { recursive: true });
  plantFiles(skills, { '.gitignore': 'dist/\n', 'dist/skills/test-skill-1/SKILL.md': '# An earlier build\n' });
  runGitOrThrow(['init', '-q'], { cwd: skills });
  runGitOrThrow(['add', '-A'], { cwd: skills });

  const published = 'dist/.claude/plugins/marketplaces/market/plugins/plugin';
  plantFiles(plugin, {
    'package.json': JSON.stringify({ name: '@test/plugin', version: '1.2.3' }),
    [`${published}/plugin.json`]: JSON.stringify({ name: 'plugin', version: '1.2.3' }),
    [`${published}/skills/one/SKILL.md`]: '# One\n',
  });
  if (links !== null) createSymlink(links, 'SKILL.md', safePath.join(underTemp(plugin, base), published, 'skills/one/link.md'), 'file');

  return {
    [VALIDATE]: { args: ['resources', 'validate', 'docs/'], cwd: REPO_ROOT, exits: [0, 1], env: {} },
    [AUDIT]: { args: ['audit', hostile.root], cwd: base, exits: [0, 1], env: {} },
    [BUILD]: {
      args: ['skills', 'build'],
      cwd: skills,
      exits: [0],
      // One thread that writes the cache itself; a timed run parks none.
      env: { VAT_PARSE_TRANSPORT: 'cache', VAT_PARSE_POOL_MIN_MISSES: '1', VAT_PARSE_POOL_SIZE: '1', VAT_PARSE_TIMING: safePath.join(base, 'parse-timing') },
    },
    [INSTALL]: { args: ['claude', 'plugin', 'install', plugin], cwd: base, exits: [0], env: {} },
  };
}

/** Run one command with a home, temp directory and cache of its own, and read what it dumped. */
async function measure({ args, cwd, env }: Command, own: string): Promise<Run> {
  const dir = (name: string): string => safePath.join(own, name);
  for (const name of ['home/.claude', 'tmp', 'cache', 'io', 'work']) mkdirSyncReal(dir(name), { recursive: true });
  // A checkout owned by another account is refused without it, and the real one's is out of reach.
  plantFiles(dir('home'), { '.gitconfig': '[safe]\n\tdirectory = *\n' });
  const child = spawn(NODE_EXECUTABLE, [VAT, ...args], {
    cwd,
    env: {
      ...process.env,
      ...env,
      HOME: dir('home'),
      USERPROFILE: dir('home'),
      CLAUDE_CONFIG_DIR: dir('home/.claude'),
      TMPDIR: dir('tmp'),
      TEMP: dir('tmp'),
      TMP: dir('tmp'),
      [VAT_CACHE_DIR_ENV]: dir('cache'),
      [WORK_COUNTERS_ENV]: dir('work'),
      VAT_LAB_IO_LOG: dir('io'),
      NODE_OPTIONS: `--require "${COUNTER}"`,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
  });
  let stderr = '';
  child.stderr.setEncoding('utf-8').on('data', (chunk: string) => { stderr += chunk; });
  const status = await new Promise<number | null>((resolve, reject) => {
    child.once('error', reject);
    child.once('close', resolve);
  });

  const [io, work] = await Promise.all([readDumps(dir('io'), { instrumentRoot: REPO_ROOT, subjectPath: own }), readWorkDumps(dir('work'))]);
  if (!io.ok) throw new Error(`${args.join(' ')}: ${io.refusal}\n${stderr}`);
  if (!work.ok) throw new Error(`${args.join(' ')}: ${work.refusal}\n${stderr}`);
  const dumps = readdirSync(dir('io')).map((file) => JSON.parse(readFileSync(safePath.join(dir('io'), file), 'utf-8')) as IoDump);
  return {
    status,
    stderr,
    home: dir('home'),
    sites: io.merged.sites,
    counters: new Map(work.merged.counters.map(({ name, count }) => [name, count])),
    dumpsWithPrimitives: dumps.filter(({ rows }) => rows.some(({ site }) => PRIMITIVE_SITE.test(toForwardSlash(site)))).length,
  };
}

const builtFiles = new Map<string, readonly string[]>();

/** One line of a built file, which is read once. */
function builtLine(file: string, line: number): string {
  let lines = builtFiles.get(file);
  if (lines === undefined) {
    lines = readFileSync(safePath.join(REPO_ROOT, file), 'utf-8').split('\n');
    builtFiles.set(file, lines);
  }
  const text = lines[line - 1];
  if (text === undefined) throw new Error(`${file} has no line ${String(line)}: it was rebuilt while the commands ran`);
  return text;
}

function runOf(name: Name): Run {
  const run = runs.get(name);
  if (run === undefined) throw new Error(`'${name}' was not run`);
  return run;
}

describe('the I/O boundary at run time', () => {
  beforeAll(async () => {
    scratch = createTempDir('vat-io-attribution-');
    const commands = plantCommands(scratch);
    // Together: each counts its own process and writes only its own directories.
    await Promise.all(NAMES.map(async (name, index) => {
      const command = commands[name];
      const run = await measure(command, safePath.join(scratch, `run-${String(index)}`));
      if (run.status === null || !command.exits.includes(run.status)) throw new Error(`vat ${command.args.join(' ')} exited ${String(run.status)}:\n${run.stderr}`);
      runs.set(name, run);
    }));
  });

  afterAll(() => {
    hostile?.cleanup();
    if (scratch !== '') removeTempDir(scratch);
  });

  it.each(NAMES)('%s: every direct call is from a listed file', (name) => {
    const { sites } = runOf(name);
    const inputs = { sites, builtLine, temporary: IO_BOUNDARY_TEMPORARY, permanent: IO_BOUNDARY_PERMANENT };

    expect(directIo(inputs).findings).toEqual([]);
    // Not blind: without the lists the same calls are findings.
    expect(directIo({ ...inputs, temporary: {}, permanent: [] }).findings).not.toEqual([]);
  });

  it.each(NAMES)('%s: each io counter equals the calls the primitives made', (name) => {
    const { sites, counters } = runOf(name);

    expect(countReadings({ sites, counters, builtLine }).findings).toEqual([]);
    // Not blind: one lstat more than was counted is a finding.
    const oneMore = new Map(counters).set('io.fs.lstat', (counters.get('io.fs.lstat') ?? 0) + 1);
    expect(countReadings({ sites, counters: oneMore, builtLine }).findings).toEqual([expect.stringContaining('io.fs.lstat: counted')]);
  });

  it('a parse thread is in the equality: its own primitives made some of the calls', () => {
    expect(runOf(BUILD).dumpsWithPrimitives).toBeGreaterThan(1);
  });

  it('the install wrote to the home it was given', () => {
    const registry = readFileSync(safePath.join(runOf(INSTALL).home, '.claude/plugins/installed_plugins.json'), 'utf-8');

    expect(registry).toContain('plugin@market');
  });

  it('together they perform every operation but the ones named here', () => {
    const readings = NAMES.flatMap((name) => countReadings({ ...runOf(name), builtLine }).readings);
    const performed = new Set(readings.filter(({ counted }) => (counted ?? 0) > 0).map(({ op }) => op));
    const never = [...new Set(readings.map(({ op }) => op))].filter((op) => !performed.has(op));

    expect(links === null ? never.filter((op) => !NEED_A_LINK.has(op)) : never).toEqual(NOT_EXERCISED);
  });

  it('every node member a primitive calls has a counter, and no other is stated', () => {
    expect(memberFindings(new Map([...packageSources()].filter(([file]) => PRIMITIVE_SOURCE.test(file))))).toEqual([]);
  });
});
