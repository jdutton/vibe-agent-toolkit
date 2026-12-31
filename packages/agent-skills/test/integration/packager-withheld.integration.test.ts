import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { basename } from 'node:path';
import { inspect } from 'node:util';

import type { ValidationIssue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal, normalizedTmpdir, VAT_CACHE_DIR_ENV } from '@vibe-agent-toolkit/utils/io';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { SkillPackageChecksFailedError } from '../../src/packaging-errors.js';
import { packageSkillInRun, setupTempDir, validateForPackagingInRun, validateSkillWithTransitiveChecking } from '../test-helpers.js';

import { buildExampleSkill } from './packager-test-helpers.js';

const { getTempDir } = setupTempDir('packager-withheld-');
/** A folder in no project. */
const { getTempDir: getOutside } = setupTempDir('packager-withheld-outside-');
const TOKEN = 'vatMadeUpToken03';
const LISTED = 'settings/.env.md';
const PLAIN = 'plain.md';

/** One cache for every case: a parse worker keeps the folder it was started with. */
let cache: string;

beforeAll(() => {
  cache = mkdtempSync(safePath.join(normalizedTmpdir(), 'packager-withheld-cache-'));
  vi.stubEnv(VAT_CACHE_DIR_ENV, cache);
});

afterAll(() => {
  vi.unstubAllEnvs();
  rmSync(cache, { recursive: true, force: true });
});

/** Every parse the cases so far left in the cache. */
function cachedText(): string {
  return readdirSync(cache, { recursive: true, encoding: 'utf-8' }).filter((name) => name.endsWith('.json')).map((name) => readFileSync(safePath.join(cache, name), 'utf-8')).join('\n');
}

/** The findings among some that name a listed document left unread. */
function leftUnread(issues: readonly ValidationIssue[] = []): readonly ValidationIssue[] {
  return issues.filter(({ code }) => code === 'DOCUMENT_WITHHELD');
}

/** What a refused package says of anything but a document left unread. */
function brokenLinks(refused: unknown): readonly ValidationIssue[] {
  return ((refused as SkillPackageChecksFailedError).result.postBuildIssues ?? []).filter(({ code }) => code !== 'DOCUMENT_WITHHELD');
}

/** Build a skill that links a listed document and a plain one, each linking on to another. */
async function buildLinkingListed(listedBody: string, listed = LISTED, outputPath?: string) {
  const root = getTempDir();
  const skillDir = safePath.join(root, 'skills', 'example');
  for (const folder of ['settings', '.ssh']) mkdirSyncReal(safePath.join(skillDir, folder), { recursive: true });
  const write = (rel: string, text: string): void => writeFileSync(safePath.join(skillDir, rel), text);
  writeFileSync(safePath.join(root, 'vibe-agent-toolkit.config.yaml'), '{}\n');
  write('SKILL.md', `---\nname: example\ndescription: A test skill that links a document on the credentials list.\n---\n# Example\n\nSee [settings](./${listed}) and [plain](./${PLAIN}).\n`);
  write(listed, listedBody);
  write(PLAIN, `# ${TOKEN}Plain\n\n[third](./third.md)\n`);
  write('third.md', '# Third\n');
  write('other.md', '# Other\n');

  const result = outputPath === undefined
    ? await buildExampleSkill(root)
    : await packageSkillInRun(safePath.join(skillDir, 'SKILL.md'), { outputPath, formats: ['directory'] });
  return { root, result, cached: cachedText() };
}

describe('a skill that links a document on the credentials list', () => {
  it.each([
    [LISTED, `# ${TOKEN}Settings\n\nNo link here.\n`],
    ['.ssh/notes.md', `# ${TOKEN}Notes\n\nNo link here.\n`],
    ['.ssh/page.html', `<a id="${TOKEN}Id" href="https://h.example/${TOKEN}">t</a>\n`],
  ])('bundles %s as it is, reports at its source that its links were neither followed nor checked against the source, and leaves its text in no cache', async (listed, body) => {
    const { root, result, cached } = await buildLinkingListed(body, listed);

    expect(readFileSync(safePath.join(result.outputPath, 'resources', basename(listed)), 'utf-8')).toBe(body);
    const named = { code: 'DOCUMENT_WITHHELD', severity: 'warning', location: `skills/example/${listed}`, message: expect.stringMatching(/neither followed nor rewrote its links\. A bundle of the skill has the document itself, as it is/) as string };
    expect(leftUnread(result.postBuildIssues)).toEqual([expect.objectContaining(named)]);
    const skillPath = safePath.join(root, 'skills/example/SKILL.md');
    expect(leftUnread((await validateForPackagingInRun(skillPath, {})).allErrors), 'the check of the source').toEqual([expect.objectContaining(named)]);
    expect(leftUnread((await validateSkillWithTransitiveChecking(skillPath)).issues), 'the check of a skill no config governs').toEqual(listed.endsWith('.md') ? [expect.objectContaining({ code: named.code, severity: named.severity })] : []);
    expect(cached).toContain(`${TOKEN}Plain`);
    expect(cached.replaceAll(new RegExp(`${TOKEN}Plain`, 'gi'), '').toLowerCase()).not.toContain(TOKEN.toLowerCase());
  });

  it('keeps its text out of the cache and out of every finding when the package is written outside every project', async () => {
    const outside = safePath.join(getOutside(), 'example');
    const { result, cached } = await buildLinkingListed(`# ${TOKEN}Outside\n`, '.ssh/notes.md', outside);

    expect(readFileSync(safePath.join(outside, 'resources/notes.md'), 'utf-8')).toContain(`${TOKEN}Outside`);
    expect(cached).toContain(`${TOKEN}Plain`);
    expect(cached).not.toContain(`${TOKEN}Outside`);
    expect(inspect(result, { depth: null })).not.toContain(TOKEN);
  });

  it('says nothing of where its broken link leads, nor of a command it holds, when the package is written outside every project', async () => {
    const outside = safePath.join(getOutside(), 'example');
    const refused: unknown = await buildLinkingListed(`# Settings\n\n[gone](./${TOKEN}Lost.md)\n\n\`timeout 5 ${TOKEN}Command\`\n`, '.ssh/notes.md', outside).catch((error: unknown) => error);

    expect(brokenLinks(refused).map(({ code, location }) => ({ code, location }))).toEqual([{ code: 'PACKAGED_BROKEN_LINK', location: 'resources/notes.md' }]);
    expect(inspect(refused, { depth: null }).toLowerCase()).not.toContain(TOKEN.toLowerCase());
    expect(inspect(refused, { depth: null }), 'the command quoted').not.toMatch(/NON_PORTABLE_COMMAND|timeout 5/);
    expect(cachedText()).not.toContain(`${TOKEN}Lost`);
  });

  it('leaves the text of one a `files:` glob copies to an ordinary name in no cache', async () => {
    const root = getTempDir();
    const skillDir = safePath.join(root, 'skills', 'example');
    for (const dir of [skillDir, safePath.join(root, 'secret/.ssh'), safePath.join(root, 'open')]) mkdirSyncReal(dir, { recursive: true });
    writeFileSync(safePath.join(root, 'vibe-agent-toolkit.config.yaml'), '{}\n');
    writeFileSync(safePath.join(skillDir, 'SKILL.md'), '---\nname: example\ndescription: A test skill whose files are copied in by a glob.\n---\n# Example\n\nSee [host](./notes/host.md) and [open](./open/kept.md).\n');
    writeFileSync(safePath.join(root, 'secret/.ssh/host.md'), `# ${TOKEN}Copied\n`);
    writeFileSync(safePath.join(root, 'open/kept.md'), `# ${TOKEN}Kept\n`);
    const outputPath = safePath.join(root, 'dist', 'example');

    await packageSkillInRun(safePath.join(skillDir, 'SKILL.md'), {
      outputPath, formats: ['directory'], files: [{ source: 'secret/.ssh/*.md', dest: 'notes' }, { source: 'open/*.md', dest: 'open' }],
    });

    expect(readFileSync(safePath.join(outputPath, 'notes/host.md'), 'utf-8')).toBe(`# ${TOKEN}Copied\n`);
    expect(cachedText()).toContain(`${TOKEN}Kept`);
    expect(cachedText()).not.toContain(`${TOKEN}Copied`);
  });

  it('leaves the text of a skill that lies in a listed folder in no cache, packaged where a crawl of the project would meet it', async () => {
    const root = getTempDir();
    const skillDir = safePath.join(root, '.ssh', 'kept');
    mkdirSyncReal(skillDir, { recursive: true });
    writeFileSync(safePath.join(root, 'vibe-agent-toolkit.config.yaml'), '{}\n');
    const text = `---\nname: kept\ndescription: A test skill that lies in a folder on the credentials list, ${TOKEN}Told.\n---\n# ${TOKEN}Skill\n\nSee [open](../../open.md).\n`;
    writeFileSync(safePath.join(skillDir, 'SKILL.md'), text);
    writeFileSync(safePath.join(root, 'open.md'), `# ${TOKEN}Open\n`);
    const outputPath = safePath.join(root, 'out', 'kept');

    const refused: unknown = await packageSkillInRun(safePath.join(skillDir, 'SKILL.md'), { outputPath, formats: ['directory'] }).catch((error: unknown) => error);

    expect(brokenLinks(refused).map(({ code, location }) => ({ code, location })), 'the packaged copy was read').toEqual([{ code: 'PACKAGED_BROKEN_LINK', location: 'SKILL.md' }]);
    expect(cachedText()).toContain(`${TOKEN}Open`);
    expect(cachedText()).not.toMatch(new RegExp(`${TOKEN}(?:Skill|Told)`, 'i'));
  });

  it('says to move the document when its folder is what lists it: no new name would help', async () => {
    const refused: unknown = await buildLinkingListed('# Settings\n\n[other](../other.md)\n', '.ssh/notes.md').catch((error: unknown) => error);

    const issue = brokenLinks(refused)[0];
    expect(issue?.location).toBe('resources/notes.md');
    expect(issue?.fix).toContain('Move the file out of the folder');
    expect(issue?.fix).not.toMatch(/Rename|VAT bug/);
  });

  it('fails on a link the bundle breaks, naming the cause and never a VAT bug', async () => {
    const refused: unknown = await buildLinkingListed(`# Settings\n\n\`\`\`\n[in](./code.md)\n\`\`\`\n\n[other](../${TOKEN}Gone.md)\n`).catch((error: unknown) => error);

    expect(refused).toBeInstanceOf(SkillPackageChecksFailedError);
    const issues = brokenLinks(refused);
    expect(issues.map(({ code, location }) => ({ code, location }))).toEqual([{ code: 'PACKAGED_BROKEN_LINK', location: 'resources/.env.md' }]);
    expect(issues[0]?.message).toContain('the link on line 7 of resources/.env.md');
    expect(issues[0]?.line).toBe(7);
    expect(inspect(refused, { depth: null }).toLowerCase(), 'where the link leads is text of the file').not.toContain(TOKEN.toLowerCase());
    expect(issues[0]?.fix).toContain('Rename');
    expect(issues[0]?.fix).not.toContain('VAT bug');
  });
});
