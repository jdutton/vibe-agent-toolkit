/**
 * The root's tree answers (`projection/root-answers.ts`): every question and answer root-relative, so
 * one listing answers alike at any root.
 *
 * Planted reds, each seen failing before the build passed it:
 * - The job's `ListingIndex` adapter spells a path option absolutely (the real path through a link,
 *   unrelativized). Observable: the one listing parsed at `/a/b/root` and at `/x/other-name` gives
 *   different `options` and `asked` lists, where this file asserts equal answer sets. A correct build
 *   relativizes at the edge, so both roots give the same answers.
 * - `realpath` answers a link question unmapped. Observable: `packages/a/node_modules/@s/b/src/x.ts`
 *   answers itself where this file asserts the member's path. A correct build maps through the link.
 * - `entries` ignores the case rule. Observable: `SRC` digests as empty where this file asserts it
 *   equals `src`'s under a folding rule. A correct build folds.
 */

import { beforeAll, describe, expect, it } from 'vitest';

import { DEFAULT_PARSE_LIMITS } from '../src/parse-limits.js';
import { rootTreeOf, type RootFacts, type TreeCall } from '../src/projection/root-answers.js';
import { parseTsconfigs, type TsconfigJobInput } from '../src/projection/tsconfig-parse.js';
import type { WorkspaceLink, WorkspaceLinkTable } from '../src/projection/workspace-links.js';
import { tsFacadeOver } from '../src/ts-facade.js';
import { loadVendoredTypeScript, type VendoredTypeScript } from '../src/vendored-typescript.js';

const LISTING = [
  'tsconfig.json',
  'src/a.ts',
  'src/deep/b.ts',
  'packages/a/package.json',
  'packages/a/src/x.ts',
  'packages/b/package.json',
  'packages/b/src/y.ts',
  'packages/a/node_modules/ignored/index.js',
];

/** Package `a` links member `b` as `@s/b`. */
const LINK: WorkspaceLink = { path: 'packages/a/node_modules/@s/b', target: 'packages/b', nodeModules: 'packages/a/node_modules', scope: '@s', name: 'b' };

/** @returns The links keyed under a case rule */
function linksOf(ignoreCase: boolean): WorkspaceLinkTable {
  return { ignoreCase, links: { [ignoreCase ? LINK.path.toLowerCase() : LINK.path]: LINK } };
}

/** @returns The facts of the fixture listing under a case rule */
function factsOf(foldsCase: boolean, listing: readonly string[] = LISTING): RootFacts {
  return { listing, links: linksOf(foldsCase), foldsCase };
}

/** Every question the corpus asks, in the order of the kinds. */
const QUESTIONS = [
  '', 'src', 'src/a.ts', 'src/deep', 'src/missing.ts', 'SRC/A.ts', 'packages/a', 'packages/a/node_modules', 'packages/a/node_modules/@s',
  'packages/a/node_modules/@s/b', 'packages/a/node_modules/@s/b/src/x.ts', 'packages/a/node_modules/ignored', 'packages/a/node_modules/ignored/index.js',
  'node_modules', 'node_modules/b', '..', '../x.ts', '../..',
];
const KINDS: readonly TreeCall[] = ['contentPath', 'fileExists', 'directoryExists', 'entries', 'realpath', 'caseRule'];

describe('the root tree', () => {
  const tree = rootTreeOf(factsOf(false));

  it('answers a file from the listing and a directory from a listed file beneath it', () => {
    expect(tree.answers.contentPath('src/a.ts')).toBe('src/a.ts');
    expect(tree.answers.fileExists('src/a.ts')).toBe(true);
    expect(tree.answers.fileExists('src/missing.ts')).toBe(false);
    expect(tree.answers.fileExists('src')).toBe(false);
    expect(tree.answers.directoryExists('src/deep')).toBe(true);
    expect(tree.answers.directoryExists('')).toBe(true);
    expect(tree.answers.directoryExists('nowhere')).toBe(false);
    expect(tree.entriesOf('src')).toEqual({ files: ['a.ts'], directories: ['deep'] });
    expect(tree.entriesOf('')).toEqual({ files: ['tsconfig.json'], directories: ['packages', 'src'] });
  });

  it('answers a path through a workspace link as the member\'s own, and the link directories as directories', () => {
    expect(tree.answers.realpath('packages/a/node_modules/@s/b/src/x.ts')).toBe('packages/b/src/x.ts');
    expect(tree.answers.contentPath('packages/a/node_modules/@s/b/src/y.ts')).toBe('packages/b/src/y.ts');
    expect(tree.answers.directoryExists('packages/a/node_modules')).toBe(true);
    expect(tree.answers.directoryExists('packages/a/node_modules/@s')).toBe(true);
    expect(tree.entriesOf('packages/a').directories).toEqual(['node_modules', 'src']);
    expect(tree.entriesOf('packages/a/node_modules').directories).toEqual(['@s']);
    expect(tree.entriesOf('packages/a/node_modules/@s').directories).toEqual(['b']);
    expect(tree.entriesOf('packages/a/node_modules/@s/b').files).toEqual(['package.json']);
    // A link's directory is the member's: realpath of the link itself is the member directory.
    expect(tree.answers.realpath('packages/a/node_modules/@s/b')).toBe('packages/b');
  });

  it('holds git content under a node_modules in no tree: only links exist there', () => {
    expect(tree.answers.fileExists('packages/a/node_modules/ignored/index.js')).toBe(false);
    expect(tree.answers.directoryExists('packages/a/node_modules/ignored')).toBe(false);
    expect(tree.answers.realpath('node_modules/b')).toBe('node_modules/b');
  });

  it('answers a path above the root absent, and the identity as its realpath', () => {
    for (const question of ['..', '../x.ts', '../..']) {
      expect(tree.answers.fileExists(question)).toBe(false);
      expect(tree.answers.directoryExists(question)).toBe(false);
      expect(tree.answers.contentPath(question)).toBeNull();
      expect(tree.answers.realpath(question)).toBe(question);
    }
  });

  it('answers a different digest when a directory\'s names change, and one digest for one set of names in any listing order', () => {
    const before = tree.answers.entries('src');
    const added = rootTreeOf(factsOf(false, [...LISTING, 'src/c.ts'])).answers.entries('src');
    const reordered = rootTreeOf(factsOf(false, [...LISTING].reverse())).answers.entries('src');
    expect(added).not.toBe(before);
    expect(reordered).toBe(before);
  });

  it('answers a link directory in another case under a folding rule, its `node_modules` spelled exactly', () => {
    const { answers } = rootTreeOf(factsOf(true));
    expect(answers.directoryExists('PACKAGES/a/node_modules/@S')).toBe(true);
    expect(answers.directoryExists('packages/a/Node_Modules')).toBe(false);
  });

  it('reads the workspace links to build the tree, never to answer a question', () => {
    let scans = 0;
    const links = new Proxy(linksOf(false).links, {
      ownKeys: (target) => {
        scans += 1;
        return Reflect.ownKeys(target);
      },
    });
    const counted = rootTreeOf({ listing: LISTING, links: { ignoreCase: false, links }, foldsCase: false });
    const built = scans;
    expect(built).toBeGreaterThan(0);
    for (const question of QUESTIONS) {
      counted.answers.directoryExists(question);
      counted.answers.entries(question);
    }
    expect(scans).toBe(built);
  });

  it('answers the case rule it was built with', () => {
    expect(tree.answers.caseRule('')).toBe(false);
    expect(rootTreeOf(factsOf(true)).answers.caseRule('')).toBe(true);
  });

  it('folds under a folding rule, answering the listed spelling, and does not otherwise', () => {
    const folding = rootTreeOf(factsOf(true));
    expect(folding.answers.contentPath('SRC/A.ts')).toBe('src/a.ts');
    expect(folding.answers.fileExists('Src/DEEP/B.TS')).toBe(true);
    expect(folding.answers.contentPath('Src/DEEP/B.TS')).toBe('src/deep/b.ts');
    expect(folding.answers.directoryExists('SRC')).toBe(true);
    expect(folding.answers.entries('SRC')).toBe(folding.answers.entries('src'));
    expect(folding.answers.realpath('PACKAGES/A/node_modules/@S/B/src/x.ts')).toBe('packages/b/src/x.ts');
    expect(tree.answers.contentPath('SRC/A.ts')).toBeNull();
    expect(tree.answers.directoryExists('SRC')).toBe(false);
  });

  it('holds no root: the facts clone structurally, and no answer in the corpus is a rooted path', () => {
    const facts = factsOf(false);
    const cloned = rootTreeOf(structuredClone(facts));
    const rooted = /^(?:\/|[A-Za-z]:|\\)/u;
    for (const kind of KINDS) {
      for (const question of QUESTIONS) {
        const answer = tree.answers[kind](question);
        expect(answer).toEqual(cloned.answers[kind](question));
        if (typeof answer === 'string') expect(answer).not.toMatch(rooted);
      }
    }
  });
});

/** The job's input over the fixture: it holds no root, so there is none to vary. */
function jobOf(): TsconfigJobInput {
  const texts = {
    'packages/a/tsconfig.json': JSON.stringify({
      compilerOptions: { outDir: 'out', rootDirs: ['src', 'gen'], typeRoots: ['../b/types'] },
      include: ['src', 'node_modules/@s/b/src'],
    }),
  };
  const { inputBytes, outputRows, outputBytes, outputDepth } = DEFAULT_PARSE_LIMITS;
  return {
    facts: { listing: LISTING, links: linksOf(false), foldsCase: false },
    subjects: ['packages/a/tsconfig.json'],
    texts,
    textIds: { 'packages/a/tsconfig.json': 'rows:packages/a/tsconfig.json' },
    limits: { inputBytes, outputRows, outputBytes, outputDepth },
  };
}

describe('one listing, one job', () => {
  let typescript: VendoredTypeScript;

  beforeAll(async () => {
    typescript = await loadVendoredTypeScript();
  });

  it('answers the same record and document however often, and from a clone, since the job holds no root', () => {
    const facade = tsFacadeOver(typescript);
    const first = parseTsconfigs(facade, jobOf());
    const second = parseTsconfigs(facade, structuredClone(jobOf()));
    expect(first.outcome).toBe('parsed');
    expect(second).toEqual(first);
    // The fixture reaches through the link, so the equality is not over an empty answer.
    expect(JSON.stringify(first)).toContain('packages/b/src/y.ts');
    if (first.outcome === 'parsed') expect(first.subjects[0]?.calls).toBe(second.outcome === 'parsed' ? second.subjects[0]?.calls : undefined);
  });
});
