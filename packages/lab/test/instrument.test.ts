/**
 * Axis C resolution.
 *
 * The load-bearing test in this file is not any of the happy paths — it is
 * {@link expectRejectionNaming}, applied to every way a named vat can fail to
 * exist. A resolver that quietly fell back to a vat on `PATH` would keep every
 * happy-path test green while stamping reports with an instrument that never
 * ran, and nothing downstream could ever detect it. So each failure mode is
 * pinned twice: that it throws at all, and that the message names the path or
 * spec the caller actually gave, because an error that does not is unactionable
 * in a harness that resolves several instruments per run.
 *
 * The other deliberate one is "two builds at the same version" — the property
 * `commit` exists for. Every dev build in this repo carries the semver of the
 * release it branched from, so a resolver that dropped the commit would make
 * two genuinely different instruments compare equal.
 *
 * Third, and the reason every fixture here builds BOTH `dist/bin.js` and
 * `dist/bin/vat.js`: resolving to the wrapper instead of the CLI shipped once
 * already, and no assertion could have caught it while only one of the two files
 * was on disk. A fixture that cannot make the two answers differ tests nothing.
 */


import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, writeFile } from 'node:fs/promises';

import { safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import {
  runGitOrThrow,
} from '@vibe-agent-toolkit/utils/git';
import { normalizedTmpdir, resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import { removeScratchDir , CANNOT_DENY_READS, underTemp } from '@vibe-agent-toolkit/utils/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { prepareInstrument, resolveInstrument } from '../src/harness/instrument.js';
import { type NpxInstallSite, npxInstallSite } from '../src/harness/npx-install.js';
import type { InstrumentSource } from '../src/harness/types.js';

/**
 * Both phases a verb runs, back to back: prepared before any setup, then finished.
 *
 * @param source - The build as named
 * @param site - Where an `npx:` build installs
 * @returns The resolved build
 */
async function resolveSource(source: InstrumentSource, site: NpxInstallSite): ReturnType<typeof resolveInstrument> {
  return resolveInstrument(await prepareInstrument(source), site);
}

/** This checkout — packages/lab/test → packages/lab → packages → root. */
const REPO_ROOT = resolveFromImportMeta(import.meta.url, '../../..');

/** Where an `npx:` build would install — never reached: these cases resolve no pinned spec. */
const NO_INSTALL = npxInstallSite(safePath.join(normalizedTmpdir(), 'lab-instrument-never'), () => {
  throw new Error('this case must install nothing');
});

/** A closure digest: SHA-256, lowercase hex. */
const CLOSURE_DIGEST = /^[0-9a-f]{64}$/;

const SEMVER = /^\d+\.\d+\.\d+/;
const SHA1 = /^[0-9a-f]{40}$/;
const VAT_BIN_SUFFIX = /packages\/cli\/dist\/bin\.js$/;

/** Layout a vat checkout is expected to have, mirrored by the fixtures below. */
const CLI_DIST_DIR = 'packages/cli/dist';
/** The CLI's own entry point — the only thing the harness may measure through. */
const CLI_BIN = 'packages/cli/dist/bin.js';
/** The context-detecting wrapper `package.json` maps `vat` to, sitting beside it. */
const CLI_WRAPPER = 'packages/cli/dist/bin/vat.js';
const CLI_MANIFEST = 'packages/cli/package.json';

/** `chmod 000` denies nothing to uid 0 and binds nothing on Windows. */

let scratch: string;

beforeAll(async () => {
  scratch = await mkdtemp(safePath.join(normalizedTmpdir(), 'lab-instrument-'));
});

afterAll(async () => {
  // Best-effort by design — this suite's 14 fixture git repos are what proved
  // an unbounded teardown can redden a run whose every assertion passed. See
  // `removeScratchDir` for the measurement and why the budget lives here
  // rather than in `hookTimeout`.
  await removeScratchDir(scratch);
});

/**
 * Run git in a fixture, with identity and signing pinned so the test does not
 * depend on the developer's global config.
 *
 * @param cwd - Repository directory
 * @param args - Git arguments
 */
function git(cwd: string, args: string[]): void {
  runGitOrThrow(
    [
      '-c',
      'user.email=lab@example.invalid',
      '-c',
      'user.name=Lab',
      '-c',
      'commit.gpgsign=false',
      '-c',
      'init.defaultBranch=main',
      ...args,
    ],
    { cwd },
  );
}

/** What a fixture tree should be missing, if anything. */
interface FakeTreeOptions {
  /** Version written into packages/cli/package.json. */
  readonly version?: string;
  /** Body of the fake bin — varying it varies the commit. */
  readonly binBody?: string;
  /** Omit dist/bin.js, leaving the wrapper as the only thing on disk. */
  readonly noBin?: boolean;
  /** Omit dist/bin/vat.js, leaving nothing for a wrong resolver to find. */
  readonly noWrapper?: boolean;
  /** Omit packages/cli/package.json. */
  readonly noManifest?: boolean;
  /** Skip `git init` + commit. */
  readonly noGit?: boolean;
}

/**
 * Build a directory that looks like a built vat checkout.
 *
 * Both entry points exist by default — see this file's header. Leaving the
 * wrapper out would make every "resolves to bin.js" assertion pass for the wrong
 * reason.
 *
 * @param name - Subdirectory of the scratch dir to create
 * @param options - Which pieces to leave out, and what to put in the rest
 * @returns Absolute path to the fixture tree
 */
async function makeTree(name: string, options: FakeTreeOptions = {}): Promise<string> {
  const root = safePath.join(scratch, name);
  await mkdir(safePath.join(root, `${CLI_DIST_DIR}/bin`), { recursive: true });

  if (options.noBin !== true) {
    await writeFile(safePath.join(root, CLI_BIN), options.binBody ?? '#!/usr/bin/env node\n');
  }
  if (options.noWrapper !== true) {
    await writeFile(safePath.join(root, CLI_WRAPPER), '// context-detecting wrapper\n');
  }
  if (options.noManifest !== true) {
    await writeFile(
      safePath.join(root, CLI_MANIFEST),
      JSON.stringify({ name: '@vibe-agent-toolkit/cli', version: options.version ?? '0.1.42' }),
    );
  }
  if (options.noGit !== true) {
    git(root, ['init']);
    git(root, ['add', '--all']);
    git(root, ['commit', '--message', `fixture ${name}`]);
  }
  return root;
}

/**
 * Assert that resolution rejects, and that the message names each fragment —
 * normally the exact path or spec the caller supplied.
 *
 * @param source - The instrument source expected to fail
 * @param fragments - Substrings the message must contain
 */
async function expectRejectionNaming(
  source: InstrumentSource,
  ...fragments: string[]
): Promise<void> {
  const outcome: unknown = await resolveSource(source, NO_INSTALL).then(
    () => null,
    (error: unknown) => error,
  );
  expect(outcome, 'resolveInstrument resolved where it must have thrown').toBeInstanceOf(Error);
  const { message } = outcome as Error;
  for (const fragment of fragments) {
    expect(message).toContain(fragment);
  }
}

/**
 * Assert which entry point an instrument resolves to, having first proved the
 * fixture could have answered differently.
 *
 * The `alternative` check is the whole point: without a wrapper on disk, "it
 * chose bin.js" is indistinguishable from "bin.js was all there was".
 *
 * @param source - The instrument source to resolve
 * @param expected - The entry point it must choose
 * @param alternative - The entry point it must NOT choose, which must exist
 */
async function expectEntryPoint(
  source: InstrumentSource,
  expected: string,
  alternative: string,
): Promise<void> {
  expect(existsSync(alternative), 'fixture cannot distinguish the two answers').toBe(true);

  const resolved = await resolveSource(source, NO_INSTALL);

  expect(resolved.leadingArgs).toHaveLength(1);
  expect(toForwardSlash(resolved.leadingArgs[0] ?? '')).toBe(toForwardSlash(expected));
}

describe('resolveInstrument — kind: tree', () => {
  it('resolves this checkout to its built bin, its version, and its HEAD commit', async () => {
    const resolved = await resolveSource({ kind: 'tree', path: REPO_ROOT }, NO_INSTALL);

    expect(resolved.command).toBe(process.execPath);
    expect(resolved.leadingArgs).toHaveLength(1);

    const bin = resolved.leadingArgs[0] ?? '';
    expect(toForwardSlash(bin)).toMatch(VAT_BIN_SUFFIX);
    expect(existsSync(bin)).toBe(true);

    expect(resolved.version.version).toMatch(SEMVER);
    expect(resolved.version.commit).toMatch(SHA1);
    expect(resolved.version.closure).toMatch(CLOSURE_DIGEST);
  });

  it('stamps the SAME closure for this checkout named as tree: and as dist:', async () => {
    // The two routes start the closure walk from different inputs — the checkout
    // root and the dist directory — and must land on one package root. A route
    // that digested from the wrong directory would stamp a different (or no)
    // closure for the very same bytes.
    const tree = await resolveSource({ kind: 'tree', path: REPO_ROOT }, NO_INSTALL);
    const dist = await resolveSource({
      kind: 'dist',
      path: safePath.join(REPO_ROOT, CLI_DIST_DIR),
    }, NO_INSTALL);

    expect(tree.version.closure).toMatch(CLOSURE_DIGEST);
    expect(dist.version.closure).toBe(tree.version.closure);
  });

  it('distinguishes two builds carrying the same version by their commit', async () => {
    const first = await resolveSource({
      kind: 'tree',
      path: await makeTree('same-version-a', { version: '0.1.42', binBody: '// build A\n' }),
    }, NO_INSTALL);
    const second = await resolveSource({
      kind: 'tree',
      path: await makeTree('same-version-b', { version: '0.1.42', binBody: '// build B\n' }),
    }, NO_INSTALL);

    expect(second.version.version).toBe(first.version.version);
    expect(first.version.commit).toMatch(SHA1);
    expect(second.version.commit).toMatch(SHA1);
    expect(second.version.commit).not.toBe(first.version.commit);
  });

  /**
   * The shipped bug: `dist/bin/vat.js` is the cwd-detecting wrapper, and the
   * harness runs every command with cwd set to the SUBJECT. An A/B of two
   * checkouts against an adopter therefore ran the adopter's own installed vat
   * on both arms, agreed with itself, and stamped both reports with the two
   * commits under test.
   */
  it('resolves the CLI entry point, not the cwd-detecting wrapper beside it', async () => {
    const root = await makeTree('both-entry-points');

    await expectEntryPoint(
      { kind: 'tree', path: root },
      safePath.join(safePath.resolve(root), CLI_BIN),
      safePath.join(root, CLI_WRAPPER),
    );
  });

  /**
   * The shipped defect this pins: a run measured a build made from a tree with
   * substantial uncommitted changes, and the header said
   * `Instrument: vat 0.2.0-rc.2 (7b65ba86)` with nothing to indicate the bytes
   * measured were not that commit's. The SUBJECT side had detected and printed
   * `(DIRTY working tree)` all along; axis C never asked.
   *
   * The pair of assertions is the point. Asserting only that a dirty tree
   * reports `true` would pass equally well for a resolver that hard-coded it, so
   * the same fixture is measured clean first and dirtied afterwards — one tree,
   * two answers.
   */
  it('reports the instrument checkout as clean, then as dirty once it is edited', async () => {
    const root = await makeTree('dirty-instrument');

    expect((await resolveSource({ kind: 'tree', path: root }, NO_INSTALL)).version.dirty).toBe(false);

    await writeFile(safePath.join(root, CLI_BIN), '// edited, never committed\n');

    const dirty = await resolveSource({ kind: 'tree', path: root }, NO_INSTALL);
    expect(dirty.version.dirty).toBe(true);
    // The commit is still stamped — a dirty build is measured, not refused. The
    // label is what keeps the stamp honest.
    expect(dirty.version.commit).toMatch(SHA1);
  });

  it('counts an untracked file as dirty, matching what the subject axis counts', async () => {
    // Same definition on both axes, because it is literally the same function —
    // see `harness/git-state.ts`. A resolver that only looked at tracked files
    // would call a tree clean that the subject side calls dirty, and one report
    // would then carry two meanings of the word.
    const root = await makeTree('untracked-instrument');
    await writeFile(safePath.join(root, 'scratch-note.txt'), 'not committed\n');

    expect((await resolveSource({ kind: 'tree', path: root }, NO_INSTALL)).version.dirty).toBe(true);
  });

  it('throws naming the path when the tree does not exist', async () => {
    const missing = safePath.join(scratch, 'no-such-checkout');
    await expectRejectionNaming({ kind: 'tree', path: missing }, missing);
  });

  it('throws naming the expected bin when the tree was never built', async () => {
    const root = await makeTree('unbuilt', { noBin: true, noWrapper: true });
    await expectRejectionNaming({ kind: 'tree', path: root }, safePath.join(root, CLI_BIN));
  });

  it('throws naming the missing bin.js when only the wrapper was built', async () => {
    const root = await makeTree('wrapper-only-tree', { noBin: true });
    await expectRejectionNaming({ kind: 'tree', path: root }, safePath.join(root, CLI_BIN));
  });

  it('throws naming the manifest when packages/cli/package.json is missing', async () => {
    const root = await makeTree('no-manifest', { noManifest: true });
    await expectRejectionNaming({ kind: 'tree', path: root }, safePath.join(root, CLI_MANIFEST));
  });

  it('throws naming the tree when it is not a git checkout', async () => {
    const root = await makeTree('no-git', { noGit: true });
    await expectRejectionNaming({ kind: 'tree', path: root }, root);
  });

  it('throws rather than borrowing an enclosing repository’s HEAD', async () => {
    const outer = await makeTree('outer-repo');
    const nested = safePath.join(outer, 'vendor/vat');
    await mkdir(safePath.join(nested, `${CLI_DIST_DIR}/bin`), { recursive: true });
    await writeFile(safePath.join(nested, CLI_BIN), '// nested\n');
    await writeFile(
      safePath.join(nested, CLI_MANIFEST),
      JSON.stringify({ version: '9.9.9' }),
    );

    await expectRejectionNaming({ kind: 'tree', path: nested }, nested);
  });
});

describe('resolveInstrument — kind: dist', () => {
  it('resolves a dist directory with a null commit', async () => {
    const resolved = await resolveSource({
      kind: 'dist',
      path: safePath.join(REPO_ROOT, CLI_DIST_DIR),
    }, NO_INSTALL);

    expect(resolved.command).toBe(process.execPath);
    expect(toForwardSlash(resolved.leadingArgs[0] ?? '')).toMatch(VAT_BIN_SUFFIX);
    expect(resolved.version.version).toMatch(SEMVER);
    expect(resolved.version.commit).toBeNull();
    // A dist: arm has no commit, so the closure is the only thing naming its bytes.
    expect(resolved.version.closure).toMatch(CLOSURE_DIGEST);
  });

  it('resolves a bin file named directly, and reads the nearest package.json', async () => {
    const resolved = await resolveSource({
      kind: 'dist',
      path: safePath.join(REPO_ROOT, CLI_BIN),
    }, NO_INSTALL);

    expect(toForwardSlash(resolved.leadingArgs[0] ?? '')).toMatch(VAT_BIN_SUFFIX);
    expect(resolved.version.commit).toBeNull();
  });

  it('reads no commit even from a dist sitting inside a git checkout', async () => {
    const root = await makeTree('dist-inside-git');
    const resolved = await resolveSource({
      kind: 'dist',
      path: safePath.join(root, CLI_DIST_DIR),
    }, NO_INSTALL);

    expect(resolved.version.version).toBe('0.1.42');
    expect(resolved.version.commit).toBeNull();
    // And no dirtiness claim either, even though a checkout is right there: the
    // built artifact is what runs, and `dist:` deliberately does not ask the
    // tree around it anything. A `false` here would be the confident wrong
    // answer this null exists to prevent.
    expect(resolved.version.dirty).toBeNull();
  });

  it('resolves a dist directory to bin.js, not to the wrapper beside it', async () => {
    const dist = safePath.join(await makeTree('dist-both-entry-points'), CLI_DIST_DIR);

    await expectEntryPoint(
      { kind: 'dist', path: dist },
      safePath.join(dist, 'bin.js'),
      safePath.join(dist, 'bin/vat.js'),
    );
  });

  /**
   * `dist:` takes a file path verbatim, so the wrapper is one plausible typo
   * away from being measured — and it would run, and produce a complete report
   * of a binary nobody chose.
   */
  it('refuses the wrapper named directly, and points at bin.js instead', async () => {
    const root = await makeTree('dist-wrapper-named');

    await expectRejectionNaming(
      { kind: 'dist', path: safePath.join(root, CLI_WRAPPER) },
      safePath.join(root, CLI_WRAPPER),
      'wrapper',
      safePath.join(root, CLI_BIN),
    );
  });

  it('names the wrapper rather than reporting nothing when a dist holds only it', async () => {
    const dist = safePath.join(await makeTree('dist-wrapper-only', { noBin: true }), CLI_DIST_DIR);

    await expectRejectionNaming(
      { kind: 'dist', path: dist },
      safePath.join(dist, 'bin/vat.js'),
      'wrapper',
    );
  });

  it('throws naming the path when nothing is there', async () => {
    const missing = safePath.join(scratch, 'no-such-dist');
    await expectRejectionNaming({ kind: 'dist', path: missing }, missing);
  });

  it.skipIf(CANNOT_DENY_READS)(
    'propagates a refusal to look at the path, rather than reporting "no entry point"',
    async () => {
      // "Nothing there" and "you may not look" must not read the same: the
      // first is answered by building, the second by fixing permissions, and
      // a harness that says the former for the latter sends the user to the
      // wrong remedy.
      const locked = safePath.join(scratch, 'locked-dist');
      await mkdir(locked, { recursive: true });
      await writeFile(safePath.join(locked, 'bin.js'), '');
      await chmod(locked, 0o000);
      try {
        await expect(
          resolveSource({ kind: 'dist', path: safePath.join(locked, 'bin.js') }, NO_INSTALL),
        ).rejects.toMatchObject({ code: 'EACCES' });
      } finally {
        await chmod(locked, 0o700);
      }
    },
  );

  it('throws naming the path and the candidates tried when a directory holds no entry point', async () => {
    const empty = safePath.join(scratch, 'empty-dist');
    await mkdir(empty, { recursive: true });
    await expectRejectionNaming(
      { kind: 'dist', path: empty },
      empty,
      safePath.join(empty, 'bin.js'),
    );
  });
});

describe('resolveInstrument — kind: npx', () => {
  const PINNED: readonly (readonly [spec: string, version: string])[] = [
    ['@vibe-agent-toolkit/cli@0.1.41', '0.1.41'],
    ['vibe-agent-toolkit@1.2.3', '1.2.3'],
    ['@vibe-agent-toolkit/cli@0.1.42-rc.5', '0.1.42-rc.5'],
  ];

  /**
   * npm strips build metadata from a version, so the installed cli's manifest can
   * never carry it: an install would always end refused. Refused before setup instead.
   */
  it.for(['@vibe-agent-toolkit/cli@1.0.0+build.7', 'vibe-agent-toolkit@0.1.42-rc.5+sha.1'] as const)(
    'refuses %s, whose build metadata npm strips, before installing',
    async (spec) => {
      await expectRejectionNaming({ kind: 'npx', spec }, `"${spec}"`, 'build metadata');
    },
  );

  it.for(PINNED)('prepares %s to its pin and installs nothing: the install waits for the arms root', async ([spec, version]) => {
    expect(await prepareInstrument({ kind: 'npx', spec })).toEqual({ kind: 'npx', pin: { name: spec.slice(0, spec.lastIndexOf('@')), version } });
  });

  it.for(PINNED)('installs %s and requires its cli to be the pinned version', async ([spec, version]) => {
    // The install lays down a cli of ANOTHER version: the refusal names the version the spec pinned.
    const installed: string[] = [];
    const site = npxInstallSite(await mkdtemp(safePath.join(scratch, 'npx-arms-')), async (given, prefix) => {
      installed.push(given);
      const cli = safePath.join(underTemp(prefix, scratch), 'node_modules/@vibe-agent-toolkit/cli');
      await mkdir(safePath.join(cli, 'dist'), { recursive: true });
      await writeFile(safePath.join(cli, 'dist/bin.js'), '');
      await writeFile(safePath.join(cli, 'package.json'), JSON.stringify({ name: '@vibe-agent-toolkit/cli', version: '9.9.9-other' }));
    });

    await expect(resolveSource({ kind: 'npx', spec }, site)).rejects.toThrow(`9.9.9-other, not ${version}`);
    expect(installed).toEqual([spec]);
  });

  /**
   * Unpinned is an ERROR, not a `latest` stamp — documented in the module
   * header. A dist-tag or a range resolves against the registry at run time, so
   * two reports stamped from it would claim to be the same instrument while
   * potentially being different builds. Resolution also has to work offline,
   * and asking npm what `latest` is today would be a network call.
   */
  const UNPINNED = [
    '@vibe-agent-toolkit/cli',
    'vat',
    '@vibe-agent-toolkit/cli@latest',
    '@vibe-agent-toolkit/cli@next',
    '@vibe-agent-toolkit/cli@^0.1.0',
    '@vibe-agent-toolkit/cli@0.1',
    'vat@',
  ] as const;

  it.for(UNPINNED)('refuses the unpinned spec %s', async (spec) => {
    await expectRejectionNaming({ kind: 'npx', spec }, `"${spec}"`);
  });

  /**
   * Version-shaped, but not strict semver: a leading zero in a numeric part or a
   * numeric prerelease identifier, an empty prerelease identifier. npm would read
   * none of them as the exact version it names.
   */
  const NOT_SEMVER = ['01.2.3', '1.02.3', '1.2.3-rc.05', '1.2.3-.', '1.2.3-a..b'] as const;

  it.for(NOT_SEMVER)('refuses vibe-agent-toolkit@%s, which is not strict semver, before installing', async (version) => {
    const spec = `vibe-agent-toolkit@${version}`;
    await expectRejectionNaming({ kind: 'npx', spec }, `"${spec}" is not pinned`);
  });

  /**
   * Pinned-looking, but not VAT. A path, tarball, git ref or alias would install
   * something other than a published version under a label that claims one; and any
   * other registry package could carry a dependency aliased to the cli's name, or a
   * bundled copy of it, that passes every later check.
   */
  const NOT_VAT = [
    'left-pad@1.0.0',
    'vat@1.2.3',
    '@vibe-agent-toolkit/rag@0.2.0',
    '@vibe-agent-toolkit/cli-extra@0.2.0',
    'vibe-agent-toolkit-fork@0.2.0',
    '../../../../home/me/proj@0.2.0',
    './proj@0.2.0',
    '/abs/proj@0.2.0',
    'https://host/x.tgz?@0.2.0',
    'file:../proj@0.2.0',
    'npm:vibe-agent-toolkit@0.2.0',
    'alias@npm:vibe-agent-toolkit@0.2.0',
    'github:owner/repo@0.2.0',
    'git+ssh://git@host/repo.git@0.2.0',
    '@scope/a/b@0.2.0',
    '@scope/..@0.2.0',
    '..@0.2.0',
    '.hidden@0.2.0',
    '_private@0.2.0',
    'Vibe-Agent-Toolkit@0.2.0',
    String.raw`a\b@0.2.0`,
    `${'a'.repeat(215)}@0.2.0`,
  ] as const;

  it.for(NOT_VAT)('refuses %s, which is not vibe-agent-toolkit or @vibe-agent-toolkit/cli, before installing', async (spec) => {
    await expectRejectionNaming({ kind: 'npx', spec }, `"${spec}" does not name VAT`);
  });

  it('refuses an empty spec', async () => {
    await expectRejectionNaming({ kind: 'npx', spec: '   ' }, 'the npx: spec is empty');
  });
});

/**
 * The instrument's own filesystem root, which the `io` facet uses to rewrite an
 * absolute call site into `packages/resources/dist/content-key.js:141`.
 *
 * Wrong here is not a crash. A root that is absent where it should be present
 * leaves every site absolute and machine-specific, so two reports of the same
 * work never share a site key and the N+1 detector sees a hundred lukewarm sites
 * instead of one hot one. A root that is present where it should be absent
 * bakes an `npx` cache path into the report. Both produce a complete, valid,
 * useless report — so all three cases are pinned, not just the interesting one
 * (the `npx` one in `integration/npx-install.integration.test.ts`).
 */
describe('resolveInstrument — the instrument root', () => {
  it('roots a tree at the checkout, not at its built bin', async () => {
    const root = await makeTree('rooted-tree');

    const resolved = await resolveSource({ kind: 'tree', path: root }, NO_INSTALL);

    expect(resolved.root).toBe(safePath.resolve(root));
  });

  it('roots a dist at the package that owns the manifest, not at the path named', async () => {
    const root = await makeTree('rooted-dist');

    // Named two directories BELOW the package root, and by a file rather than a
    // directory. Rooting at the caller's path would make every site outside
    // `dist/bin` look foreign and leave it absolute.
    const resolved = await resolveSource({
      kind: 'dist',
      path: safePath.join(root, CLI_BIN),
    }, NO_INSTALL);

    expect(resolved.root).toBe(safePath.resolve(safePath.join(root, 'packages/cli')));
  });
});
