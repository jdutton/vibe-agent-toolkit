import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';

import { corpusScanCommand } from '../../src/commands/corpus/scan.js';
import { commitTestFixture } from '../test-helpers.js';

const META = {
  bucket: 'official',
  confidence: 'first-party',
  maturity: 'production',
} as const;

const CONFIG_FILE = 'vibe-agent-toolkit.config.yaml';
/** The `validation:` block an entry carries when a case asks for one. */
const OVERLAY = { severity: { LINK_MISSING_TARGET: 'ignore' } };

let workspace: string;
let seedPath: string;
let outDir: string;

function makeSkill(dir: string, descriptionWords: string): void {
  mkdirSyncReal(dir, { recursive: true });
  const skillName = basename(dir);
  writeFileSync(
    safePath.join(dir, 'SKILL.md'),
    `---\nname: ${skillName}\ndescription: ${descriptionWords}\n---\n\n# ${skillName}\n\nBody.\n`,
    'utf-8'
  );
}

/** What `process.exit` is stubbed to throw, so the command unwinds instead of ending the worker. */
const EXITED = 'process.exit called';

/**
 * Run the scan in-process, as the CLI would: it publishes its report on stdout
 * and ends on the code the report derives. Both are captured.
 */
async function runScan(seed: string, out: string, withReview = false): Promise<{ exitCode: number | undefined; document: Record<string, unknown> }> {
  const chunks: string[] = [];
  let exitCode: number | undefined;
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode = code;
    throw new Error(EXITED);
  }) as never);
  try {
    await expect(corpusScanCommand(seed, { out, withReview, debug: false })).rejects.toThrow(EXITED);
  } finally {
    stdout.mockRestore();
    exit.mockRestore();
  }
  return { exitCode, document: yaml.parse(chunks.join('')) as Record<string, unknown> };
}

function firstEntry(dir: string): string {
  const entries = readdirSync(dir);
  const first = entries[0];
  if (first === undefined) {
    throw new Error(`Expected at least one entry in ${dir}`);
  }
  return first;
}

beforeAll(() => {
  workspace = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-corpus-int-'));

  const cleanRoot = safePath.join(workspace, 'clean-plugin');
  makeSkill(
    safePath.join(cleanRoot, 'plugins', 'clean'),
    'A clean fixture skill that should pass audit without findings.'
  );

  const noisyRoot = safePath.join(workspace, 'noisy-plugin');
  makeSkill(
    safePath.join(noisyRoot, 'plugins', 'noisy'),
    'A short description that may or may not trigger warnings depending on validators.'
  );

  seedPath = safePath.join(workspace, 'seed.yaml');
  writeFileSync(
    seedPath,
    yaml.stringify({
      plugins: [
        { source: cleanRoot, name: 'clean', ...META },
        { source: noisyRoot, name: 'noisy', ...META },
      ],
    }),
    'utf-8'
  );

  outDir = safePath.join(workspace, 'runs');
});

describe('vat corpus scan — integration', () => {
  it('produces a run directory with summary.yaml and per-plugin audit YAMLs', async () => {
    const { exitCode, document } = await runScan(seedPath, outDir);
    expect(exitCode).toBe(0);
    expect(document).toMatchObject({ status: 'ok', examined: 2 });

    const runDirs = readdirSync(outDir);
    expect(runDirs).toHaveLength(1);
    const runDir = safePath.join(outDir, firstEntry(outDir));

    const summaryPath = safePath.join(runDir, 'summary.yaml');
    expect(statSync(summaryPath).isFile()).toBe(true);

    const summary = yaml.parse(readFileSync(summaryPath, 'utf-8')) as Record<string, unknown>;
    expect(summary['plugins'] as unknown[]).toHaveLength(2);
    expect((summary['totals'] as Record<string, number>)['plugins']).toBe(2);

    const cleanAudit = safePath.join(runDir, 'clean-audit.yaml');
    const noisyAudit = safePath.join(runDir, 'noisy-audit.yaml');
    expect(statSync(cleanAudit).isFile()).toBe(true);
    expect(statSync(noisyAudit).isFile()).toBe(true);
  });

  it('records unloadable for a missing local source path without aborting the run', async () => {
    const seedWithBad = safePath.join(workspace, 'seed-with-bad.yaml');
    writeFileSync(
      seedWithBad,
      yaml.stringify({
        plugins: [
          { source: '/absolutely/missing/plugin', name: 'ghost', ...META },
          { source: safePath.join(workspace, 'clean-plugin'), name: 'clean2', ...META },
        ],
      }),
      'utf-8'
    );
    const out2 = safePath.join(workspace, 'runs2');

    const { exitCode, document } = await runScan(seedWithBad, out2);
    // The entry it could not audit is a warning naming it, so the run still exits 0.
    expect(exitCode).toBe(0);
    expect(document).toMatchObject({ status: 'findings', findings: [{ code: 'CORPUS_ENTRY_INCOMPLETE', field: 'plugins[0]' }] });

    const runDir = safePath.join(out2, firstEntry(out2));
    const summary = yaml.parse(readFileSync(safePath.join(runDir, 'summary.yaml'), 'utf-8')) as Record<
      string,
      unknown
    >;

    const totals = summary['totals'] as Record<string, number>;
    expect(totals['unloadable']).toBe(1);
    expect(Number(totals['audit_ok']) + Number(totals['audit_findings'])).toBe(1);
  });
});

/**
 * A plugin whose root holds a DIRECTORY named `vibe-agent-toolkit.config.yaml`: a source nothing
 * could be written into at that path (EISDIR), on every platform, with no mode bits.
 */
function pluginWithADirectoryForConfig(name: string): string {
  const root = safePath.join(workspace, name);
  makeSkill(safePath.join(root, 'plugins', 'clean'), 'A clean fixture skill that should pass audit without findings.');
  writeFileSync(safePath.join(mkdirIn(root, CONFIG_FILE), 'keep'), 'x', 'utf-8');
  return root;
}

function mkdirIn(root: string, name: string): string {
  const dir = safePath.join(root, name);
  mkdirSyncReal(dir, { recursive: true });
  return dir;
}

/** A one-entry seed file for `source`, asking for a validation overlay when `validation` is set. */
function seedFor(file: string, source: string, validation: boolean): string {
  const path = safePath.join(workspace, file);
  const entry = { source, name: 'entry', ...META, ...(validation ? { validation: OVERLAY } : {}) };
  writeFileSync(path, yaml.stringify({ plugins: [entry] }), 'utf-8');
  return path;
}

/** The run directory name the scan will use today: `<UTC date>-<VAT's own short commit>`. */
function todaysRunDirName(): string {
  const commit = spawnSync(gitExecutable(), ['rev-parse', '--short=8', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf-8' }).stdout.trim();
  return `${new Date().toISOString().slice(0, 10)}-${commit}`;
}

describe('vat corpus scan — which failures are an entry, and which are the run', () => {
  it('a git-URL entry whose audit file cannot be written under --out refuses the run as RUN_INCOMPLETE', async () => {
    const origin = safePath.join(workspace, 'url-origin');
    makeSkill(safePath.join(origin, 'plugins', 'clean'), 'A clean fixture skill that should pass audit without findings.');
    commitTestFixture(origin);
    const out = safePath.join(workspace, 'runs-audit-refused');
    // Only the entry's audit file is refused (a directory in its place: EISDIR, on every
    // platform) — summary.yaml beside it still writes, so this can only go red on the audit write.
    mkdirIn(safePath.join(out, todaysRunDirName()), 'entry-audit.yaml');

    const { exitCode, document } = await runScan(seedFor('seed-url.yaml', pathToFileURL(origin).href, false), out);

    // A write under --out is the RUN's, never the entry's: not an unloadable row at exit 0.
    expect(document).toMatchObject({ status: 'error', error: { code: 'RUN_INCOMPLETE' } });
    expect(exitCode).toBe(2);
  });

  // The entry's `validation:` block is applied without writing it into either kind of source.
  it.each([
    { lane: 'local', source: (): string => pluginWithADirectoryForConfig('overlay-local') },
    {
      lane: 'git-URL',
      source: (): string => {
        const origin = pluginWithADirectoryForConfig('overlay-url');
        commitTestFixture(origin);
        return pathToFileURL(origin).href;
      },
    },
  ])('a $lane entry with a validation block is audited even when its source could not be written to', async ({ lane, source }) => {
    const { exitCode, document } = await runScan(seedFor(`seed-overlay-${lane}.yaml`, source(), true), safePath.join(workspace, `runs-overlay-${lane}`));

    expect(document).toMatchObject({ status: 'ok', findings: [] });
    expect((document['data'] as { entries: unknown[] }).entries).toEqual([expect.objectContaining({ audit: 'ok' })]);
    expect(exitCode).toBe(0);
  });
});

/** Every file beneath `root` with its bytes, `.git` aside. */
function treeOf(root: string): Array<[string, string]> {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isSymbolicLink() || entry.isFile())
    .map((entry) => safePath.join(entry.parentPath, entry.name))
    .filter((path) => !path.includes('/.git/'))
    .sort((a, b) => a.localeCompare(b))
    .map((path) => [path, readFileSync(path, 'utf-8')]);
}

/** The audit document, without its duration, and the review of a one-entry scan. */
async function scanWithReview(seed: string, out: string): Promise<{ audit: Record<string, unknown>; review: string }> {
  await runScan(seed, out, true);
  const runDir = safePath.join(out, firstEntry(out));
  const audit = yaml.parse(readFileSync(safePath.join(runDir, 'entry-audit.yaml'), 'utf-8')) as Record<string, unknown>;
  delete audit['durationMs'];
  return { audit, review: readFileSync(safePath.join(runDir, 'entry-review.md'), 'utf-8') };
}

describe('vat corpus scan — a validation block on a local source', () => {
  // The oracle is VAT itself: the same source audited with that config really on disk. Anything the
  // block failed to reach (a root, a reader, git's ignore rules, a link out of the source) differs.
  it('gives the audit and the review a config file in the source would, and leaves the source as it was', async () => {
    const repo = safePath.join(workspace, 'overlay-oracle');
    const source = safePath.join(repo, 'plugin');
    makeSkill(safePath.join(source, 'skills', 'linker'), 'Links to an ignored file, a file outside the source and a file that is not there.');
    makeSkill(safePath.join(source, 'ignored', 'hidden'), 'Sits in an ignored directory, so neither lane may report it.');
    appendFileSync(
      safePath.join(source, 'skills', 'linker', 'SKILL.md'),
      '\n[ignored](../../ignored/notes.md) [outside](../../../shared.md) [gone](missing.md)\n',
    );
    writeFileSync(safePath.join(source, 'ignored', 'notes.md'), '# Notes\n');
    writeFileSync(safePath.join(repo, 'shared.md'), '# Shared\n');
    writeFileSync(safePath.join(repo, '.gitignore'), 'ignored/\n');
    const ownConfig = safePath.join(source, CONFIG_FILE);
    writeFileSync(ownConfig, 'resources:\n  exclude: ["skills/**"]\n');
    commitTestFixture(repo);
    const before = treeOf(repo);

    const applied = await scanWithReview(seedFor('seed-oracle-block.yaml', source, true), safePath.join(workspace, 'runs-oracle-block'));
    expect(treeOf(repo)).toEqual(before);

    writeFileSync(ownConfig, yaml.stringify({ skills: { include: ['**/SKILL.md'], defaults: { validation: OVERLAY } } }));
    const onDisk = await scanWithReview(seedFor('seed-oracle-disk.yaml', source, false), safePath.join(workspace, 'runs-oracle-disk'));

    expect(applied).toEqual(onDisk);
    const codes = (applied.audit['findings'] as Array<{ code: string }>).map((finding) => finding.code);
    expect(codes).toEqual(expect.arrayContaining(['LINK_TO_GITIGNORED_FILE', 'LINK_OUTSIDE_PROJECT']));
    expect(codes).not.toContain('LINK_MISSING_TARGET');
    expect(applied.audit).toMatchObject({ examined: 1, data: { root: source } });
    expect(applied.review).toContain('Reviewed 1 of 1 skills (0 errors)');
    expect(applied.review).toContain(`Source: ${source}/skills/linker/SKILL.md`);
  });
});
