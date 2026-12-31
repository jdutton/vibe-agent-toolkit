/**
 * What the crawl vouches for, on real repositories: a file it says lies where its name says is not looked up again, so a
 * link it took for a file would have a credentials file's text read under an ordinary name.
 *
 * Every secret here is made up.
 */

import { cpSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { createSymlink, existsSync, mkdirSyncReal, normalizedTmpdir, readFileSync, symlinkCapability } from '@vibe-agent-toolkit/utils/io';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { isWithheldKey } from '../../src/content-key.js';
import { NO_GIT_MEMBERS } from '../../src/projection/content-cache.js';
import { ContributorRegistry } from '../../src/projection/contributor.js';
import { DEFAULT_CONTENT_DEMAND, FilesystemExtentContributor } from '../../src/projection/contributors/filesystem-extent.js';
import { crawlSourceFor } from '../../src/projection/crawl-source.js';
import { runRootOf } from '../../src/projection/identity.js';
import { populate } from '../../src/projection/merge.js';
import { dataCredentialFileFindings, dataRoutingFor, decideFile, isWithheld, tsCredentialFileFindings, tsRoutingFor, withheldDocumentFindings } from '../../src/projection/router.js';
import { withPopulationRun } from '../../src/projection/run-population.js';
import { ResourceRegistry } from '../../src/resource-registry.js';
import { git, nestedRepository } from '../helpers/git-fixture.js';
import { withTestPopulation } from '../helpers/population-run.js';

const LINKS = symlinkCapability();
const TOKEN = 'vatMadeUpToken07';
const PLAIN = 'vatPlainMarker07';

const FILES = {
  '.gitignore': 'ignored/\nskipped.md\n', '.ssh/a.md': `# ${TOKEN}\n`, '.kube/config': `# ${TOKEN}\n`, 'docs/a.md': '# A\n', 'plain.md': `# ${PLAIN}\n`, 'ignored/own.md': '# Own\n',
};

/** A tree changed after its files were committed, and the names under which `.ssh/a.md` can then be reached. */
interface Swap {
  readonly change: (tree: Tree) => void;
  readonly reach: readonly string[];
}

interface Tree {
  readonly root: string;
  /** Put a link to `target` at `name`, in place of whatever is there. */
  readonly link: (name: string, target: string, type?: 'file' | 'dir') => void;
  readonly git: (...args: string[]) => string;
}

const swapped = (tree: Tree): void => tree.link('docs/a.md', '.ssh/a.md');

/** A monitor that always answers "nothing changed". Asked once, git only notes that it has one; asked again, it takes its word. */
function monitored(tree: Tree): void {
  writeFileSync(safePath.join(tree.root, '.git/monitor.sh'), '#!/bin/sh\nprintf "same\\0"\n', { mode: 0o755 });
  tree.git('config', 'core.fsmonitor', '.git/monitor.sh');
  tree.git('status');
  tree.git('status');
  // `h`: git will not look at the file. Without that the case could not leak, and would prove nothing.
  expect(tree.git('ls-files', '-f', 'docs/a.md')).toMatch(/^h docs\/a\.md/);
}

const SWAPS: Readonly<Record<string, Swap>> = {
  'a tracked file replaced by a link, not committed': { change: swapped, reach: ['docs/a.md'] },
  'the same, the file marked assume-unchanged': { change: (tree) => { tree.git('update-index', '--assume-unchanged', 'docs/a.md'); swapped(tree); }, reach: ['docs/a.md'] },
  'the same, the file marked skip-worktree': { change: (tree) => { tree.git('update-index', '--skip-worktree', 'docs/a.md'); swapped(tree); }, reach: ['docs/a.md'] },
  'an untracked link': { change: (tree) => tree.link('new.md', '.ssh/a.md'), reach: ['new.md'] },
  'an ignored link, and one in an ignored folder': {
    change: (tree) => { tree.link('skipped.md', '.ssh/a.md'); tree.link('ignored/a.md', '.ssh/a.md'); tree.link('ignored/keys', '.ssh', 'dir'); },
    reach: ['skipped.md', 'ignored/a.md', 'ignored/keys/a.md'],
  },
  'a tracked link': { change: (tree) => { tree.link('kept.md', '.ssh/a.md'); tree.git('add', '-A'); tree.git('commit', '-qm', 'link'); }, reach: ['kept.md'] },
  'the folder above a tracked file replaced by a link': { change: (tree) => tree.link('docs', '.ssh', 'dir'), reach: ['docs/a.md'] },
  'a committed submodule replaced by a link': {
    change: (tree) => { nestedRepository(tree.root, 'sub', true); tree.git('add', '-A'); tree.git('commit', '-qm', 'sub'); tree.link('sub', '.ssh', 'dir'); },
    reach: ['sub/a.md'],
  },
  // Git takes the monitor's word, so the crawl calls the link a file.
  'a tracked file replaced by a link behind a file monitor that saw nothing': { change: (tree) => { monitored(tree); swapped(tree); }, reach: ['docs/a.md'] },
};

/** Whether the disk takes a letter for another that no change of case makes of it, as a Mac's does. */
function foldsLetters(): boolean {
  const dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-folds-'));
  try {
    writeFileSync(safePath.join(dir, 'ss'), '');
    return existsSync(safePath.join(dir, '\u00DF'));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const [SHARP_S, LONG_S, KELVIN] = ['.\u00DFh/a.md', '.\u017F\u017Fh/a.md', '.\u212Aube/config'];

/** A listed folder by another spelling the disk takes for it. */
const FOLDED: Readonly<Record<string, Swap>> = {
  'the name itself': { change: () => undefined, reach: [SHARP_S, LONG_S, KELVIN] },
  'where a link leads': { change: (tree) => { tree.link('sharp.md', SHARP_S); tree.link('long.md', LONG_S); tree.link('kelvin.md', KELVIN); }, reach: ['sharp.md', 'long.md', 'kelvin.md'] },
};

describe.skipIf(LINKS === null)('a link to a credentials file in a repository', () => {
  let committed: string;
  let root: string;

  beforeAll(() => {
    committed = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-vouched-'));
    for (const [name, text] of Object.entries(FILES)) {
      mkdirSyncReal(safePath.join(committed, name, '..'), { recursive: true });
      writeFileSync(safePath.join(committed, name), text);
    }
    git(committed, 'init', '-q');
    git(committed, 'add', '-A');
    git(committed, 'commit', '-qm', 'files');
  });

  beforeEach(() => {
    root = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-vouched-'));
    cpSync(committed, root, { recursive: true });
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  afterAll(() => rmSync(committed, { recursive: true, force: true }));

  function plant({ change }: Swap): void {
    change({
      root,
      git: (...args) => git(root, ...args),
      link: (name, target, type = 'file') => {
        const at = safePath.join(root, name);
        rmSync(at, { recursive: true, force: true });
        mkdirSyncReal(safePath.join(at, '..'), { recursive: true });
        if (LINKS !== null) createSymlink(LINKS, safePath.join(root, target), at, type);
      },
    });
  }

  /** Every file of a run that crawls through git, then the decision the same run takes for each of `reach`. */
  function populatedAndAsked(reach: readonly string[]) {
    return withPopulationRun(NO_GIT_MEMBERS, async (run) => {
      const registry = new ContributorRegistry();
      registry.register(new FilesystemExtentContributor(() => crawlSourceFor(root, []), DEFAULT_CONTENT_DEMAND));
      const { projection } = await populate({ root, registry, run });
      const settled = runRootOf(root);
      const kindOf = (name: string): boolean => {
        const path = safePath.join(settled.real, name);
        return isWithheld(decideFile(path, 'text/markdown', settled, run.content.placeOf(path, settled)));
      };
      return { projection, readable: reach.filter((name) => !kindOf(name)), plainIsWithheld: kindOf('plain.md') };
    });
  }

  /** The files a crawl of the names git lists files readable, under the names of the tree. */
  async function listedReadable(): Promise<readonly string[]> {
    const registry = await withTestPopulation(root, async (population) => {
      const own = ResourceRegistry.forRun(population, { baseDir: root, gitTracker: population.gitTracker });
      await own.crawl({ baseDir: root, include: ['**/*.md'], ignoredRefusals: 'record', dataClaims: 'none', unreadable: 'refuse', outputs: [], populationSource: population.source });
      return own;
    });
    return registry.getAllResources().filter(({ contentKey }) => !isWithheldKey(contentKey)).map(({ filePath }) => safePath.relative(runRootOf(root).real, filePath));
  }

  async function expectWithheld(swap: Swap): Promise<void> {
    plant(swap);
    // The secret can be read under each name, or the case would prove nothing.
    for (const name of swap.reach) expect(readFileSync(safePath.join(root, name)).toString(), name).toContain(TOKEN);

    const { projection, readable, plainIsWithheld } = await populatedAndAsked(swap.reach);

    expect({ readable, plainIsWithheld }).toEqual({ readable: [], plainIsWithheld: false });
    expect(JSON.stringify(projection)).not.toContain(TOKEN);
    expect(JSON.stringify(projection)).toContain(PLAIN);
    const listed = await listedReadable();
    expect(listed).toContain('plain.md');
    expect(listed.filter((name) => swap.reach.includes(name))).toEqual([]);
  }

  it.each(Object.entries(SWAPS))('is not vouched for: %s', (_name, swap) => expectWithheld(swap));

  it('is named as left unread before anything has keyed it', () => {
    plant({ reach: [], change: (tree) => { for (const name of ['new.md', 'new.json', 'new.ts']) tree.link(name, '.ssh/a.md'); } });
    const settled = runRootOf(root);
    const realized = Object.entries({ 'new.md': 'text/markdown', 'plain.md': 'text/markdown', 'new.json': 'application/json', 'new.ts': 'text/x-typescript' })
      .map(([path, mime]) => ({ extentId: 'tree', path, mime, contentKey: null, contentState: 'deferred' as const }));
    const extents = { roots: [settled], resolutionContexts: [{ contextId: 'tree', rootId: settled.id }], resourceRealizations: realized };
    const data = dataRoutingFor({ resources: { extractors: { data: { include: ['*.json'] } } } });
    const issues = [...withheldDocumentFindings(extents), ...dataCredentialFileFindings(extents, data), ...tsCredentialFileFindings(extents, tsRoutingFor(undefined))];

    expect(issues.map(({ code, location }) => [code, location])).toEqual([
      ['DOCUMENT_WITHHELD', 'new.md'], ['DATA_CREDENTIAL_FILE_NOT_ROUTED', 'new.json'], ['TS_CREDENTIAL_FILE_NOT_ROUTED', 'new.ts'],
    ]);
  });

  it.skipIf(!foldsLetters()).each(Object.entries(FOLDED))('is seen through a spelling the disk folds: %s', (_name, swap) => expectWithheld(swap));
});
