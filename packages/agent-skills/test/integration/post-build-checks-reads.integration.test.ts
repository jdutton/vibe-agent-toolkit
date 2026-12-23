/**
 * What the checks of a freshly packaged skill cost, and that sharing the cost changes no finding: one
 * listing of the output and one read of each of its documents, whichever checks ask.
 */
import { writeFileSync } from 'node:fs';
import { dirname } from 'node:path';

import { DEFAULT_PARSE_LIMITS } from '@vibe-agent-toolkit/resources';
import { safePath } from '@vibe-agent-toolkit/utils';
import { mkdirSyncReal } from '@vibe-agent-toolkit/utils/io';
import { type FsCall, installFaultFs, setupAsyncTempDirSuite } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { checkBrokenPackagedLinks } from '../../src/post-build-checks.js';
import type { PackageSkillResult } from '../../src/skill-packager.js';
import { packageInPlace } from '../test-helpers.js';

const LINK_TO_NOWHERE = '# Doc\n\nSee [gone](gone.md).\n';

const PROJECT: Readonly<Record<string, string | Buffer>> = {
  'vibe-agent-toolkit.config.yaml': '{}\n',
  'skills/demo/SKILL.md': [
    '---', 'name: demo', 'description: A skill whose output every post-build check reads.', '---', '',
    '# Demo', '', 'See [guide](guide.md) and [page](page.html).', '', '```bash', 'node scripts/missing.mjs', '```', '',
  ].join('\n'),
  'skills/demo/guide.md': '# Guide\n\nRuns `packs/mentioned.txt`.\n',
  'skills/demo/page.html': '<!doctype html><title>Page</title><p><a href="guide.md">guide</a></p>\n',
  'packs/mentioned.txt': 'mentioned\n',
  'packs/plain.md': LINK_TO_NOWHERE,
  'packs/deep/page.htm': '<!doctype html><title>Deep</title><p><a href="lost.html">lost</a></p>\n',
  // The checks scan a file's raw UTF-8 text: a mark at its start is kept, and UTF-16 is not decoded, so its link is not seen.
  'packs/marked.md': Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(LINK_TO_NOWHERE)]),
  'packs/wide.md': Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from(LINK_TO_NOWHERE, 'utf16le')]),
};

/** How often each path was asked for, by its path under `dir`. */
function countByPath(calls: readonly FsCall[], dir: string): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { path } of calls) {
    const key = safePath.relative(dir, path) || '.';
    counts[key] = (counts[key] ?? 0) + 1;
  }
  return counts;
}

/** A read-only open, or a whole read by path. */
const isRead = ({ op, family }: FsCall): boolean => family === 'read' && (op === 'open' || op === 'readFile');

const brokenLink = (from: string, to: string): string =>
  `PACKAGED_BROKEN_LINK ${from} Link in the packaged output resolves to a file that is not present in the output. (link: ${to} from ${from})`;

describe('the checks of a packaged skill', () => {
  const suite = setupAsyncTempDirSuite('post-build-reads');
  let outputPath = '';

  beforeAll(suite.beforeAll);
  afterAll(suite.afterAll);
  beforeEach(async () => {
    await suite.beforeEach();
    outputPath = safePath.join(suite.getTempDir(), 'out', 'demo');
    for (const [relative, content] of Object.entries(PROJECT)) {
      const path = safePath.join(suite.getTempDir(), relative);
      mkdirSyncReal(dirname(path), { recursive: true });
      writeFileSync(path, content);
    }
  });
  afterEach(suite.afterEach);

  const build = (): Promise<PackageSkillResult> => packageInPlace(safePath.join(suite.getTempDir(), 'skills/demo/SKILL.md'), {
    outputPath,
    formats: ['directory'],
    files: [{ source: 'packs/**/*', dest: 'packs' }],
  });

  it('read each packaged document once and list the output once, all of them together', async () => {
    const session = installFaultFs({ within: outputPath });
    try {
      await build();
      await session.settled();
    } finally {
      session.restore();
    }

    expect(countByPath(session.calls.filter(isRead), outputPath)).toEqual({
      'SKILL.md': 1,
      'resources/guide.md': 1,
      'resources/page.html': 1,
      'packs/plain.md': 1,
      'packs/deep/page.htm': 1,
      'packs/marked.md': 1,
      'packs/wide.md': 1,
    });
    // The checks' one listing, and one each for the size check, the search for agent-instruction
    // files and the validation of the built skill, which each look at the output in their own way.
    expect(countByPath(session.calls.filter(({ family }) => family === 'list'), outputPath)).toEqual({ '.': 4, packs: 4, 'packs/deep': 4, resources: 4 });
  });

  it('still read the links of a markdown file too large to parse', async () => {
    const dir = safePath.join(suite.getTempDir(), 'large');
    mkdirSyncReal(dir);
    writeFileSync(safePath.join(dir, 'SKILL.md'), `[gone](gone.md)\n${'x'.repeat(DEFAULT_PARSE_LIMITS.inputBytes)}`);

    const issues = await checkBrokenPackagedLinks(dir, [], { dispatcher: undefined });

    expect(issues.map(({ code, location }) => [code, location])).toEqual([['PACKAGED_BROKEN_LINK', 'SKILL.md']]);
  });

  it('name every nested SKILL.md, the shallowest first', async () => {
    const root = suite.getTempDir();
    for (const nested of ['nested/a/deep/SKILL.md', 'nested/b/SKILL.md']) {
      mkdirSyncReal(dirname(safePath.join(root, nested)), { recursive: true });
      writeFileSync(safePath.join(root, nested), '# Another skill\n');
    }

    await expect(packageInPlace(safePath.join(root, 'skills/demo/SKILL.md'), {
      outputPath, formats: ['directory'], files: [{ source: 'nested/**/*', dest: 'nested' }],
    })).rejects.toThrow('SKILL.md found inside skill "demo" at: nested/b/SKILL.md, nested/a/deep/SKILL.md\n');
  });

  it('report what they always reported', async () => {
    const { postBuildIssues = [] } = await build();

    expect(postBuildIssues.map(({ code, location, message }) => `${code} ${String(location)} ${message}`).sort((a, b) => a.localeCompare(b))).toEqual([
      brokenLink('packs/deep/page.htm', 'lost.html'),
      brokenLink('packs/marked.md', 'gone.md'),
      brokenLink('packs/plain.md', 'gone.md'),
      'PACKAGED_REFERENCED_PATH_MISSING SKILL.md References "scripts/missing.mjs", which is not in the packaged output',
    ]);
  });
});
