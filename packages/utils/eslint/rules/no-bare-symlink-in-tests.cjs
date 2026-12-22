/**
 * ESLint rule: no-bare-symlink-in-tests
 *
 * Bans unguarded `symlinkSync()` / `symlink()` from `node:fs` or `node:fs/promises`,
 * however reached (`fs-binding-scan.cjs`: a named import, a namespace, a destructure,
 * the io fs primitives and the published `./io` subpath that wrap them, and a purpose
 * call `outside.symlinkSync(purpose, …)`), called or handed on, with a different
 * remedy on each side of the test boundary:
 *
 * - **test files** → route through `createSymlink()` / `createSymlinkAsync()`
 *   from `@vibe-agent-toolkit/utils/io`, which require a probed capability token.
 * - **shipped code** → there is no wrapper to route through, and there must not
 *   be: `createSymlink()` needs a probed capability token and only a test can
 *   `skip()` on its absence, so pointing production code at it would be worse
 *   advice than the bare call. Prefer a
 *   junction for a directory link on win32, or catch the failure and name the
 *   missing privilege. An `eslint-disable` justification is the sanctioned way
 *   to say "this is the guarded form" — see `dev-tools/src/link-workspace-packages.ts`,
 *   which makes a junction on win32 and names the package a failure was for.
 *
 * ⚠️ **The name is now narrower than the rule.** It covers shipped code too;
 * renaming it is a public-API change to `@vibe-agent-toolkit/utils/eslint` and
 * has not been done.
 *
 * Why: creating a symlink on Windows needs Developer Mode or
 * `SeCreateSymbolicLinkPrivilege`, which most dev boxes and CI agents lack. A
 * bare `symlinkSync()` call throws `EPERM` there with no visible skip — the
 * test just fails, or (worse) the failure is masked by a `try`/`catch` that
 * swallows it silently. `createSymlink()`/`createSymlinkAsync()` require a
 * `SymlinkCapability` token as their first argument, and the only way to mint
 * one is `symlinkCapability()`, which performs the real probe. That token
 * requirement is what this rule enforces structurally: a test cannot reach the
 * real syscall without first proving — or explicitly declining via vitest's
 * `skip()` — that the host supports it.
 *
 * No auto-fix: unlike a straight rename, the replacement needs a capability
 * token threaded from a probe call, which is a judgment call about where that
 * probe belongs in the surrounding test (per-test via `{ skip }`, or hoisted
 * to a shared `beforeAll`) that a mechanical fixer cannot make safely.
 */

const {
  EXEMPT_FILES_SCHEMA,
  UNANCHORED_EXEMPT_FILE,
  UNANCHORED_EXEMPT_MESSAGE,
  createConfigurableExemptPathMatcher,
  isTestFile,
  reportUnanchoredExemptEntries,
} = require('./exempt-path-matcher.cjs');
const { FS_MODULES, fsBindingVisitors } = require('./fs-binding-scan.cjs');

/** Each banned function and the capability-gated helper a test routes it through. */
const SAFE_FN_FOR = new Map([
  ['symlinkSync', 'createSymlink'],
  ['symlink', 'createSymlinkAsync'],
]);

module.exports = {
  meta: {
    type: 'problem',
    docs: {
      description:
        'Ban unguarded fs.symlinkSync()/fs.symlink() — route tests through createSymlink()/createSymlinkAsync(), and guard shipped code against the Windows privilege requirement',
      category: 'Filesystem and process',
      bans: 'unguarded `fs.symlinkSync()` / `fs.promises.symlink()`',
      useInstead: 'in tests: `createSymlink(cap, …)` / `createSymlinkAsync(cap, …)`; in shipped code: a win32 junction, or a `catch` naming the privilege',
      subpath: '/io',
      // Not in `recommended`: half its advice is unreachable without a helper the
      // consumer may not have. In a test file it points at `createSymlink()` /
      // `createSymlinkAsync()` on THIS package's `./io` subpath, routed through
      // a probed capability token and the vitest-specific `skip()` idiom; an adopter
      // on a different runner should not silently inherit that. Its shipped-code
      // half (`unguardedSymlink`) is portable advice on its own — the two share one
      // rule id and cannot be enabled separately, and the test half is what keeps
      // the pair out. VAT enables the whole rule explicitly.
      recommended: false,
      recommendedSeverity: 'error',
    },
    fixable: null,
    schema: [EXEMPT_FILES_SCHEMA],
    messages: {
      noBareSymlink:
        'Bare {{fn}}() in a test file can throw EPERM on Windows without Developer Mode. ' +
        'Probe with symlinkCapability() and call {{safeFn}}(cap, ...) from @vibe-agent-toolkit/utils/io, ' +
        "routing a missing capability through vitest's skip() rather than a silent return.",
      // Deliberately a different remedy, not a reworded version of the same one.
      // Production code cannot `skip()`, and `createSymlink()` needs a probed capability token
      // whose absence only a test can route to `skip()` — telling shipped code to
      // use it would be worse advice than the bare call.
      unguardedSymlink:
        'Unguarded {{fn}}() will throw EPERM on Windows unless the process holds ' +
        'SeCreateSymbolicLinkPrivilege (Developer Mode or an elevated shell) — most user machines ' +
        'and CI agents do not. For a DIRECTORY link prefer a junction on win32 ' +
        "(`process.platform === 'win32' ? 'junction' : 'dir'`, absolute target), which needs no " +
        'elevation; otherwise catch the failure and say what privilege is missing, or degrade to a copy. ' +
        'If this platform is deliberately out of scope, say so in an eslint-disable justification.',
      [UNANCHORED_EXEMPT_FILE]: UNANCHORED_EXEMPT_MESSAGE,
    },
  },

  create(context) {
    const filename = context.getFilename();

    const exemptMatcherFor = createConfigurableExemptPathMatcher([]);
    if (exemptMatcherFor(context)(filename)) {
      // Still surface a malformed exemption list: the file we are standing in
      // may be exempt only BECAUSE the entry is unanchored.
      return {
        Program(node) {
          reportUnanchoredExemptEntries(context, node);
        },
      };
    }

    // Test files and shipped code are both covered, with different remedies.
    //
    // The rule was test-only for one revision, and that left two blind spots
    // that mattered: VAT's own `src/` fixture builders (`trap-corpus.ts` had to
    // be migrated by hand precisely because no rule could see it), and — since
    // this rule ships publicly on `@vibe-agent-toolkit/utils/eslint` — every
    // adopter's production code, which faces the identical Windows hazard with
    // none of the test lane's ability to skip.
    //
    // ⚠️ Extending it is what MAKES `exemptFiles` load-bearing:
    // `packages/utils/src/io/fs/symlink.ts` holds the one sanctioned
    // `symlinkSync` call and is not a test file, so it was previously excluded
    // for free. It now needs a real exemption entry in eslint.config.js.
    const messageId = isTestFile(filename) ? 'noBareSymlink' : 'unguardedSymlink';

    // Every use of either function, however it is reached: the one scan every rule banning an fs
    // function shares (`fs-binding-scan.cjs`), so the io primitives, the published `./io` subpath
    // and a purpose call (`outside.symlinkSync(purpose, …)`) are seen as `node:fs` is.
    const scan = fsBindingVisitors(context, {
      modules: new Set(FS_MODULES),
      banned: new Set(SAFE_FN_FOR.keys()),
      report: (node, fn) => {
        if (fn !== '*') {
          context.report({ node, messageId, data: { fn, safeFn: SAFE_FN_FOR.get(fn) } });
        }
      },
    });

    return {
      ...scan,
      Program(node) {
        reportUnanchoredExemptEntries(context, node);
      },
    };
  },
};
