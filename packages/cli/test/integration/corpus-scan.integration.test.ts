import { spawnSync } from 'node:child_process';
import { appendFileSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { pathToFileURL } from 'node:url';

import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { gitExecutable } from '@vibe-agent-toolkit/utils/testing';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import * as yaml from 'yaml';

import { auditCommand, resetAuditCaches } from '../../src/commands/audit.js';
import { corpusScanCommand } from '../../src/commands/corpus/scan.js';
import { reviewSkill } from '../../src/commands/skill/review.js';
import { commitTestFixture } from '../test-helpers.js';

const META = {
  bucket: 'official',
  confidence: 'first-party',
  maturity: 'production',
} as const;

const CONFIG_FILE = 'vibe-agent-toolkit.config.yaml';
const FILLER_OPENER = 'SKILL_DESCRIPTION_FILLER_OPENER';
/** The `validation:` block an entry carries when a case asks for one. */
const OVERLAY = { severity: { LINK_MISSING_TARGET: 'ignore', [FILLER_OPENER]: 'ignore' } };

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
function runScan(seed: string, out: string, withReview = false): Promise<Ended> {
  return endOf(() => corpusScanCommand(seed, { out, withReview, debug: false }));
}

/** `vat audit <target>`'s document, without its duration. */
async function auditDocument(target: string): Promise<Record<string, unknown>> {
  const { document } = await endOf(() => auditCommand(target, {}));
  delete document['durationMs'];
  return document;
}

/** What `vat skill review <skillDir>` prints for a reader, as the scan puts it in a section. */
async function reviewText(skillDir: string): Promise<string> {
  const lines: string[] = [];
  const say = (line: string): void => { lines.push(line); };
  resetAuditCaches();
  await reviewSkill(skillDir, { gate: { strict: false }, human: true, validation: undefined }, { info: say, warn: say, error: say, debug: () => undefined });
  return lines.join('\n').trim();
}

/** What a verb run in-process published on stdout, and the code it ended on. */
interface Ended {
  exitCode: number | undefined;
  document: Record<string, unknown>;
}

async function endOf(verb: () => Promise<void>): Promise<Ended> {
  const chunks: string[] = [];
  let exitCode: number | undefined;
  const stdout = vi.spyOn(process.stdout, 'write').mockImplementation((chunk) => {
    chunks.push(String(chunk));
    return true;
  });
  const exit = vi.spyOn(process, 'exit').mockImplementation(((code?: number) => {
    exitCode ??= code;
    throw new Error(EXITED);
  }) as never);
  try {
    await expect(verb()).rejects.toThrow(EXITED);
  } finally {
    stdout.mockRestore();
    exit.mockRestore();
  }
  // A verb that ends inside its own `try` catches the stub's throw and publishes that as a second
  // document: the first is the one it ended on.
  const [first] = yaml.parseAllDocuments(chunks.join(''));
  return { exitCode, document: first?.toJS() as Record<string, unknown> };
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
    expect(summary['vat_version']).toBe((JSON.parse(readFileSync(new URL('../../package.json', import.meta.url), 'utf-8')) as { version: string }).version);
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

/** A one-entry seed file for `source`, carrying `validation` ({@link OVERLAY} for `true`) when one is asked for. */
function seedFor(file: string, source: string, validation: boolean | object): string {
  const path = safePath.join(workspace, file);
  const entry = { source, name: 'entry', ...META, ...(validation === false ? {} : { validation: validation === true ? OVERLAY : validation }) };
  writeFileSync(path, yaml.stringify({ plugins: [entry] }), 'utf-8');
  return path;
}

/** The run directory name the scan will use today: `<UTC date>-<VAT's own short commit>`. */
function todaysRunDirName(): string {
  const commit = spawnSync(gitExecutable(), ['rev-parse', '--short=8', 'HEAD'], { cwd: import.meta.dirname, encoding: 'utf-8' }).stdout.trim();
  return `${new Date().toISOString().slice(0, 10)}-${commit}`;
}

describe('vat corpus scan — which failures are an entry, and which are the run', () => {
  it.each([
    { what: 'names a file', below: [], remedy: 'remove it' },
    { what: 'is under a file', below: ['runs'], remedy: 'Could not write' },
  ])('refuses the run as RUN_INCOMPLETE when --out $what', async ({ below, remedy }) => {
    const file = safePath.join(workspace, 'a-file');
    writeFileSync(file, 'kept', 'utf-8');

    const { exitCode, document } = await runScan(seedPath, safePath.join(file, ...below));

    expect(document).toMatchObject({ status: 'error', error: { code: 'RUN_INCOMPLETE', message: expect.stringContaining(remedy) as string } });
    expect(exitCode).toBe(2);
    expect(readFileSync(file, 'utf-8')).toBe('kept');
  });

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
    const out = safePath.join(workspace, `runs-overlay-${lane}`);
    const { exitCode, document } = await runScan(seedFor(`seed-overlay-${lane}.yaml`, source(), true), out);

    expect(document).toMatchObject({ status: 'ok', findings: [] });
    // The config nothing could read is the source's finding, as `vat audit` files it.
    expect((document['data'] as { entries: unknown[] }).entries).toEqual([expect.objectContaining({ audit: 'findings' })]);
    expect(codesOf(entryAudit(out))).toEqual(['SCAN_PATH_UNREADABLE']);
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

/** The audit document of a one-entry scan, without its duration. */
function entryAudit(out: string): Record<string, unknown> {
  const audit = yaml.parse(readFileSync(safePath.join(out, firstEntry(out), 'entry-audit.yaml'), 'utf-8')) as Record<string, unknown>;
  delete audit['durationMs'];
  return audit;
}

/** The audit document and the review of a one-entry scan. */
async function scanWithReview(seed: string, out: string): Promise<{ audit: Record<string, unknown>; review: string }> {
  await runScan(seed, out, true);
  return { audit: entryAudit(out), review: readFileSync(safePath.join(out, firstEntry(out), 'entry-review.md'), 'utf-8') };
}

/** A repository holding `<name>/plugin`, whose skill links an ignored file, a file outside the plugin and a missing one. */
function repoWithLinkingPlugin(name: string, ownConfig: string | undefined): { repo: string; source: string } {
  const repo = safePath.join(workspace, name);
  const source = safePath.join(repo, 'plugin');
  makeSkill(safePath.join(source, 'skills', 'linker'), 'A skill that links to an ignored file, a file outside the source and a file that is not there.');
  makeSkill(safePath.join(source, 'ignored', 'hidden'), 'Sits in an ignored directory, so neither lane may report it.');
  appendFileSync(
    safePath.join(source, 'skills', 'linker', 'SKILL.md'),
    '\n[ignored](../../ignored/notes.md) [outside](../../../shared.md) [gone](missing.md) [guide](guide.md)\n',
  );
  writeFileSync(safePath.join(source, 'skills', 'linker', 'guide.md'), '# Guide\n');
  writeFileSync(safePath.join(source, 'ignored', 'notes.md'), '# Notes\n');
  writeFileSync(safePath.join(repo, 'shared.md'), '# Shared\n');
  writeFileSync(safePath.join(repo, '.gitignore'), 'ignored/\n');
  if (ownConfig !== undefined) writeFileSync(safePath.join(source, CONFIG_FILE), ownConfig);
  commitTestFixture(repo);
  return { repo, source };
}

/** A project config whose `skills.defaults` carries `validation` beside a setting the block does not decide. */
function configWith(validation: object, resourcesValidation = {}): string {
  return yaml.stringify({
    skills: { include: ['skills/**/SKILL.md'], defaults: { linkFollowDepth: 0, validation } },
    resources: { validation: resourcesValidation },
  });
}

const AGENT_FILE = 'PACKAGED_AGENT_INSTRUCTION_FILE';
const PARSE_LIMIT = 'RESOURCE_PARSE_LIMIT_EXCEEDED';
const PLUGIN_CODES = ['PLUGIN_MISSING_AUTHOR', 'PLUGIN_MISSING_LICENSE'];
const ignoring = (codes: readonly string[]): object => ({ severity: Object.fromEntries(codes.map((code) => [code, 'ignore'])) });

/** A plugin at `<repo>/<at>` with no author or license, a declared skill, and a built one shipping a CLAUDE.md. */
function repoWithPlugin(name: string, at: string): { repo: string; plugin: string } {
  const repo = safePath.join(workspace, name);
  const plugin = safePath.join(repo, at);
  makeSkill(safePath.join(plugin, 'skills', 'declared'), 'Sorts invoices by due date when the reader asks which one to pay first.');
  makeSkill(safePath.join(plugin, 'dist', 'skills', 'built'), 'Sorts receipts by date when the reader asks which one was paid first.');
  writeFileSync(safePath.join(plugin, 'dist', 'skills', 'built', 'CLAUDE.md'), '# Instructions\n');
  writeFileSync(safePath.join(mkdirIn(plugin, '.claude-plugin'), 'plugin.json'), JSON.stringify({ name: 'sorter', version: '1.0.0', description: 'Sorts invoices and receipts.' }));
  return { repo, plugin };
}

/** The same plugin, listed by a marketplace at the repository root, which is the source. */
function marketplaceRepo(name: string): string {
  const { repo } = repoWithPlugin(name, 'plugins/sorter');
  const listed = { name: 'sorters', owner: { name: 'Example' }, plugins: [{ name: 'sorter', source: './plugins/sorter' }] };
  writeFileSync(safePath.join(mkdirIn(repo, '.claude-plugin'), 'marketplace.json'), JSON.stringify(listed));
  return repo;
}

/** A plugin whose undeclared skill's SKILL.md is past the parse worker's depth limit. */
function repoWithRefusedSkill(name: string): string {
  const { repo, plugin } = repoWithPlugin(name, '.');
  writeFileSync(safePath.join(mkdirIn(plugin, 'skills/deep'), 'SKILL.md'), `---\nname: deep\nnested: ${'['.repeat(1001)}${']'.repeat(1001)}\n---\n# Deep\n`);
  return repo;
}

const codesOf = (audit: Record<string, unknown>): string[] => (audit['findings'] as Array<{ code: string }>).map((finding) => finding.code);

describe('vat corpus scan — a validation block on a local source', () => {
  // The oracle is the verbs themselves, run on the same source with its config's `validation:`
  // really edited on disk. Both arms have a config at the same place, because adding one would also
  // move the project root and declare skills, which the block does not promise.
  it('gives the audit and the review that validation: on disk would, and leaves the source as it was', async () => {
    const { repo, source } = repoWithLinkingPlugin('block-oracle', configWith({ severity: { LINK_TO_GITIGNORED_FILE: 'ignore' } }));
    const before = treeOf(repo);

    const applied = await scanWithReview(seedFor('seed-oracle-block.yaml', source, true), safePath.join(workspace, 'runs-oracle-block'));
    expect(treeOf(repo)).toEqual(before);

    writeFileSync(safePath.join(source, CONFIG_FILE), configWith(OVERLAY));
    expect(applied.audit).toEqual(await auditDocument(source));
    expect(applied.review).toContain(await reviewText(safePath.join(source, 'skills', 'linker')));
    // `linkFollowDepth` still holds, so the linked guide is not bundled.
    expect(applied.review).toContain('across 1 file(s)');
    expect(codesOf(applied.audit)).toEqual(expect.arrayContaining(['LINK_TO_GITIGNORED_FILE', 'LINK_OUTSIDE_PROJECT']));
    expect(codesOf(applied.audit)).not.toContain('LINK_MISSING_TARGET');
    expect(codesOf(applied.audit)).not.toContain(FILLER_OPENER);
    expect(applied.audit).toMatchObject({ examined: 1, data: { root: source } });
    expect(applied.review).toContain('Reviewed 1 of 1 skills (0 errors)');
    expect(applied.review).toContain(`Source: ${source}/skills/linker/SKILL.md`);
  });

  // Findings no skill's own validators make: on a plugin, through a marketplace, in a built tree, and
  // on a file the parse worker refused, which a config resolves under `resources.validation`.
  it.each([
    { kind: 'plugin', source: () => repoWithPlugin('block-plugin', '.').repo, codes: [...PLUGIN_CODES, AGENT_FILE], onDisk: (block: object) => configWith(block) },
    { kind: 'marketplace', source: () => marketplaceRepo('block-marketplace'), codes: [...PLUGIN_CODES, AGENT_FILE], onDisk: (block: object) => configWith(block) },
    { kind: 'refused SKILL.md', source: () => repoWithRefusedSkill('block-refused'), codes: [PARSE_LIMIT], onDisk: (block: object) => configWith({}, block) },
  ])('reaches every finding vat audit applies a config to: $kind', async ({ kind, source: make, codes, onDisk }) => {
    const source = make();
    const config = safePath.join(source, CONFIG_FILE);
    writeFileSync(config, configWith({}));
    commitTestFixture(source);
    const slug = kind.replaceAll(/\W/g, '-');
    const plainOut = safePath.join(workspace, `runs-${slug}-plain`);
    const blockOut = safePath.join(workspace, `runs-${slug}-block`);

    await runScan(seedFor(`seed-${slug}-plain.yaml`, source, false), plainOut);
    await runScan(seedFor(`seed-${slug}-block.yaml`, source, ignoring(codes)), blockOut);

    expect(entryAudit(plainOut)).toEqual(await auditDocument(source));
    expect(codesOf(entryAudit(plainOut))).toEqual(expect.arrayContaining(codes));
    writeFileSync(config, onDisk(ignoring(codes)));
    expect(entryAudit(blockOut)).toEqual(await auditDocument(source));
    expect(codesOf(entryAudit(blockOut)).filter((code) => codes.includes(code))).toEqual([]);
  });

  it('files a config it could not load, as vat audit does', async () => {
    const { repo } = repoWithPlugin('block-broken-config', '.');
    writeFileSync(safePath.join(repo, CONFIG_FILE), 'skills: {}\n');
    const out = safePath.join(workspace, 'runs-broken-config');

    await runScan(seedFor('seed-broken-config.yaml', repo, false), out);

    expect(codesOf(entryAudit(out))).toContain('SCAN_PATH_UNREADABLE');
    expect(entryAudit(out)).toEqual(await auditDocument(repo));
  });

  it('changes only the findings it names in a source with no config, whose project root stays its repository', async () => {
    const { repo, source } = repoWithLinkingPlugin('block-no-config', undefined);
    const before = treeOf(repo);

    const plain = await scanWithReview(seedFor('seed-plain.yaml', source, false), safePath.join(workspace, 'runs-plain'));
    const applied = await scanWithReview(seedFor('seed-block.yaml', source, true), safePath.join(workspace, 'runs-block'));

    expect(treeOf(repo)).toEqual(before);
    const findings = plain.audit['findings'] as Array<{ code: string }>;
    expect(codesOf(plain.audit).sort((a, b) => a.localeCompare(b))).toEqual(['LINK_INTEGRITY_BROKEN', FILLER_OPENER]);
    // LINK_INTEGRITY_BROKEN is the undeclared skill's broken link; no config can override that code.
    expect(applied.audit['findings']).toEqual(findings.filter((finding) => finding.code !== FILLER_OPENER));
    expect(plain.review).toContain('[LINK_MISSING_TARGET]');
    expect(applied.review).not.toContain('LINK_MISSING_TARGET');
    // A config at the source would have made this link one that leaves the project.
    expect(applied.review).not.toContain('LINK_OUTSIDE_PROJECT');
  });
});
