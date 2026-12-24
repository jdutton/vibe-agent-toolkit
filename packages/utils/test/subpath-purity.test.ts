import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { resolveFromImportMeta } from '../src/io.js';
import { safePath } from '../src/path.js';

import { collectReachedModules, sourceFilesUnder } from './helpers/reached-modules.js';

const srcDir = resolveFromImportMeta(import.meta.url, '..', 'src');

/** Deterministic order, so the sets below can be asserted by equality. */
function sorted(values: Set<string>): string[] {
  return [...values].sort((a, b) => a.localeCompare(b));
}

/** Reached modules for a `src/` entry, in deterministic order for equality assertions. */
function reachedFromEntry(entryFile: string): { builtins: string[]; thirdParty: string[] } {
  const reached = collectReachedModules(safePath.join(srcDir, entryFile));
  return { builtins: sorted(reached.builtins), thirdParty: sorted(reached.thirdParty) };
}

describe('the recorded-calls entry reaches no filesystem and no os', () => {
  // `node:crypto` is the digest and does no I/O. `contentAnswer` reads the disk and lives on `./io`:
  // re-exporting it from `recorded-calls.ts` puts `node:fs` here and this goes red (observable:
  // the reached builtin list; a correct build reaches `node:crypto` alone).
  it('reaches node:crypto and nothing else', () => {
    expect(reachedFromEntry('recorded-calls.ts').builtins).toEqual(['node:crypto']);
  });
});

describe('pure subpath entries reach no Node builtin', () => {
  // `text.ts` is here BY DESIGN, not by accident: `decodeTextContent` decides
  // what bytes say and never fetches them, so bytes from a git blob, an HTTP
  // body or a zip entry decode through the same function as bytes from disk. The
  // read-a-file half deliberately lives on `./io` instead. If this row ever gains
  // a builtin, that split has been undone.
  it.each(['zod.ts', 'yaml.ts', 'text.ts', 'reduce-outcomes.ts'])(
    '%s has an empty node: builtin set',
    (entry) => {
      expect(reachedFromEntry(entry).builtins).toEqual([]);
    },
  );

  // `path.ts` and `glob.ts` legitimately reach `node:path` — both re-export from
  // `path-core.ts`, whose sole import is `node:path`. What must never appear here
  // is `node:fs`, `node:os`, or `node:url`.
  it.each(['path.ts', 'glob.ts'])('%s reaches node:path and nothing else', (entry) => {
    expect(reachedFromEntry(entry).builtins).toEqual(['node:path']);
  });
});

/**
 * The README's "Resolves with zero deps installed?" column is a claim about
 * third-party reach, not builtin reach. Every `yes` row below is an entry whose
 * expected third-party set is `[]`; asserting the exact set (rather than only
 * "is it empty") means adding a dependency to a *non*-portable entry also has to
 * be a deliberate, reviewed edit.
 */
/** The git package `runGit` wraps; reached by every entry that can run git. */
const VV_GIT = '@vibe-validate/git';

describe('every subpath entry reaches exactly the third-party packages the README documents', () => {
  it.each([
    { entry: 'path.ts', thirdParty: [] },
    { entry: 'zod.ts', thirdParty: [] },
    { entry: 'text.ts', thirdParty: [] },
    { entry: 'recorded-calls.ts', thirdParty: [] },
    { entry: 'reduce-outcomes.ts', thirdParty: [] },
    { entry: 'worker-io.ts', thirdParty: [] },
    { entry: 'glob.ts', thirdParty: [] },
    { entry: 'io.ts', thirdParty: [] },
    { entry: 'testing.ts', thirdParty: [] },
    { entry: 'yaml.ts', thirdParty: ['yaml'] },
    // The two archive libraries, and the ONLY entry that reaches either: every tarball and ZIP
    // VAT reads goes through this subpath (`no-restricted-imports` bans both everywhere else).
    { entry: 'archive.ts', thirdParty: ['adm-zip', 'tar'] },
    // Loaded by the first request, not by importing the entry: this is reach, and only here.
    { entry: 'net.ts', thirdParty: ['proxy-agent'] },
    // The pattern library, and the ONLY entry that reaches it: it walks with our counted functions.
    { entry: 'expand.ts', thirdParty: ['glob'] },
    // `@vibe-validate/git` is reached only through the git primitives
    // (`io/git/primitives.ts`), the one module that imports it. `which` is
    // reached only through the process primitives (`whichSync`), which the
    // hardened spawn resolves its binary with. The git primitives start the
    // object reader (a long-lived `cat-file --batch` child the synchronous
    // executor cannot be) through that hardened spawn at place git, so every
    // entry that can run git reaches `which` through that one chokepoint. What
    // must never appear is a module other than the process primitives importing
    // `which` (a second binary lookup, and a second spawn route): the test
    // below holds that, these rows only record the reach.
    // No git: the `vat` wrapper and every command load this entry, and the package brings 97 files.
    { entry: 'process.ts', thirdParty: ['which'] },
    { entry: 'git.ts', thirdParty: [VV_GIT, 'ignore', 'which'] },
    { entry: 'crawl.ts', thirdParty: [VV_GIT, 'picomatch', 'which'] },
    // ⛔ THE ROW THAT MUST STAY EMPTY. Every other row above says "this entry
    // costs its consumer these packages"; this one says the entry with ~245
    // in-repo importers plus published adopters costs them NOTHING. A package
    // appearing here is not a test to update — it is a domain that has leaked
    // back onto the barrel and needs its own entry, the way `./skill-test`
    // did. An approved-list cannot express that, which is why this is `[]`
    // asserted by equality rather than a set of blessed names.
    { entry: 'index.ts', thirdParty: [] },
  ])('$entry reaches $thirdParty', ({ entry, thirdParty }) => {
    expect(reachedFromEntry(entry).thirdParty).toEqual(thirdParty);
  });
});

describe('one module resolves a binary on PATH', () => {
  // `which` is how the hardened spawn finds a binary; a second importer is a second lookup and a
  // second spawn route the process primitives do not count.
  it('only the process primitives import `which`', () => {
    const importers = sourceFilesUnder(srcDir)
      .filter((file) => /\b(?:from|import|require)[\s(]*['"]which['"]/u.test(readFileSync(file, 'utf8')))
      .map((file) => safePath.relative(srcDir, file));
    expect(importers).toEqual(['io/process/primitives.ts']);
  });
});

describe('the walker actually detects what it claims to (negative controls)', () => {
  it('finds node:fs and node:os reachable from io.ts', () => {
    const { builtins } = reachedFromEntry('io.ts');
    expect(builtins).toContain('node:fs');
    expect(builtins).toContain('node:os');
  });

  // If bare specifiers were dropped (the bug this collector was extended to fix),
  // every third-party expectation above would be trivially satisfiable by `[]`.
  it('finds picomatch reachable from crawl.ts', () => {
    expect(reachedFromEntry('crawl.ts').thirdParty).toContain('picomatch');
  });

  /**
   * The detector itself, exercised on one edge of every shape.
   *
   * The rows above can only be trusted to the extent the walker can SEE an edge.
   * With the old `/from\s+'([^']+)'/gu` this fixture reported one package out of
   * five: a bare side-effect import, a double-quoted import, and both dynamic
   * `import()` forms were invisible — and a lazy dynamic import is exactly how a
   * heavy optional runtime ends up installed for every adopter while the entry
   * still looks pure.
   *
   * `node:crypto` is the transitive half: it is reachable only THROUGH the
   * `export … from` edge, so its presence proves the walker followed that edge
   * instead of merely logging its specifier.
   */
  it('sees a module edge of every shape, and no sentence that looks like one', () => {
    const entry = resolveFromImportMeta(
      import.meta.url,
      'fixtures',
      'import-shapes',
      'entry.ts',
    );
    const reached = collectReachedModules(entry);

    expect(sorted(reached.thirdParty)).toEqual([
      'cjs-required-pkg',
      'double-quoted-pkg',
      'dynamic-double-pkg',
      'dynamic-single-pkg',
      'side-effect-pkg',
    ]);
    expect(sorted(reached.builtins)).toEqual(['node:crypto']);
  });

  // The "cannot pass vacuously" guarantee, exercised rather than asserted: a graph
  // with an edge the walker cannot follow must fail loudly, not return a small set.
  it('throws rather than silently skipping an unresolvable relative import', () => {
    const dangling = resolveFromImportMeta(
      import.meta.url,
      'fixtures',
      'dangling-import',
      'entry.ts',
    );
    expect(() => collectReachedModules(dangling)).toThrow(/could not resolve source file/u);
  });
});
