/**
 * Unit tests for permission-matcher.ts
 * Verifies our reimplementation of Claude Code's permission matching logic.
 */

import path from 'node:path';
import { GCProfiler } from 'node:v8';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { describe, expect, it } from 'vitest';

import { compilePathPattern, matchesPathPattern } from '../src/settings/path-pattern.js';
import {
  classifyBashRule,
  isSubsumedBy,
  matchesAllowRule,
  matchesBashRule,
  matchesDenyRule,
  matchesPathRule,
  matchesPermissionRule,
  parseBashRuleContent,
  parsePermissionRule,
  relativePathUnderRoot,
  ruleConstrainsDeclaration,
} from '../src/settings/permission-matcher.js';

// Every suite from here to the lane suites at the bottom of this file pins the
// ALLOW lane, and says so by binding it once rather than repeating the argument
// ~70 times. `matchesBashRule`'s `lane` is REQUIRED with no default precisely so
// that a caller cannot leave the question unanswered; binding it here answers it
// out loud. The deny/ask lane is exercised explicitly at the bottom, and the
// lane-neutral cases (path resolution, tool-name comparison) are asserted in
// every lane there.
const allowsBash = (command: string, rule: string): boolean =>
  matchesBashRule(command, rule, 'allow');

// A plugin directory that is deliberately NOT process.cwd(): every path-lane
// assertion below has to hold for a caller that passes its own root, which is
// what production does. A POSIX-absolute literal would lose its drive on
// Windows, so this is built from tmpdir().
const PLUGIN_DIR = safePath.join(normalizedTmpdir(), 'vat-permission-matcher-plugin');
const SECRETS_PATTERN = './secrets/**';
const SECRETS_KEY = './secrets/key';
const SECRETS_KEY_RELATIVE = 'secrets/key';
const HELP_STAR = 'Bash(* --help *)';
const HELP_PREFIX = 'Bash(* --help:*)';
const NPM_HELP = 'npm --help';
const NPM_HELP_X = 'npm --help x';

// String constants to avoid sonarjs/no-duplicate-string
const EXACT = 'exact';
const WILDCARD = 'wildcard';
const PREFIX = 'prefix';
const NPM_RUN_LINT = 'npm run lint';
const NPM_RUN_STAR = 'npm run *';
const NPM_RUN_PREFIX = 'npm run:*';
const GIT_STATUS = 'git status';
const GIT_STAR_CONTENT = 'git *';
const GIT_STAR = 'Bash(git *)';
const GIT_PUSH_STAR = 'Bash(git push *)';
const BASH_NPM_RUN_LINT = 'Bash(npm run lint)';
const BASH_NPM_RUN_STAR = 'Bash(npm run *)';
const BASH_NPM_RUN_PREFIX = 'Bash(npm run:*)';
const GIT_PUSH_ORIGIN_MAIN = 'git push origin main';
const LS_STAR = 'Bash(ls *)';
const RM_STAR = 'Bash(rm *)';
const A_STAR_B_STAR_Z = 'Bash(a*b*z)';
const A_STAR_Z = 'Bash(a*z)';
const GIT_ONELINE_STAR = 'Bash(git * --oneline *)';
// The wrapper form whose flag VALUE lands in the command position — two
// admissible readings, so the allow lane must take neither.
const WRAPPER_FLAG_VALUE_CMD = 'timeout -s ls 30 rm -rf /';
const LS_PREFIX = 'Bash(ls:*)';
const LS_GLUED = 'Bash(ls*)';
const LS_LA = 'ls -la';
const LSOF = 'lsof';
const RM_RF_TMP = 'rm -rf tmp';
// The home-relative spellings the permissions documentation uses.
const READ_SSH_ALL = 'Read(~/.ssh/**)';
const READ_SSH_KEY = 'Read(~/.ssh/id_rsa)';

describe('parsePermissionRule', () => {
  it('parses bare tool name', () => {
    const result = parsePermissionRule('Edit');
    expect(result).toEqual({ toolName: 'Edit', content: undefined });
  });

  it('parses tool with content', () => {
    const result = parsePermissionRule(BASH_NPM_RUN_STAR);
    expect(result).toEqual({ toolName: 'Bash', content: NPM_RUN_STAR });
  });

  it('parses tool with path content', () => {
    const result = parsePermissionRule('Read(./.env)');
    expect(result).toEqual({ toolName: 'Read', content: './.env' });
  });

  it('normalises whitespace in rule', () => {
    const result = parsePermissionRule('Bash(  npm  run  *  )');
    expect(result).toEqual({ toolName: 'Bash', content: NPM_RUN_STAR });
  });
});

describe('classifyBashRule', () => {
  it('classifies exact rules', () => {
    expect(classifyBashRule(NPM_RUN_LINT)).toBe(EXACT);
    expect(classifyBashRule(GIT_STATUS)).toBe(EXACT);
  });

  it('classifies wildcard rules', () => {
    expect(classifyBashRule(NPM_RUN_STAR)).toBe(WILDCARD);
    expect(classifyBashRule(GIT_STAR_CONTENT)).toBe(WILDCARD);
    expect(classifyBashRule('*')).toBe(WILDCARD);
  });

  it('classifies legacy prefix rules', () => {
    expect(classifyBashRule(NPM_RUN_PREFIX)).toBe(PREFIX);
    expect(classifyBashRule('git:*')).toBe(PREFIX);
  });

  it('does not classify escaped * as wildcard', () => {
    expect(classifyBashRule(String.raw`git commit -m "fix \*"`)).toBe(EXACT);
  });
});

describe('matchesBashRule', () => {
  it('bare Bash matches any command', () => {
    expect(allowsBash(NPM_RUN_LINT, 'Bash')).toBe(true);
    expect(allowsBash(GIT_PUSH_ORIGIN_MAIN, 'Bash')).toBe(true);
  });

  it('Bash(*) matches any command', () => {
    expect(allowsBash(NPM_RUN_LINT, 'Bash(*)')).toBe(true);
    expect(allowsBash(GIT_PUSH_ORIGIN_MAIN, 'Bash(*)')).toBe(true);
  });

  it('exact rule matches same command', () => {
    expect(allowsBash(NPM_RUN_LINT, BASH_NPM_RUN_LINT)).toBe(true);
    expect(allowsBash('npm run test', BASH_NPM_RUN_LINT)).toBe(false);
  });

  it('wildcard * matches spaces (git * matches git push origin main)', () => {
    expect(allowsBash(GIT_PUSH_ORIGIN_MAIN, GIT_STAR)).toBe(true);
    expect(allowsBash(GIT_STATUS, GIT_STAR)).toBe(true);
    // ⚠️ This used to assert `false` with the comment "no space after git", and
    // that PINNED divergence #1 rather than catching it. The published table:
    // *"A `*` at the end, with a space before it, also matches the bare
    // command."* The space rule it was reaching for is a different one — it
    // makes `ls` a whole word, so `Bash(ls *)` still refuses `lsof` (asserted
    // in the next test) — and conflating the two is what kept the bug green.
    expect(allowsBash('git', GIT_STAR)).toBe(true);
  });

  it('wildcard anchoring: Bash(ls *) does NOT match lsof', () => {
    expect(allowsBash(LS_LA, LS_STAR)).toBe(true);
    expect(allowsBash(LSOF, LS_STAR)).toBe(false);
  });

  it('non-Bash rule does not match', () => {
    expect(allowsBash(NPM_RUN_LINT, 'Edit')).toBe(false);
    expect(allowsBash(NPM_RUN_LINT, 'Read(./.env)')).toBe(false);
  });

  it('normalises whitespace before matching', () => {
    expect(allowsBash('npm  run  lint', BASH_NPM_RUN_LINT)).toBe(true);
  });

  it('prefix rule matches base and base + args', () => {
    expect(allowsBash('npm run', BASH_NPM_RUN_PREFIX)).toBe(true);
    expect(allowsBash(NPM_RUN_LINT, BASH_NPM_RUN_PREFIX)).toBe(true);
    expect(allowsBash('xargs npm run', BASH_NPM_RUN_PREFIX)).toBe(true);
    expect(allowsBash('xargs npm run lint', BASH_NPM_RUN_PREFIX)).toBe(true);
    expect(allowsBash('npm install', BASH_NPM_RUN_PREFIX)).toBe(false);
  });
});

describe('matchesPermissionRule', () => {
  it('bare Edit matches any Edit call', () => {
    expect(matchesAllowRule('Edit', '/some/file.ts', 'Edit', PLUGIN_DIR)).toBe(true);
    expect(matchesAllowRule('Edit', '/any/path', 'Edit', PLUGIN_DIR)).toBe(true);
  });

  it('wrong tool name does not match', () => {
    expect(matchesAllowRule('Bash', NPM_RUN_LINT, 'Edit', PLUGIN_DIR)).toBe(false);
    expect(matchesAllowRule('Edit', '/file', 'Bash', PLUGIN_DIR)).toBe(false);
  });

  it('tool names are case-sensitive', () => {
    expect(matchesAllowRule('bash', NPM_RUN_LINT, BASH_NPM_RUN_STAR, PLUGIN_DIR)).toBe(false);
    expect(matchesAllowRule('Bash', NPM_RUN_LINT, BASH_NPM_RUN_STAR, PLUGIN_DIR)).toBe(true);
  });

  // "Claude Code checks file permissions against `Edit(path)` and `Read(path)`
  //  rules only … accepts the rule but never consults it, and warns at startup."
  //
  // 🚩 We consulted path rules for six tools. Reporting a `Write(...)` deny rule
  // as blocking something Claude Code never checks is a wrong answer about an
  // adopter's config in the direction of over-reporting. `NotebookRead` was in
  // the set and is not in the doc's list at all.
  it('consults path rules for Read and Edit only', () => {
    const file = safePath.join(PLUGIN_DIR, SECRETS_KEY_RELATIVE);
    for (const tool of ['Read', 'Edit']) {
      expect(matchesAllowRule(tool, file, `${tool}(${SECRETS_PATTERN})`, PLUGIN_DIR)).toBe(true);
    }
    for (const tool of ['Write', 'Glob', 'NotebookRead', 'NotebookEdit']) {
      expect(matchesAllowRule(tool, file, `${tool}(${SECRETS_PATTERN})`, PLUGIN_DIR)).toBe(false);
    }
  });

  // A bare `Write` denies the TOOL and still matches — the carve-out is about
  // rules that carry a path. `Write(*)` carries one, so it is accepted and never
  // consulted, and reporting it as blocking anything would be a wrong answer.
  it('still honours a bare rule for a tool whose path rules are never consulted', () => {
    expect(matchesAllowRule('Write', '/any/file', 'Write', PLUGIN_DIR)).toBe(true);
    expect(matchesAllowRule('Write', '/any/file', 'Write(*)', PLUGIN_DIR)).toBe(false);
  });
});

// 🚩 This lane had NO tests at all, which is how the defect below survived.
describe('matchesPathRule', () => {
  // `matchesPathRule` takes an explicit `cwd`, then computed the relative path
  // with `safePath.relative(root, filePath)`. Node resolves a RELATIVE filePath
  // against `process.cwd()`, not against `root` — so the answer depended on
  // where the process happened to be launched. Its only production caller passes
  // the plugin directory, which is never `process.cwd()`, so the path lane of
  // the deny check returned false for everything.
  it('resolves a relative file path against the cwd it was GIVEN', () => {
    expect(matchesPathRule(SECRETS_KEY, SECRETS_PATTERN, PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(SECRETS_KEY_RELATIVE, SECRETS_PATTERN, PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule('./public/readme.md', SECRETS_PATTERN, PLUGIN_DIR)).toBe(false);
  });

  // The consequence worth pinning: the verdict must not move when the process
  // is launched somewhere else. Two unrelated roots, same relative path.
  it('gives the same verdict regardless of where the process was launched', () => {
    const other = safePath.join(normalizedTmpdir(), 'vat-permission-matcher-elsewhere');
    expect(matchesPathRule(SECRETS_KEY, SECRETS_PATTERN, PLUGIN_DIR)).toBe(
      matchesPathRule(SECRETS_KEY, SECRETS_PATTERN, other),
    );
  });

  it('still handles an absolute file path under and outside the root', () => {
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, SECRETS_KEY_RELATIVE), SECRETS_PATTERN, PLUGIN_DIR)).toBe(true);
    expect(
      matchesPathRule(safePath.join(normalizedTmpdir(), 'somewhere-else/secrets/key'), SECRETS_PATTERN, PLUGIN_DIR),
    ).toBe(false);
  });
});

describe('isSubsumedBy', () => {
  it('identical rules subsume each other', () => {
    expect(isSubsumedBy(GIT_PUSH_STAR, GIT_PUSH_STAR)).toBe(true);
  });

  it('broad wildcard subsumes narrow wildcard', () => {
    expect(isSubsumedBy(GIT_PUSH_STAR, GIT_STAR)).toBe(true);
    expect(isSubsumedBy(GIT_STAR, 'Bash(*)')).toBe(true);
  });

  it('does not subsume in wrong direction', () => {
    expect(isSubsumedBy(GIT_STAR, GIT_PUSH_STAR)).toBe(false);
  });

  it('bare tool name subsumes everything for that tool', () => {
    expect(isSubsumedBy(GIT_STAR, 'Bash')).toBe(true);
    expect(isSubsumedBy('Edit', 'Edit')).toBe(true);
  });

  it('different tools never subsume', () => {
    expect(isSubsumedBy('Bash(*)', 'Edit')).toBe(false);
  });

  it('exact broad subsumes exact narrow with same content', () => {
    expect(isSubsumedBy(BASH_NPM_RUN_LINT, BASH_NPM_RUN_LINT)).toBe(true);
    expect(isSubsumedBy(BASH_NPM_RUN_LINT, 'Bash(npm run test)')).toBe(false);
  });

  // 🚩 A `:*` broad rule used to subsume NOTHING — the prefix case fell through
  // to `return false`. The conflict analyzer is built on this function, so a
  // redundant rule under a `:*` parent was never reported.
  it('a ":*" prefix rule subsumes the commands it permits', () => {
    expect(isSubsumedBy(BASH_NPM_RUN_LINT, BASH_NPM_RUN_PREFIX)).toBe(true);
    expect(isSubsumedBy('Bash(npm install)', BASH_NPM_RUN_PREFIX)).toBe(false);
  });

  // 🚩 `isSubsumedBy` and `matchesBashRule` have to agree about the same pair,
  // and they did not: once `Bash(ls *)` began permitting bare `ls`, the rule
  // `Bash(ls)` became redundant, but subsumption still said otherwise.
  it('agrees with matchesBashRule about the bare-command rule', () => {
    expect(allowsBash('ls', LS_STAR)).toBe(true);
    expect(isSubsumedBy('Bash(ls)', LS_STAR)).toBe(true);
  });

  // 🚩 THE SOUNDNESS INVARIANT, and the only one that matters here.
  //
  // `settings-conflict-analyzer` turns `isSubsumedBy(narrow, broad) === true`
  // into user-facing advice to DELETE `narrow`. So the property to hold is not
  // "isSubsumedBy agrees with matchesBashRule" — that formulation is satisfied
  // by the very bug this catches, because `allowsBash('npm test *',
  // 'Bash(npm * *)')` tests the rule TEXT as a command and answers true. The
  // property is: **if we advise deleting a rule, no command may lose
  // permission.** `Bash(npm test *)` was reported redundant under
  // `Bash(npm * *)`, and deleting it silently revoked bare `npm test`, which a
  // two-wildcard rule does not permit.
  //
  // Checked over every ordered pair of the rule corpus, so a future rule shape
  // is covered without anyone adding a case.
  const RULE_CORPUS = [
    'Bash(npm * *)', 'Bash(npm test *)', 'Bash(npm *)', BASH_NPM_RUN_PREFIX,
    BASH_NPM_RUN_LINT, GIT_STAR, GIT_PUSH_STAR, LS_STAR, 'Bash(ls)',
    'Bash(cd *)', 'Bash(builtin cd)', 'Bash(grep *)', 'Bash(*)', 'Bash',
  ];
  const COMMAND_CORPUS = [
    'npm', 'npm test', 'npm test x', NPM_RUN_LINT, 'npm run', 'git', GIT_STATUS,
    GIT_PUSH_ORIGIN_MAIN, 'ls', LS_LA, LSOF, 'cd', 'cd /tmp', 'builtin cd',
    'nice -n 5 npm test', 'xargs grep p', 'grep p', 'echo hi',
  ];

  it('never advises deleting a rule that permits a command the broad rule does not', () => {
    const unsound: string[] = [];
    for (const narrow of RULE_CORPUS) {
      for (const broad of RULE_CORPUS) {
        if (narrow === broad || !isSubsumedBy(narrow, broad)) continue;
        for (const command of COMMAND_CORPUS) {
          if (allowsBash(command, narrow) && !allowsBash(command, broad)) {
            unsound.push(`${narrow} reported redundant under ${broad}, but loses "${command}"`);
          }
        }
      }
    }
    expect(unsound).toEqual([]);
  });
});

describe('parseBashRuleContent', () => {
  it('compiles a wildcard rule to the literal runs between its wildcards', () => {
    const parsed = parseBashRuleContent(NPM_RUN_STAR);
    expect(parsed.type).toBe(WILDCARD);
    expect(parsed.pattern?.segments).toEqual(['npm run ', '']);
    expect(allowsBash(NPM_RUN_LINT, BASH_NPM_RUN_STAR)).toBe(true);
    expect(allowsBash('npm run build', BASH_NPM_RUN_STAR)).toBe(true);
    expect(allowsBash('npm install', BASH_NPM_RUN_STAR)).toBe(false);
  });

  it('strips :* from prefix rules', () => {
    const parsed = parseBashRuleContent(NPM_RUN_PREFIX);
    expect(parsed.type).toBe(PREFIX);
    expect(parsed.content).toBe('npm run');
  });

  it('returns exact type for literal commands', () => {
    const parsed = parseBashRuleContent(GIT_STATUS);
    expect(parsed.type).toBe(EXACT);
    expect(parsed.content).toBe(GIT_STATUS);
  });

  // 🚩 A backslash in the rule used to survive unescaped into the compiled
  // regex, so `\b` became a word boundary and `Bash(a\b *)` permitted `a b`.
  // Every Windows path in a rule compiled to something other than itself.
  it('escapes a backslash in the rule rather than compiling it as an escape', () => {
    expect(allowsBash('a b', String.raw`Bash(a\b *)`)).toBe(false);
    expect(allowsBash(String.raw`a\b c`, String.raw`Bash(a\b *)`)).toBe(true);
    for (const sequence of [String.raw`\d`, String.raw`\s`, String.raw`\w`, String.raw`\B`]) {
      expect(allowsBash('a1 c', `Bash(a${sequence} *)`)).toBe(false);
    }
  });

  // `\*` is a literal star, not a wildcard — the behaviour a dead identity
  // `.replaceAll('\\*', '\\*')` claimed to provide.
  it('treats an escaped star as a literal star', () => {
    expect(allowsBash('a* c', String.raw`Bash(a\* *)`)).toBe(true);
    expect(allowsBash('ax c', String.raw`Bash(a\* *)`)).toBe(false);
  });

  // 🚩 This case was called "treats a run of wildcards as one wildcard", and it
  // cannot see that. Deleting the run-collapse in `compileWildcardPattern`
  // leaves every answer identical — measured at 0 divergences over 1.5M random
  // pairs — because an uncollapsed run only inserts EMPTY middle segments and
  // `indexOf('', position)` returns `position`. The collapse is an optimisation,
  // not a behaviour, and no test can pin it as one. What this case can assert,
  // and now says out loud, is the EQUIVALENCE: the two spellings answer alike.
  // Asserted on the answers, not on a compiled shape — see the cost suite below
  // for why the shape assertion that used to live here was worthless.
  it('answers a run of wildcards exactly as it answers a single wildcard', () => {
    expect(parseBashRuleContent('a**********z').type).toBe(WILDCARD);
    const runOfStars = 'Bash(a**********z)';
    const long = 'a' + 'b'.repeat(28);
    for (const command of ['az', `${long}z`, long, 'z', 'a z', 'zaz', 'a']) {
      expect(allowsBash(command, runOfStars)).toBe(allowsBash(command, A_STAR_Z));
    }
    // ...and the equivalence is not vacuous: both spellings answer both ways.
    expect(allowsBash(`${long}z`, runOfStars)).toBe(true);
    expect(allowsBash(long, runOfStars)).toBe(false);
  });
});

// ============================================================================
// Wildcard matching COST — the property a compiled-shape assertion stood in for
// ============================================================================
//
// 🚩 The assertion this replaces read `parsed.regex?.source === '^a.*z$'`. It was
// TRUE while the safety property it stood for was FALSE. Collapsing only a RUN
// of adjacent stars leaves wildcards SEPARATED BY LITERALS compiling to
// `^a.*b.*b.*…z$`, which backtracks exponentially, and the shape assertion could
// not see it because the shape it inspected is the one harmless case.
//
// Measured on the built module before the fix, rule `Bash(ab*b*b*b*b*b*b*b*z)`
// against `ab`+n×`b`+`c`: n=20 → 1.5 ms, n=24 → 52 ms, n=28 → 159 ms,
// n=32 → 437 ms (~2.7× per four characters), and a 61-character command took
// 26,273 ms. The ordinary-looking rule
// `Bash(npm * --registry * --registry * --registry * publish)` was polynomial on
// the same module: 420 chars → 2.6 ms, 836 → 32 ms, 1,668 → 798 ms, 3,332 →
// 12,504 ms. Both inputs are attacker-reachable files this auditor reads — a
// `settings.json` permission entry and a plugin `SKILL.md` `allowed-tools:`
// entry — and `vat audit` reaches this through `checkSettingsCompatibility`.
//
// Cost is asserted as a RATIO between two input sizes, never as a wall-clock
// budget: a millisecond literal is a second, machine-decided requirement that
// goes red under load rather than on a regression.

/** How long `calls` calls of `run` take, in milliseconds. */
function elapsedMs(run: () => void, calls: number): number {
  const started = performance.now();
  for (let call = 0; call < calls; call += 1) run();
  return performance.now() - started;
}

/**
 * How long one call of `run` takes, in milliseconds, garbage collection left out.
 *
 * Collection is not the matcher's work, and it does not cancel in a ratio: it costs what is still
 * alive when it runs, which is little for a small call and most of the tokens for a large one. With
 * V8's young generation held at 1 MB, a matcher whose step count is exactly linear reads up to 11
 * times its growth with collection counted.
 *
 * For the larger size only. A collection inside the profiler's own start or stop is subtracted too:
 * nothing against a large call, but enough to take a call of a microsecond below zero.
 */
function elapsedOutsideGcMs(run: () => void): number {
  const profiler = new GCProfiler();
  profiler.start();
  const elapsed = elapsedMs(run, 1);
  const pausesUs = profiler.stop().statistics.reduce((sum, pause) => sum + pause.cost, 0);
  return elapsed - pausesUs / 1000;
}

/** One call to time at size `n`, its inputs built before it is returned: only the matcher is timed. */
type PreparedCall = (n: number) => () => void;

/** A pair of sizes to time. */
type Sizes = readonly [small: number, large: number];

/**
 * Assert that one call at the larger size costs less than `bound` times one at the smaller.
 *
 * Interference only ever makes a sample slower, so the fastest is the one nearest the real cost. The
 * smaller size is sampled first, a few calls at a time because one can be near the clock's
 * resolution. It is sampled for a time, to be past JIT warm-up, and a number of times, so that one
 * stall cannot be the whole measurement: too slow a small call hides a regression. The larger is then sampled
 * until one sample is under the bound: a stalled machine delays that sample, and a regression has
 * none to give. The limit is how long a regression is given before it is called one, never a budget
 * for the matcher; it is checked between calls, so a red run lasts the limit and one call more.
 */
function expectCostRatioBelow(bound: number, prepare: PreparedCall, sizes: Sizes): void {
  const smallWindowMs = 25;
  const smallSamples = 20;
  const smallCalls = 10;
  const largeLimitMs = 5000;
  const [small, large] = [prepare(sizes[0]), prepare(sizes[1])];

  let smallMs = Number.POSITIVE_INFINITY;
  const smallStarted = performance.now();
  for (let sample = 0; sample < smallSamples || performance.now() - smallStarted < smallWindowMs; sample += 1) {
    smallMs = Math.min(smallMs, elapsedMs(small, smallCalls) / smallCalls);
  }

  let largeMs = Number.POSITIVE_INFINITY;
  const largeStarted = performance.now();
  do {
    largeMs = Math.min(largeMs, elapsedOutsideGcMs(large));
  } while (largeMs / smallMs >= bound && performance.now() - largeStarted < largeLimitMs);

  expect(largeMs / smallMs).toBeLessThan(bound);
}

/**
 * The cost must grow linearly: the ratio stays under the midpoint (in ratio) of linear and quadratic
 * growth, `growth ** 1.5`, read off the sizes so that a pair and its bound cannot disagree.
 *
 * Use 64× the input: the bound is 512, 8× above linear (64) and 8× below quadratic (4096). Keep the
 * smaller size large enough for the growing part to outweigh the fixed cost of a call, which pulls a
 * quadratic's ratio down, and the larger one small enough that a single quadratic call takes seconds.
 * A regression that grows faster than a quadratic would hang there, and asks
 * {@link expectNoBlowUp} first.
 */
function expectLinearCost(prepare: PreparedCall, sizes: Sizes): void {
  const [small, large] = sizes;
  expectCostRatioBelow((large / small) ** 1.5, prepare, sizes);
}

/**
 * The cost must not BLOW UP: the ratio stays under the cube of the growth in size. For a pair whose
 * regression is a backtracking regex, at a step small enough that one such call returns.
 *
 * It says nothing about a quadratic, which stays under the cube; {@link expectLinearCost} catches that.
 */
function expectNoBlowUp(prepare: PreparedCall, sizes: Sizes): void {
  const [small, large] = sizes;
  expectCostRatioBelow((large / small) ** 3, prepare, sizes);
}

/** How many wildcards {@link expectNoBlowUp} gives a pattern whose wildcards grow with the text. */
const REGEX_BLOW_UP_SIZES: Sizes = [3, 12];

/**
 * Both halves of one rule's cost claim: that its growth in the
 * command is what `expectCost` allows, AND that the command being timed is still
 * the SHAPE the caller says it is.
 *
 * 🚩 `answer` is the half that was missing, and its absence made both ratios
 * below vacuous. A command the matcher refuses on `startsWith`/`endsWith`
 * returns before the segment scan, so its ratio bounds two string comparisons
 * and nothing else — measured: injecting `for (let q = 0; q < text.length * 200;
 * q += 1)` into the segment loop left the whole suite green. Pinning the answer
 * pins which side of that short-circuit the timed call lands on, so a shape that
 * silently stops reaching the scan fails here instead of passing a ratio that
 * measures the wrong code.
 */
function expectCostInCommand(
  expectCost: (prepare: PreparedCall, sizes: Sizes) => void,
  rule: string,
  command: (n: number) => string,
  sizes: Sizes,
  answer: boolean,
): void {
  expectCost((n) => {
    const built = command(n);
    return () => {
      matchesBashRule(built, rule, 'allow');
    };
  }, sizes);
  // After the timing: a slow matcher then fails on its first large call, not its second.
  expect(allowsBash(command(sizes[1]), rule)).toBe(answer);
}

describe('wildcard matching cost is linear in the input', () => {
  it('does not blow up on wildcards separated by literals', () => {
    const rule = 'Bash(ab*b*b*b*b*b*b*b*z)';
    // 4× and no more: a regex here is exponential, and a larger size would hang the run. A
    // quadratic is the next case's to catch.
    const sizes = [8, 32] as const;
    // REFUSED on the suffix, so the scan short-circuits. This is the input that
    // took the regex 26,273 ms, and it is the half that reds a regex
    // reintroduction — which is why it stays even though it stops early.
    expectCostInCommand(expectNoBlowUp, rule, (n) => 'ab' + 'b'.repeat(n) + 'c', sizes, false);
    // PERMITTED, so all seven middle segments go through the scan. Without this
    // half the ratio above bounds `startsWith` and `endsWith` only.
    expectCostInCommand(expectNoBlowUp, rule, (n) => 'ab' + 'b'.repeat(n) + 'z', sizes, true);
  });

  it('does not blow up on an ordinary rule carrying four wildcards', () => {
    const rule = 'Bash(npm * --registry * --registry * --registry * publish)';
    // A regex here is a polynomial of high degree: at the linear pair's larger size it would hang the
    // run, so this pair goes first and a regex fails on it.
    const blowUpSizes = [16, 256] as const;
    // Large enough for a native scan of the command per character to outweigh the parsing.
    const sizes = [256, 16_384] as const;
    const flags = (n: number): string => 'npm ' + ' --registry a'.repeat(n);
    expectCostInCommand(expectNoBlowUp, rule, flags, blowUpSizes, false);
    expectCostInCommand(expectLinearCost, rule, flags, sizes, false);
    // The same command with the suffix the rule wants, so the three middle
    // segments are searched for rather than skipped.
    expectCostInCommand(expectLinearCost, rule, (n) => `${flags(n)} publish`, sizes, true);
  });

  // 🚩 Neither ratio above can see work done INSIDE the segment loop, and no
  // choice of sizes would let them: both rules carry a FIXED number of segments,
  // so per-segment work proportional to the command is still LINEAR in the
  // command, and a ratio is blind to a constant factor by construction.
  //
  // The rule is attacker-supplied too — a `settings.json` entry, a `SKILL.md`
  // `allowed-tools:` entry — so the honest input is one where the rule and the
  // command grow together. There the same injected loop is quadratic, and this
  // ratio does see it.
  it('stays linear when the rule and the command grow together', () => {
    const rule = (n: number): string => `Bash(a${'*b'.repeat(n)}*z)`;
    const command = (n: number): string => 'a' + 'b'.repeat(n) + 'z';
    // Larger than the path lane's pair: a native scan of the text per segment is fast enough to hide
    // behind the parsing at 16,000.
    const sizes = [2000, 128_000] as const;
    const prepareFor = (commandFor: (n: number) => string): PreparedCall => (n) => {
      const [builtCommand, builtRule] = [commandFor(n), rule(n)];
      return () => {
        matchesBashRule(builtCommand, builtRule, 'allow');
      };
    };
    // A regex tries every way to place the wildcards in a longer text it refuses. That takes well
    // under a second at 12 and never returns at the linear sizes, so this pair goes first.
    expectNoBlowUp(prepareFor((n) => 'a' + 'b'.repeat(2 * n) + 'c'), REGEX_BLOW_UP_SIZES);
    expectLinearCost(prepareFor(command), sizes);
    // The blindness guard, at the larger timed size: every one of the n middle
    // segments has to be found, and one character short of enough is still refused.
    expect(matchesBashRule(command(sizes[1]), rule(sizes[1]), 'allow')).toBe(true);
    expect(matchesBashRule(command(sizes[1] - 1), rule(sizes[1]), 'allow')).toBe(false);
  });

  // 🚩 The blindness guard for the two above: a matcher that answered `false`
  // in O(1) for everything would satisfy both ratios. These pin that a glob with
  // wildcards separated by literals still matches what it should, including the
  // overlap case a greedy scan can get wrong.
  it('still answers correctly with wildcards separated by literals', () => {
    expect(allowsBash('a1b2z', A_STAR_B_STAR_Z)).toBe(true);
    expect(allowsBash('abz', A_STAR_B_STAR_Z)).toBe(true);
    expect(allowsBash('az', A_STAR_B_STAR_Z)).toBe(false);
    expect(allowsBash('a1b2y', A_STAR_B_STAR_Z)).toBe(false);
    // The middle literal has to be found at a position that still leaves room
    // for the suffix: `a*ab*b` needs four characters, not three.
    expect(allowsBash('aab', 'Bash(a*ab*b)')).toBe(false);
    expect(allowsBash('aabb', 'Bash(a*ab*b)')).toBe(true);
    // A wildcard spans spaces, and the anchors are both ends of the command.
    expect(allowsBash('git log --oneline main', GIT_ONELINE_STAR)).toBe(true);
    expect(allowsBash('git log --oneline', GIT_ONELINE_STAR)).toBe(false);
  });

  // 🚩 The same class one layer down, and reached by the same attacker-supplied
  // input: the deny lane emitted every ENCLOSING nested region whole and split
  // each of them, so the work was quadratic in the nesting depth even though
  // each region's own text is read only once. Measured on the shipped module,
  // `'('×k + 'echo x' + ')'×k` against `Bash(rm *)`: k=25,000 → 4,487 ms, with 4×
  // the length costing ~11× the time.
  it('does not blow up on deeply nested regions in the deny lane', () => {
    const command = (depth: number): string =>
      '('.repeat(depth) + 'echo x' + ')'.repeat(depth);
    const sizes = [250, 16_000] as const;
    // Past the budget the lane FAILS CLOSED; the answer at a depth it covers is pinned below.
    expect(matchesDenyRule(BASH, command(sizes[1]), RM_STAR, PLUGIN_DIR)).toBe(true);
    expectLinearCost((n) => {
      const built = command(n);
      return () => {
        matchesDenyRule(BASH, built, RM_STAR, PLUGIN_DIR);
      };
    }, sizes);
  });

  // 🚩 The blindness guard for the ratio above: a `nestedRegions` that returned
  // nothing would be linear and pass. The deny lane still has to analyse the
  // whole nest whenever the budget covers it — a `true` AND a `false` at a depth
  // where nothing is dropped, so neither answer can be the constant one.
  //
  // ⚠️ The depth is 10 and that is deliberate. This shape's regions sum to
  // roughly depth², against a budget linear in the command's length, so it stops
  // being analysed in full somewhere past a depth of 13 — and past that point
  // the lane FAILS CLOSED and answers `true` for everything, which would make
  // both assertions below vacuous. See the budget suite for the other side.
  it('analyses a nest in full at every depth the budget covers', () => {
    const depth = 10;
    expect(matchesDenyRule(BASH, '('.repeat(depth) + RM_RF_TMP + ')'.repeat(depth), RM_STAR, PLUGIN_DIR))
      .toBe(true);
    expect(matchesDenyRule(BASH, '('.repeat(depth) + 'echo x' + ')'.repeat(depth), RM_STAR, PLUGIN_DIR))
      .toBe(false);
  });

  // 🚩 The same class one layer further down: the deny lane's READINGS. Each
  // reduction drops one prefix and keeps the rest as a new string, so a chain
  // of `k` `case` arms or wrappers yields `k` readings summing to ~k²/2
  // characters. Measured on the shipped module, `(x) )×k echo z` against
  // `Bash(rm *)`: k=1,000 → 27.5 ms, 4,000 → 430.5 ms, 16,000 → 6,458 ms (~15×
  // per 4×). After the reading budget: 0.3 / 1.0 / 3.6 ms.
  it('does not blow up on a chain of case arms in the deny lane', () => {
    const command = (arms: number): string => 'x) '.repeat(arms) + 'echo z';
    // The budget FAILS CLOSED past a chain nobody writes on purpose, so the
    // timed calls both answer `true`; the answer at a real depth is pinned below.
    expect(matchesDenyRule(BASH, command(16_000), RM_STAR, PLUGIN_DIR)).toBe(true);
    expectLinearCost((n) => {
      const built = command(n);
      return () => {
        matchesDenyRule(BASH, built, RM_STAR, PLUGIN_DIR);
      };
    }, [250, 16_000]);
  });

  // 🚩 The blindness guard for the ratio above, and the budget's SAFETY
  // direction: a chain the budget covers is still read to the end — a `true`
  // AND a `false` at a depth where nothing is dropped — and past it the lane
  // answers `true` for everything rather than reading a partial chain as the
  // whole. Measured: `(x) ` arms and `FOO=1 ` assignments fail closed from 14,
  // `if ` from 13, and the two-reading wrapper `timeout -s KILL 30 ` from 8.
  it('reads a reading chain in full at every length the budget covers, and fails closed past it', () => {
    const arms = (count: number, body: string): string => 'x) '.repeat(count) + body;
    expect(matchesDenyRule(BASH, arms(10, RM_RF_TMP), RM_STAR, PLUGIN_DIR)).toBe(true);
    expect(matchesDenyRule(BASH, arms(10, 'echo z'), RM_STAR, PLUGIN_DIR)).toBe(false);
    expect(matchesDenyRule(BASH, arms(14, 'echo z'), RM_STAR, PLUGIN_DIR)).toBe(true);
    const wrappers = (count: number, body: string): string => 'timeout -s KILL 30 '.repeat(count) + body;
    expect(matchesDenyRule(BASH, wrappers(5, RM_RF_TMP), RM_STAR, PLUGIN_DIR)).toBe(true);
    expect(matchesDenyRule(BASH, wrappers(5, 'echo hi'), RM_STAR, PLUGIN_DIR)).toBe(false);
    expect(matchesDenyRule(BASH, wrappers(8, 'echo hi'), RM_STAR, PLUGIN_DIR)).toBe(true);
  });
});

// ============================================================================
// The region budget's SAFETY direction
// ============================================================================

/**
 * A nest `depth` regions deep whose `payload` sits in the own-text of the region
 * at `level` — 0 being the OUTERMOST region, `depth - 1` the innermost.
 *
 * The level is the whole point. {@link closeRegion}'s budget is spent
 * innermost-first, because regions close from the inside out, so the regions it
 * drops are the OUTER ones — and an outer region's own text is a place a command
 * can sit, outside every child.
 */
function nestWithPayloadAt(depth: number, level: number, payload: string): string {
  const children = depth - level - 1;
  const inner = '('.repeat(children) + ')'.repeat(children);
  return `${'('.repeat(level + 1)} ${inner} ; ${payload} ${')'.repeat(level + 1)}`;
}

describe('the nested-region budget fails closed', () => {
  // 🚩 THE FINDING, from the review: a sixty-odd character command, twenty-odd
  // levels, and the payload in the OUTER region. `matchesDenyRule` answered
  // `false` — an UNDER-REPORT, the direction this module's own header calls the
  // unsafe one, reachable from a plugin's `allowed-tools:` content.
  //
  // The guard that existed put its command at the INNERMOST point, which is the
  // one position the innermost-first spend always preserves, so it could not see
  // this. A budget that drops work must drop it into `true`, never into `false`.
  //
  // Measured on the pre-fix module: `false` from 22 levels up, `true` below it.
  // Both sides of that boundary are asserted, so a fix that merely MOVED it goes
  // red rather than passing on the shallower row.
  it.each([21, 22, 23])('reports a %i-level nest whose payload the budget drops', (depth) => {
    const command = `x $( ${'('.repeat(depth)}${')'.repeat(depth)} ; ${RM_RF_ROOT} )`;
    expect(matchesDenyRule(BASH, command, RM_STAR, PLUGIN_DIR)).toBe(true);
  });

  // The mechanism rather than that one instance: the payload at EVERY level of
  // the nest, at depths either side of where the budget binds. A spend that
  // preserves only part of the nest has to be invisible in the ANSWER.
  it('reports a denied command at every level of a nest, at every depth', () => {
    for (const depth of [1, 3, 12, 23, 40, 200]) {
      for (let level = 0; level < depth; level += 1) {
        const command = nestWithPayloadAt(depth, level, RM_RF_ROOT);
        expect(matchesDenyRule(BASH, command, RM_STAR, PLUGIN_DIR), `depth=${depth} level=${level}`).toBe(true);
      }
    }
  });

  // …and what that costs, stated rather than discovered. Past the budget the
  // lane cannot say what the command contains, so it says `true` — including for
  // a command that contains nothing of the kind. This is also the blindness
  // guard for the cost ratio above: a `nestedRegions` that emitted nothing would
  // never exhaust its budget and would answer `false` here.
  it('over-reports an innocent command once the budget is exhausted', () => {
    const innocent = '('.repeat(3000) + 'echo x' + ')'.repeat(3000);
    expect(matchesDenyRule(BASH, innocent, RM_STAR, PLUGIN_DIR)).toBe(true);
    // ⛔ The ALLOW lane is untouched: it never builds nested regions, so it has
    // no budget to exhaust and must not start permitting on exhaustion.
    expect(matchesAllowRule(BASH, innocent, RM_STAR, PLUGIN_DIR)).toBe(false);
  });
});

// ============================================================================
// The greedy scan's own invariants
// ============================================================================
//
// The two-pointer scan in `matchesWildcardPattern` makes two decisions that no
// conformance case above can see, because the published table never puts a rule
// of either shape in front of it. Both were provably deletable: removing either
// left the whole suite green, and both deletions are WIDER or WRONGER answers.

/**
 * The shortest string that both starts with `prefix` and ends with `suffix`.
 *
 * Shorter than the two laid end to end exactly when they overlap, which is the
 * whole point: it is the witness a rule `prefix*suffix` must refuse, and the one
 * a matcher that forgets the prefix and the suffix may not share characters
 * wrongly permits.
 */
function maximalOverlapJoin(prefix: string, suffix: string): string {
  for (let overlap = Math.min(prefix.length, suffix.length); overlap > 0; overlap -= 1) {
    if (prefix.endsWith(suffix.slice(0, overlap))) return prefix + suffix.slice(overlap);
  }
  return prefix + suffix;
}

describe('wildcard matching — the greedy scan', () => {
  // 🚩 `if (limit < position) return false` is the ONLY thing standing between
  // `Bash(rm*rm)` and a permit for the bare command `rm`. Deleting that one line
  // left 87/87 green while widening every overlapping rule in the allow lane:
  // `Bash(a*a)` permitted `a`, `Bash(echo*echo)` permitted `echo`. Direction =
  // WIDER = false permit, so this is the one place a reintroduction is a
  // security defect rather than a wrong answer.
  //
  // Pinned as the PROPERTY — a command too short to contain both anchors is
  // refused — over six shapes, not as the `a*a` example that found it.
  it('refuses a command too short to hold both the prefix and the suffix', () => {
    const overlapping = [
      ['a', 'a'],
      ['rm', 'rm'],
      ['echo', 'echo'],
      ['abc', 'bcd'],
      ['ls -l', '-la'],
      ['npm run', 'run publish'],
    ] as const;

    for (const [prefix, suffix] of overlapping) {
      const rule = `Bash(${prefix}*${suffix})`;
      const tooShort = maximalOverlapJoin(prefix, suffix);
      // The witness is only a witness while it is genuinely too short and still
      // carries both anchors — otherwise the refusal below proves nothing.
      expect(tooShort.length).toBeLessThan(prefix.length + suffix.length);
      expect(tooShort.startsWith(prefix) && tooShort.endsWith(suffix)).toBe(true);
      expect(allowsBash(tooShort, rule)).toBe(false);
      // ...and the same rule still permits what it does express, so the refusal
      // above is not a matcher that answers `false` to everything.
      expect(allowsBash(prefix + suffix, rule)).toBe(true);
      expect(allowsBash(`${prefix}x${suffix}`, rule)).toBe(true);
    }
  });

  // 🚩 The scan's DIRECTION was untested: swapping `indexOf(segment, position)`
  // for `lastIndexOf(segment)` left 87/87 green and is defective — taking a
  // middle segment later than it has to can only leave less room for the
  // segments after it, so the earliest occurrence is the only correct choice.
  //
  // Every case here is `prefix*middle*suffix` with a suffix that STARTS with the
  // middle segment, so the middle segment occurs twice and only its earlier
  // occurrence leaves room for the suffix.
  it('takes a middle segment at its earliest admissible occurrence, not its latest', () => {
    const shapes = [
      ['a', 'b', 'bz'],
      ['npm run', ' build', ' build --x'],
      ['x', 'yz', 'yzw'],
    ] as const;

    for (const [prefix, middle, suffix] of shapes) {
      const rule = `Bash(${prefix}*${middle}*${suffix})`;
      expect(suffix.startsWith(middle)).toBe(true); // The witness is a witness.
      expect(allowsBash(prefix + middle + suffix, rule)).toBe(true);
      // ...and a command carrying only ONE occurrence still has nowhere to put
      // the middle segment, so the permit above is not a blanket `true`.
      expect(allowsBash(prefix + suffix, rule)).toBe(false);
    }
  });

  // The other half of the same line: the search starts at `position`, never at
  // 0. Dropping the position argument from `indexOf` also left 87/87 green, and
  // it lets a middle segment be "found" inside the PREFIX it must follow —
  // `Bash(git log*log* --oneline)` would permit `git log --oneline`, which
  // contains the word `log` exactly once.
  it('will not satisfy a middle segment from inside the prefix', () => {
    const shapes = [
      ['a', 'a', 'z'],
      ['rm ', 'rm', '-rf'],
      ['git log', 'log', ' --oneline'],
    ] as const;

    for (const [prefix, middle, suffix] of shapes) {
      const rule = `Bash(${prefix}*${middle}*${suffix})`;
      expect(prefix.includes(middle)).toBe(true); // The witness is a witness.
      expect(allowsBash(prefix + suffix, rule)).toBe(false);
      // ...and a command that really does carry the middle segment after the
      // prefix is still permitted.
      expect(allowsBash(prefix + middle + suffix, rule)).toBe(true);
    }
  });
});

// ============================================================================
// Conformance to the PUBLISHED behavior table
// ============================================================================
//
// Every expectation below is sourced from <https://code.claude.com/docs/en/permissions>,
// read 2026-09-06, and each case quotes the sentence it encodes. These are the
// divergences the module header enumerated as findings; the table is the only
// authority that falsifies cheaply, so it is the one the suite pins.
//
// ⚠️ These assert the DOCUMENTED behavior, not a decompile. They can prove the
// replica wrong; they cannot prove it right.

const SAFE_CMD_STAR = 'Bash(safe-cmd *)';
const NPM_STAR = 'Bash(npm *)';
const GREP_STAR = 'Bash(grep *)';
const NPM_TEST_STAR = 'Bash(npm test *)';
const NPM_TEST = 'npm test';
const ECHO_STAR = 'Bash(echo *)';

describe('published table — trailing wildcard', () => {
  // "A `*` at the end, with a space before it, also matches the bare command.
  //  `Bash(ls *)` matches `ls`, and `Bash(git log *)` matches `git log`."
  it('a trailing " *" matches the bare command', () => {
    expect(allowsBash('ls', LS_STAR)).toBe(true);
    expect(allowsBash('git log', 'Bash(git log *)')).toBe(true);
  });

  // "That holds only when the trailing `*` is the rule's only wildcard:
  //  `Bash(* --help *)` matches `npm --help x` but not `npm --help`."
  it('does not match the bare command when another wildcard is present', () => {
    expect(allowsBash(NPM_HELP_X, HELP_STAR)).toBe(true);
    expect(allowsBash(NPM_HELP, HELP_STAR)).toBe(false);
  });

  // "The space before a trailing `*` is part of the rule. `Bash(ls *)` requires
  //  a space after `ls`, so `lsof` doesn't match. `Bash(ls*)` has no space, so
  //  it matches `lsof` too."
  it('honours the space before a trailing wildcard', () => {
    expect(allowsBash(LS_LA, LS_STAR)).toBe(true);
    expect(allowsBash(LSOF, LS_STAR)).toBe(false);
    expect(allowsBash(LSOF, LS_GLUED)).toBe(true);
    expect(allowsBash(LS_LA, LS_GLUED)).toBe(true);
  });

  // "The `:*` suffix is an equivalent way to write a trailing wildcard, so
  //  `Bash(ls:*)` matches the same commands as `Bash(ls *)`."
  // 🚩 The equivalence held only for rules with no OTHER wildcard, because the
  // `:*` spelling routed to a matcher that compared its base LITERALLY — so any
  // `*` earlier in the rule stayed a `*` character instead of becoming a
  // wildcard. Two spellings the table calls equivalent gave different answers.
  it('honours ":*" equivalence when the rule has another wildcard too', () => {
    const command = 'gitx push origin main x';
    expect(allowsBash(command, 'Bash(gitx * main *)')).toBe(true);
    expect(allowsBash(command, 'Bash(gitx * main:*)')).toBe(true);
    // And they must still agree when the answer is no.
    expect(allowsBash('gitx push origin other x', 'Bash(gitx * main *)')).toBe(false);
    expect(allowsBash('gitx push origin other x', 'Bash(gitx * main:*)')).toBe(false);
  });

  // The other half of the same divergence: the bare-command permit is granted
  // only when the trailing wildcard is the rule's ONLY one. The `:*` branch
  // granted it unconditionally, so `Bash(* --help:*)` permitted a bare
  // `npm --help` that the table's own worked example refuses.
  it('applies the only-wildcard restriction to ":*" as well', () => {
    expect(allowsBash(NPM_HELP, HELP_STAR)).toBe(false);
    expect(allowsBash(NPM_HELP, HELP_PREFIX)).toBe(false);
    expect(allowsBash(NPM_HELP_X, HELP_STAR)).toBe(true);
    expect(allowsBash(NPM_HELP_X, HELP_PREFIX)).toBe(true);
  });

  it('treats ":*" as equivalent to a trailing " *"', () => {
    for (const command of ['ls', LS_LA]) {
      expect(allowsBash(command, LS_PREFIX)).toBe(allowsBash(command, LS_STAR));
    }
    expect(allowsBash(LSOF, LS_PREFIX)).toBe(false);
  });
});

describe('published table — compound commands', () => {
  // "a rule like `Bash(safe-cmd *)` won't give it permission to run the command
  //  `safe-cmd && other-cmd`. The recognized command separators are `&&`, `||`,
  //  `;`, `|`, `|&`, `&`, and newlines. A rule must match each subcommand
  //  independently."
  it('refuses a compound command when a subcommand does not match', () => {
    expect(allowsBash('safe-cmd && other-cmd', SAFE_CMD_STAR)).toBe(false);
  });

  it('recognises every documented separator', () => {
    for (const sep of ['&&', '||', ';', '|', '|&', '&', '\n']) {
      expect(allowsBash(`safe-cmd ${sep} other-cmd`, SAFE_CMD_STAR)).toBe(false);
    }
  });

  it('allows a compound command when every subcommand matches', () => {
    expect(allowsBash('npm test && npm run lint', NPM_STAR)).toBe(true);
  });

  // "When `&&` or `||` has nothing after it, such as in `npm test &&`, Claude
  //  Code treats the command as unparseable and doesn't split it into
  //  subcommands for allow-rule matching, so a rule such as `Bash(npm *)`
  //  doesn't approve it."
  it('treats a dangling operator as unparseable', () => {
    expect(allowsBash('npm test &&', NPM_STAR)).toBe(false);
    expect(allowsBash('npm test ||', NPM_STAR)).toBe(false);
  });

  // A trailing `;` is ordinary shell, not the unparseable form the table names.
  it('does not treat a trailing ";" as unparseable', () => {
    expect(allowsBash('npm test;', NPM_STAR)).toBe(true);
  });

  // 🚩 Regression guard for a defect introduced WITH the compound splitting and
  // caught in review: the first implementation split with a regex, which is
  // blind to quoting, so `grep -E "a|b" file` split at the `|` inside the
  // quotes and left `b" file` as a subcommand no rule matches. Quoted
  // separators are far too common to break.
  it('does not split on a separator inside quotes', () => {
    expect(allowsBash('grep -E "a|b" file', GREP_STAR)).toBe(true);
    expect(allowsBash("grep -E 'a&&b' file", GREP_STAR)).toBe(true);
    expect(allowsBash('git commit -m "fix: a && b"', 'Bash(git commit *)')).toBe(true);
    expect(allowsBash('echo "a; b"', ECHO_STAR)).toBe(true);
  });

  // Same class: a separator inside `$(…)` or `(…)` is not top level.
  //
  // ⛔ UNSOURCED — the one expectation in these `published table —` suites with
  // no quoted sentence behind it. The page's ONLY nesting statement is the
  // deny/ask one ("Deny and ask rules apply when any subcommand matches them,
  // including a command nested inside a subshell, a command substitution, or a
  // control-flow body"); it never says the ALLOW lane ignores nested commands.
  // Reading the ANY-vs-EVERY asymmetry (real) as also a descends-vs-doesn't
  // asymmetry (not stated) is an INFERENCE, and this assertion locks in the
  // permissive half of it: it is why `echo $(rm -rf /)` matches `Bash(echo *)`.
  // Do not cite this test as the source. Resolve it against the product.
  it('does not split inside a subshell or command substitution', () => {
    expect(allowsBash('echo $(ls | wc -l)', ECHO_STAR)).toBe(true);
  });

  // An escaped separator is a literal character, not a split point.
  it('does not split on an escaped separator', () => {
    expect(allowsBash(String.raw`echo a\&\&b`, ECHO_STAR)).toBe(true);
  });

  // 🚩 Every separator assertion above expects `false`, so they would all still
  // pass if the splitter refused every input it was given. These pin the
  // POSITIVE direction: the separator must actually split, and each side must
  // then be matched on its own.
  it('splits at a separator rather than refusing the whole command', () => {
    for (const sep of ['&&', '||', ';', '|', '|&', '\n']) {
      expect(allowsBash(`npm test ${sep} npm run lint`, NPM_STAR)).toBe(true);
      expect(allowsBash(`npm test ${sep} rm -rf /`, NPM_STAR)).toBe(false);
    }
  });

  // "When Claude Code can't fully parse a command, it asks for approval instead."
  //
  // 🚩 Both forms below were FALSE PERMITS: an unterminated quote made the
  // scanner treat the whole rest of the line as quoted, and an unbalanced `(`
  // held it at depth > 0 forever. Either way every later separator became
  // invisible and the rule's trailing wildcard swallowed whatever followed —
  // the `rm -rf /` in each of these was reported as permitted by an `echo` or
  // `npm` rule. Both "graceful degradations" degraded toward PERMITTING.
  it('treats an unterminated quote as unparseable', () => {
    expect(allowsBash("echo hi # don't\nrm -rf /", ECHO_STAR)).toBe(false);
    expect(allowsBash('echo "unclosed\nrm -rf /', ECHO_STAR)).toBe(false);
    expect(allowsBash(String.raw`echo $'a\'b' && rm -rf /`, ECHO_STAR)).toBe(false);
    // The control: the same first command with the apostrophe removed parses,
    // splits, and is refused on the merits rather than by luck.
    expect(allowsBash('echo hi # dont\nrm -rf /', ECHO_STAR)).toBe(false);
  });

  it('treats an unbalanced parenthesis as unparseable', () => {
    expect(allowsBash('npm test # (\nrm -rf /', NPM_STAR)).toBe(false);
    expect(allowsBash('echo $(ls\nrm -rf /', ECHO_STAR)).toBe(false);
  });

  // The refusal has to stay narrow: a balanced subshell and a closed quote are
  // still parseable, so the fix cannot be a blanket "refuse anything quoted".
  it('still parses balanced parens and closed quotes', () => {
    expect(allowsBash('echo (a; b)', ECHO_STAR)).toBe(true);
    expect(allowsBash("echo 'a; b' && echo c", ECHO_STAR)).toBe(true);
  });
});

describe('published table — wrappers', () => {
  // "Before matching Bash rules, Claude Code strips a fixed set of wrappers, so
  //  a rule like `Bash(npm test *)` also matches `timeout 30 npm test`. The
  //  stripped wrappers are `timeout`, `time`, `nice`, `nohup`, and `stdbuf`,
  //  plus the shell builtins `command` and `builtin`, and zsh's `noglob`."
  it('strips the documented wrappers', () => {
    expect(allowsBash('timeout 30 npm test', NPM_TEST_STAR)).toBe(true);
    for (const wrapper of ['time', 'nice', 'nohup', 'stdbuf', 'command', 'builtin', 'noglob']) {
      expect(allowsBash(`${wrapper} ${NPM_TEST}`, NPM_TEST_STAR)).toBe(true);
    }
  });

  // "Two related forms aren't stripped: the query form `command -v`, which looks
  //  up a command rather than running one, and zsh's `nocorrect`."
  it('does not strip "command -v" or "nocorrect"', () => {
    expect(allowsBash('command -v npm test', NPM_TEST_STAR)).toBe(false);
    expect(allowsBash('nocorrect npm test', NPM_TEST_STAR)).toBe(false);
  });

  // "Bare `xargs` is also stripped, so `Bash(grep *)` matches `xargs grep
  //  pattern`. Stripping applies only when `xargs` has no flags: an invocation
  //  like `xargs -n1 grep pattern` is matched as an `xargs` command."
  it('strips bare xargs but not xargs with flags', () => {
    expect(allowsBash('xargs grep pattern', GREP_STAR)).toBe(true);
    expect(allowsBash('xargs -n1 grep pattern', GREP_STAR)).toBe(false);
  });

  // 🚩 A flag's VALUE can land in the command position. `timeout -s ls 30 rm -rf /`
  // used to strip to `ls 30 rm -rf /`, so `Bash(ls *)` reported a FALSE PERMIT on
  // a command that runs `rm -rf /`. The heuristic cannot know a wrapper flag's
  // arity, so halting on the token right after a flag must strip nothing.
  it('does not strip to a wrapper flag own value', () => {
    expect(allowsBash(WRAPPER_FLAG_VALUE_CMD, LS_STAR)).toBe(false);
    expect(allowsBash('nice -n rm 5 npm test', RM_STAR)).toBe(false);
  });

  // The cost of that refusal, stated so it is not mistaken for a bug: a wrapper
  // flag with a non-numeric value now refuses rather than mis-strips.
  it('refuses rather than guesses when a wrapper flag takes a value', () => {
    expect(allowsBash('timeout -s KILL 30 npm test', NPM_TEST_STAR)).toBe(false);
    // The documented forms are unaffected — the halt lands after a duration.
    expect(allowsBash('timeout 30 npm test', NPM_TEST_STAR)).toBe(true);
    expect(allowsBash('nice -n 5 npm test', NPM_TEST_STAR)).toBe(true);
  });

  // ⚠️ CHARACTERIZATION. This pins the real edge of the wrapper heuristic, which
  // the module header used to describe wrongly: it claimed the allow lane was
  // "byte-for-byte" the pre-lane behaviour apart from the `NODE_ENV` strip. A
  // 270,855-pair differential says otherwise — 1,219 divergences, 776 of them
  // old=false→new=true, of which 736 are the `NODE_ENV` strip and 40 are THESE.
  //
  // 🔑 The behaviour is right and stays. `wrapperCommandStarts` returns a SINGLE
  // reading when the resumed reading would run off the end of the token list, so
  // the ambiguity only ever arises with the ambiguous token LAST — where the
  // alternative reading is "the flag ate it and no command runs at all", and a
  // permit cannot be wrong about a command that does not exist. The false permit
  // this guards against has the other shape, and is asserted right below.
  it('strips when the ambiguous token is LAST, and refuses when it is not', () => {
    for (const command of ['timeout 30 -rf test', 'nice -n 5 -rf test', 'command -rf test']) {
      expect(allowsBash(command, 'Bash(test *)')).toBe(true);
    }
    // Two admissible readings, so the allow lane takes neither.
    expect(allowsBash(WRAPPER_FLAG_VALUE_CMD, LS_STAR)).toBe(false);
    expect(allowsBash('nice -n rm 5 npm test', RM_STAR)).toBe(false);
  });
});

// ============================================================================
// The allow/deny lane — F4, and its dependents F11, F12, F15
// ============================================================================
//
// The module is written for the ALLOW lane and its only production caller uses
// it for DENY. Matching is NOT symmetric, so every expectation below states the
// lane it is asserting, and every lane-sensitive case asserts BOTH answers — an
// implementation that returned the deny answer for the allow lane, or `true`
// for everything in the deny lane, has to go red.

const LANES = ['allow', 'deny', 'ask'] as const;
const BASH = 'Bash';
const CURL_PREFIX = 'Bash(curl:*)';
const GITX_CLEAN_STAR = 'Bash(gitx clean *)';
const CURL_COMPOUND = 'curl https://x && echo done';
const GITX_CLEAN_NESTED = 'echo "$(gitx clean -f)"';
const ASSIGNED_RM = 'FOO=bar rm -rf tmp/';
const WRAPPED_RM = 'timeout -s KILL 30 rm -rf tmp/';
const NPM_TEST_X = 'npm test x';
const MCP_TOOL = 'mcp__srv__tool';
const MCP_SRV_GLOB = 'mcp__srv__*';
const DOMAIN_EVIL = 'domain:evil.com';
const WEBFETCH = 'WebFetch';
const WEBFETCH_EVIL = 'WebFetch(domain:evil.com)';
const RM_RF_ROOT = 'rm -rf /';
// A subshell whose own child region sits INSIDE the rule literal — the shape the
// nested-region placeholder used to erase. See the case that pins it.
const SUBSHELL_RM_PWD = '(rm -rf $(pwd))';
const BASH_RM_PWD = 'Bash(rm -rf $(pwd))';

describe('published table — the deny/ask lane', () => {
  // "Deny and ask rules apply when any subcommand matches them" — where an
  // allow rule "must match each subcommand independently".
  it('matches when ANY subcommand matches, where allow needs every', () => {
    expect(matchesPermissionRule(BASH, CURL_COMPOUND, CURL_PREFIX, 'deny', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(BASH, CURL_COMPOUND, CURL_PREFIX, 'ask', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(BASH, CURL_COMPOUND, CURL_PREFIX, 'allow', PLUGIN_DIR)).toBe(false);
  });

  // "A deny or ask rule matches past any leading assignment."
  it('matches past any leading assignment', () => {
    expect(matchesPermissionRule(BASH, ASSIGNED_RM, RM_STAR, 'deny', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(BASH, `NODE_ENV=x ${ASSIGNED_RM}`, RM_STAR, 'deny', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(BASH, ASSIGNED_RM, RM_STAR, 'allow', PLUGIN_DIR)).toBe(false);
  });

  // "…including a command nested inside a subshell, a command substitution, or
  //  a control-flow body."
  it('descends into a subshell, a command substitution and a control-flow body', () => {
    for (const command of [
      GITX_CLEAN_NESTED,
      'echo `gitx clean -f`',
      '(gitx clean -f)',
      'if true; then gitx clean -f; fi',
      'for f in a; do gitx clean -f; done',
    ]) {
      expect(matchesPermissionRule(BASH, command, GITX_CLEAN_STAR, 'deny', PLUGIN_DIR)).toBe(true);
    }
  });

  // 🚩 An enclosing region used to carry a two-character placeholder in place of
  // each of its own nested regions, justified as *"a region that has already
  // been emitted on its own does not need to appear inside its parent as well."*
  // That justification is FALSE for every rule whose literal SPANS the child:
  // `Bash(rm -rf $(pwd))` saw `rm -rf $()` and answered `false` for
  // `(rm -rf $(pwd))`. Direction = UNDER-REPORT — `vat audit` says "no conflict"
  // about a command Claude Code blocks — which is the same class the
  // unparseable-command fallback two hunks away exists to close.
  //
  // Pinned as the PROPERTY: a region is the command's own text, so a rule
  // literal that crosses a nested region's boundary still matches.
  it('reaches a rule literal that spans a nested region', () => {
    const backtick = String.fromCodePoint(0x60);
    const cases: Array<[string, string]> = [
      [SUBSHELL_RM_PWD, BASH_RM_PWD],
      ['(sh -c "rm $(x)")', 'Bash(sh -c "rm $(x)")'],
      [`${backtick}echo $(x) done${backtick}`, 'Bash(echo $(x) done)'],
      [`$(rm -rf ${backtick}pwd${backtick})`, `Bash(rm -rf ${backtick}pwd${backtick})`],
      [`if true; then ${SUBSHELL_RM_PWD}; fi`, BASH_RM_PWD],
      ['echo "$(sh -c "rm $(x)")"', 'Bash(sh -c "rm $(x)")'],
      // Three deep, so the region-text budget has to cover more than one
      // generation of children before it binds.
      ['(rm -rf $(dirname $(pwd)))', 'Bash(rm -rf $(dirname $(pwd)))'],
    ];
    for (const [command, rule] of cases) {
      expect(matchesPermissionRule(BASH, command, rule, 'deny', PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(BASH, command, rule, 'ask', PLUGIN_DIR)).toBe(true);
      // ⛔ And the ALLOW lane does not widen with it: the table's only nesting
      // sentence is the deny/ask one.
      expect(matchesPermissionRule(BASH, command, rule, 'allow', PLUGIN_DIR)).toBe(false);
    }
  });

  // 🚩 The blindness guard for the case above: a region carrying its children's
  // text verbatim must not start matching rules the command does not contain.
  it('does not invent a match from a nested region it now carries', () => {
    for (const lane of LANES) {
      expect(matchesPermissionRule(BASH, '(echo $(pwd))', BASH_RM_PWD, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, SUBSHELL_RM_PWD, 'Bash(rm -rf $(cwd))', lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, SUBSHELL_RM_PWD, ECHO_STAR, lane, PLUGIN_DIR)).toBe(false);
    }
  });

  // 🚩 Nesting was implemented ONLY as "drop a leading control-flow KEYWORD", and
  // a `case` arm is introduced by a PATTERN and `)`, not by a keyword — so the
  // one body form the keyword list structurally cannot reach was the one form
  // that went unmatched, while every other (`if/then`, `while/do`, `for/do`,
  // `until/do`, `{ …; }`, `$(…)`, backticks, `(…)`, `<(…)`) passed. Observed:
  // `Bash(rm *)` vs `case x in x) rm -rf tmp;; esac` returned false.
  it('descends into a case arm, which no keyword introduces', () => {
    for (const command of [
      'case x in x) rm -rf tmp;; esac',
      'case "$1" in *) rm -rf tmp;; esac',
      // The POSIX spelling, where the arm pattern carries its own leading paren.
      'case x in (x) rm -rf tmp;; esac',
      // A later arm, which reaches denySegments without the `case` header.
      'case x in a) echo hi;; b) rm -rf tmp;; esac',
      // A function BODY arrives through the same reduction, because `foo()` is a
      // whitespace-free group — the same direction the published clause asks for.
      'foo() { rm -rf tmp; }',
    ]) {
      expect(matchesPermissionRule(BASH, command, RM_STAR, 'deny', PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(BASH, command, RM_STAR, 'ask', PLUGIN_DIR)).toBe(true);
    }
  });

  // 🚩 The precision guard for the arm reduction: a `)` is an arm terminator only
  // when it closes nothing, or closes a whitespace-free group that is not a `$(`.
  // Without that, `echo $(foo) rm` would report a conflict with `Bash(rm *)` over
  // an `echo` whose second ARGUMENT is the word `rm`, and a `)` inside a string
  // would do the same.
  it('does not read a closing paren as a case arm when it is not one', () => {
    for (const lane of LANES) {
      expect(matchesPermissionRule(BASH, 'echo $(foo) rm', RM_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, 'echo "a) rm -rf tmp"', RM_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, "echo 'a) rm -rf tmp'", RM_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, 'case x in x) echo hi;; esac', RM_STAR, lane, PLUGIN_DIR)).toBe(false);
    }
  });

  // ⚠️ The ALLOW-lane half of nesting is UNDETERMINED (see the ⛔ UNSOURCED note
  // in the compound suite above). Only the deny half is published, so only the
  // deny half is asserted here.
  it('takes any wrapper-strip reading when the heuristic is ambiguous', () => {
    expect(matchesPermissionRule(BASH, WRAPPED_RM, RM_STAR, 'deny', PLUGIN_DIR)).toBe(true);
    // The allow lane keeps its single conservative reading, so F5's false permit
    // stays closed and its documented cost stays paid.
    expect(matchesPermissionRule(BASH, 'timeout -s KILL 30 npm test', NPM_TEST_STAR, 'allow', PLUGIN_DIR)).toBe(
      false,
    );
    expect(matchesPermissionRule(BASH, WRAPPER_FLAG_VALUE_CMD, LS_STAR, 'allow', PLUGIN_DIR)).toBe(false);
  });

  it('falls back to the raw whole string when the command is unparseable', () => {
    // Approving an unparseable command is a false permit, so allow refuses.
    expect(matchesPermissionRule(BASH, 'curl https://x &&', CURL_PREFIX, 'allow', PLUGIN_DIR)).toBe(false);
    // Reporting no conflict is the unsafe direction for a checker, so deny must
    // not go silent — it tests the rule against the raw string instead.
    expect(matchesPermissionRule(BASH, 'curl https://x &&', CURL_PREFIX, 'deny', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(BASH, "curl https://x # don't", CURL_PREFIX, 'deny', PLUGIN_DIR)).toBe(true);
  });

  // 🚩 …and the whole string is not ENOUGH. The fallback pushed the raw region as
  // ONE segment, so the rule had to match the entire command — which it almost
  // never does for the class the fallback exists for. The denied command in an
  // unparseable compound is not at the front: the very example the module quotes
  // as its worked false permit, `echo hi # don't⏎rm -rf /`, answered `false`
  // under `Bash(rm *)`, and so did `npm test # (⏎rm -rf /` and
  // `echo "unclosed⏎rm -rf /`. Only the case where the denied program leads
  // (`rm -rf tmp &&`) was caught. What makes these unparseable — an odd quote, an
  // unbalanced `(` — is exactly what hid the separator, so the fallback recovers
  // the separators the parser refused to trust.
  it('reaches a denied command that is not at the front of an unparseable command', () => {
    for (const command of [
      "echo hi # don't\nrm -rf /",
      'npm test # (\nrm -rf /',
      'echo "unclosed\nrm -rf /',
      'rm -rf tmp &&',
    ]) {
      expect(matchesPermissionRule(BASH, command, RM_STAR, 'deny', PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(BASH, command, RM_STAR, 'ask', PLUGIN_DIR)).toBe(true);
      // ⛔ The ALLOW lane must not widen with it. This is an UNDER-report being
      // fixed, not a false permit: Claude Code asks for approval on a command it
      // cannot parse, so allow keeps refusing every one of these.
      expect(matchesPermissionRule(BASH, command, RM_STAR, 'allow', PLUGIN_DIR)).toBe(false);
    }
  });

  // 🚩 THE BLINDNESS GUARD. Every expectation above is `true` for deny, so a
  // deny lane that answered `true` unconditionally would satisfy all of them.
  // These are the negatives, asserted in every lane.
  it('does not match a command outside the rule, in any lane', () => {
    for (const lane of LANES) {
      expect(matchesPermissionRule(BASH, 'echo hi && ls -la', CURL_PREFIX, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, 'echo "$(ls -la)"', GITX_CLEAN_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, 'FOO=bar echo hi', RM_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, 'timeout -s KILL 30 echo hi', RM_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, 'gitx cleanup -f', GITX_CLEAN_STAR, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule('Edit', '/some/file', 'Read', lane, PLUGIN_DIR)).toBe(false);
    }
  });

  // The table names deny and ask together in every clause, so they are one
  // behaviour, not two implementations that could drift.
  it('gives deny and ask the same answer', () => {
    const cases: Array<[string, string]> = [
      [CURL_COMPOUND, CURL_PREFIX],
      [ASSIGNED_RM, RM_STAR],
      [GITX_CLEAN_NESTED, GITX_CLEAN_STAR],
      [WRAPPED_RM, RM_STAR],
      ['echo hi && ls -la', CURL_PREFIX],
      ['gitx cleanup -f', GITX_CLEAN_STAR],
    ];
    for (const [command, rule] of cases) {
      expect(matchesPermissionRule(BASH, command, rule, 'ask', PLUGIN_DIR)).toBe(
        matchesPermissionRule(BASH, command, rule, 'deny', PLUGIN_DIR),
      );
    }
  });

  it('threads the lane through matchesBashRule too', () => {
    expect(matchesBashRule(CURL_COMPOUND, CURL_PREFIX, 'deny')).toBe(true);
    expect(matchesBashRule(CURL_COMPOUND, CURL_PREFIX, 'allow')).toBe(false);
  });
});

describe('matchesAllowRule / matchesDenyRule', () => {
  it('bind the lane and otherwise behave like matchesPermissionRule', () => {
    expect(matchesDenyRule(BASH, CURL_COMPOUND, CURL_PREFIX, PLUGIN_DIR)).toBe(true);
    expect(matchesAllowRule(BASH, CURL_COMPOUND, CURL_PREFIX, PLUGIN_DIR)).toBe(false);
    expect(matchesDenyRule(BASH, ASSIGNED_RM, RM_STAR, PLUGIN_DIR)).toBe(true);
    expect(matchesAllowRule(BASH, ASSIGNED_RM, RM_STAR, PLUGIN_DIR)).toBe(false);
  });

  it('still take a cwd for the path lane', () => {
    const file = safePath.join(PLUGIN_DIR, SECRETS_KEY_RELATIVE);
    expect(matchesDenyRule('Read', file, `Read(${SECRETS_PATTERN})`, PLUGIN_DIR)).toBe(true);
    expect(matchesAllowRule('Read', file, `Read(${SECRETS_PATTERN})`, PLUGIN_DIR)).toBe(true);
  });
});

describe('published table — tool-name globs', () => {
  // Deny and ask accept a glob in the tool-name position; an allow rule accepts
  // one only after a literal `mcp__<server>__` prefix.
  it('deny and ask accept a glob in the tool-name position', () => {
    for (const lane of ['deny', 'ask'] as const) {
      expect(matchesPermissionRule(BASH, RM_RF_ROOT, '*', lane, PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(MCP_TOOL, 'x', 'mcp__*', lane, PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(MCP_TOOL, 'x', MCP_SRV_GLOB, lane, PLUGIN_DIR)).toBe(true);
    }
  });

  it('allow accepts a glob only after a literal mcp__<server>__ prefix', () => {
    expect(matchesPermissionRule(MCP_TOOL, 'x', MCP_SRV_GLOB, 'allow', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(MCP_TOOL, 'x', 'mcp__*', 'allow', PLUGIN_DIR)).toBe(false);
    expect(matchesPermissionRule(BASH, RM_RF_ROOT, '*', 'allow', PLUGIN_DIR)).toBe(false);
  });

  // A glob is a glob, not a licence: it still has to match the tool name.
  it('refuses a glob that does not cover the tool name', () => {
    for (const lane of LANES) {
      expect(matchesPermissionRule('mcp__other__tool', 'x', MCP_SRV_GLOB, lane, PLUGIN_DIR)).toBe(false);
      expect(matchesPermissionRule(BASH, RM_RF_ROOT, 'Edit*', lane, PLUGIN_DIR)).toBe(false);
    }
  });

  // ⚖️ A DECISION, pinned so it stops being an accident. `*` in the tool-name
  // position spans EVERY character, newline included. The regex this lane used
  // to compile built `.*` with no `s` flag, so `.` silently excluded `\n` and
  // `mcp__srv__*` did NOT match `mcp__srv__a⏎b`; the glob scan has no such
  // exclusion and `matchesToolName` does not normalise whitespace, so the
  // behaviour changed without anyone choosing it.
  //
  // Keeping the new behaviour, because the exclusion is unsafe in the lane that
  // matters: `matchesToolName` serves all three lanes, so a newline-excluding
  // `*` would make a DENY rule covering a whole server report as not covering a
  // name plainly under it — the same under-report class this module has already
  // had to fix twice. On the allow side nothing widens that an operator did not
  // already grant, since the name is under a server they allow-listed by name.
  // Unreachable on the Bash lane either way: that lane normalises whitespace
  // before a tool name ever gets here.
  it('spans a newline in the tool-name position, in every lane', () => {
    const newline = String.fromCodePoint(0x0a);
    for (const lane of LANES) {
      expect(matchesPermissionRule(`mcp__srv__a${newline}b`, 'x', MCP_SRV_GLOB, lane, PLUGIN_DIR)).toBe(true);
      // ...and the glob is still anchored on the literal before the `*`: a
      // newline does not smuggle a different server past the prefix.
      expect(matchesPermissionRule(`mcp__other__a${newline}b`, 'x', MCP_SRV_GLOB, lane, PLUGIN_DIR)).toBe(
        false,
      );
    }
  });
});

describe('published table — WebFetch(domain:…)', () => {
  it('matches a domain rule against a domain tool input', () => {
    for (const lane of LANES) {
      expect(matchesPermissionRule(WEBFETCH, DOMAIN_EVIL, 'WebFetch(domain:*)', lane, PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(WEBFETCH, DOMAIN_EVIL, WEBFETCH_EVIL, lane, PLUGIN_DIR)).toBe(true);
      expect(matchesPermissionRule(WEBFETCH, 'domain:good.com', WEBFETCH_EVIL, lane, PLUGIN_DIR)).toBe(false);
    }
  });
});

describe('published table — leading env assignment', () => {
  // "an allow rule strips a leading assignment of certain known-safe environment
  //  variables … won't match past an assignment of any other variable" — and the
  // page names exactly one of them, `NODE_ENV`.
  it('the allow lane strips the one published variable and no other', () => {
    expect(matchesPermissionRule(BASH, 'NODE_ENV=test npm test', NPM_TEST_STAR, 'allow', PLUGIN_DIR)).toBe(true);
    expect(matchesPermissionRule(BASH, `FOO=bar ${NPM_TEST_X}`, NPM_TEST_STAR, 'allow', PLUGIN_DIR)).toBe(false);
    expect(
      matchesPermissionRule(BASH, `NODE_ENV=test FOO=bar ${NPM_TEST_X}`, NPM_TEST_STAR, 'allow', PLUGIN_DIR),
    ).toBe(false);
  });

  it('the deny lane strips past any leading assignment', () => {
    expect(matchesPermissionRule(BASH, `FOO=bar ${NPM_TEST_X}`, NPM_TEST_STAR, 'deny', PLUGIN_DIR)).toBe(true);
    expect(
      matchesPermissionRule(BASH, `NODE_ENV=test FOO=bar ${NPM_TEST_X}`, NPM_TEST_STAR, 'deny', PLUGIN_DIR),
    ).toBe(true);
  });
});

const NPM_RUN_BUILD_PREFIX = 'Bash(npm run build:*)';
const NPM_RUN_BUILD = 'npm run build';
const DEV_NULL = '/dev/null';

/**
 * Every spelling of a redirection whose operator CONTAINS an `&`. The `&` in
 * each of these belongs to the redirection operator, not to a command
 * separator, so none of them may end a subcommand.
 */
const AMPERSAND_REDIRECTIONS = [
  '2>&1',
  '1>&2',
  '2>&-',
  '>&2',
  `&>${DEV_NULL}`,
  '&>>build.log',
  `>&${DEV_NULL}`,
];

/**
 * The `&` spellings that ARE separators — a background job (spaced, trailing
 * and glued) and the logical operator — so the fix cannot be "stop treating `&`
 * as a separator".
 */
const AMPERSAND_SEPARATORS = [' & ', ' &', '&', ' && '];

describe('published table — redirections vs the `&` separator', () => {
  // The file's own `@vendor-claim` names *"redirections vs the `&` separator"*
  // as a published clause with NO assertion behind it. This suite is that
  // assertion.
  //
  // 🚩 `ONE_CHAR_SEPARATORS` held `&` with no redirection awareness, so `2>&1`
  // split into `… 2>` and `1`, and the allow lane's every-subcommand
  // requirement then failed on the subcommand `1`. Same class as the
  // `grep -E "a|b"` quoting defect: an under-match, so the direction is safe,
  // but it broke the single most common shell idiom.
  it('does not split a command at the `&` inside a redirection', () => {
    for (const redirection of AMPERSAND_REDIRECTIONS) {
      expect(allowsBash(`${LS_LA} > ${DEV_NULL} ${redirection}`, LS_PREFIX)).toBe(true);
      expect(allowsBash(`${NPM_RUN_BUILD} ${redirection}`, NPM_RUN_BUILD_PREFIX)).toBe(true);
      expect(allowsBash(`${LS_LA} ${redirection}`, LS_STAR)).toBe(true);
    }
  });

  // 🚩 The negative direction, without which the suite above would pass on a
  // matcher that had simply stopped splitting on `&` altogether: a real
  // background `&` and a real `&&` must still end a subcommand, and the allow
  // lane must still refuse what follows one.
  it('still splits at a genuine `&` separator', () => {
    for (const separator of AMPERSAND_SEPARATORS) {
      expect(allowsBash(`${NPM_TEST}${separator}${RM_RF_ROOT}`, NPM_STAR)).toBe(false);
      expect(allowsBash(`${NPM_TEST}${separator}${NPM_RUN_LINT}`, NPM_STAR)).toBe(true);
    }
  });

  // A redirection must not make a LATER separator invisible — the failure mode
  // of every "just skip past it" fix in this file.
  it('keeps a separator that follows a redirection', () => {
    for (const redirection of AMPERSAND_REDIRECTIONS) {
      expect(allowsBash(`${LS_LA} ${redirection}; ${RM_RF_ROOT}`, LS_PREFIX)).toBe(false);
      expect(allowsBash(`${LS_LA} ${redirection} && ${RM_RF_ROOT}`, LS_PREFIX)).toBe(false);
      expect(matchesBashRule(`${LS_LA} ${redirection} && ${RM_RF_ROOT}`, RM_STAR, 'deny')).toBe(
        true,
      );
    }
  });

  // The deny lane reads the same separators, so a background `&` must not hide
  // the denied program from it, and a redirection must not manufacture one.
  it('the deny lane still reaches past a background `&`', () => {
    expect(matchesBashRule(`${NPM_TEST} & ${RM_RF_ROOT}`, RM_STAR, 'deny')).toBe(true);
    expect(matchesBashRule(`${NPM_TEST} 2>&1`, RM_STAR, 'deny')).toBe(false);
  });
});

describe('matchesPathRule — an empty tool input', () => {
  // 🚩 A live CRASH, not a wrong answer. `settings-compat-checker` asks the deny
  // lane about a BARE tool spelling by handing it an empty tool input, and
  // node-ignore throws `path must not be empty` on the relative path that
  // produces. `vat audit` on a plugin whose SKILL.md declares a bare `Read` or
  // `Edit` against an org `Read(…)`/`Edit(…)` deny rule terminated with an
  // uncaught TypeError rather than reporting anything.
  //
  // An empty path is not a path, so the only answer it can have is `false`: a
  // rule cannot match a file that was never named.
  it('answers false rather than throwing', () => {
    expect(() => matchesPathRule('', SECRETS_PATTERN, PLUGIN_DIR)).not.toThrow();
    expect(matchesPathRule('', SECRETS_PATTERN, PLUGIN_DIR)).toBe(false);
    for (const lane of LANES) {
      expect(matchesPermissionRule('Read', '', `Read(${SECRETS_PATTERN})`, lane, PLUGIN_DIR)).toBe(
        false,
      );
      expect(matchesPermissionRule('Edit', '', `Edit(${SECRETS_PATTERN})`, lane, PLUGIN_DIR)).toBe(
        false,
      );
    }
  });

  // The control: the same rule and root still match a real path, so the guard
  // is not a blanket `false` for the whole path lane.
  it('still matches a real path under the same root', () => {
    expect(matchesPathRule(SECRETS_KEY, SECRETS_PATTERN, PLUGIN_DIR)).toBe(true);
  });
});

const READ_ENV = 'Read(.env)';
const READ_CLASS_NEGATED = 'Read(a[!b]c)';
const READ_CLASS_RANGE = 'Read(a[a-c]d)';
const READ_STAR = 'Read(*)';
const READ_X = 'Read(x)';
const READ_PARENT_X = 'Read(../x)';
const READ_A_UP_B = 'Read(a/../b)';
const READ_SRC_ALL = 'Read(./src/**)';
const SSH_KEY_UNDER_HOME = '.ssh/id_rsa';

/** The rule spellings whose path body is empty once the prefix table has read them. */
const EMPTY_BODY_RULES = ['Read()', 'Read(/)', 'Read(//)', 'Read(~/)', 'Read(./)'] as const;

describe('matchesPathRule — a rule with nothing after its prefix', () => {
  // 🚩 `Read()`, `Read(/)`, `Read(//)`, `Read(~/)` and `Read(./)` all hand the
  // matcher an empty pattern body, and an empty body compiled to a bare
  // globstar: every one of them matched EVERY file, where the node-ignore
  // semantics the matcher promises match nothing. Nobody has established what
  // Claude Code does with `Read(~/)`, so the verdict is the promised one: a
  // pattern naming no segment names no file.
  it('matches nothing', () => {
    for (const rule of EMPTY_BODY_RULES) {
      const { content } = parsePermissionRule(rule);
      expect(matchesPathRule(SECRETS_KEY, content ?? '', PLUGIN_DIR), rule).toBe(false);
      for (const lane of LANES) {
        expect(matchesPermissionRule('Read', SECRETS_KEY, rule, lane, PLUGIN_DIR), `${rule} ${lane}`).toBe(false);
      }
      expect(ruleConstrainsDeclaration(READ_ENV, rule, 'deny', PLUGIN_DIR), rule).toBe(false);
      expect(ruleConstrainsDeclaration(rule, READ_ENV, 'deny', PLUGIN_DIR), rule).toBe(false);
      // `isSubsumedBy` never subsumes a path rule with content; unchanged.
      expect(isSubsumedBy(READ_ENV, rule), rule).toBe(false);
    }
  });

  // The control: one more character after the prefix and the rule is live again.
  it('still matches once the body names something', () => {
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, 'x'), './*', PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, 'x'), '/*', PLUGIN_DIR)).toBe(true);
  });
});

describe('matchesPathRule — a file NAMED with a leading `..`', () => {
  // 🚩 `relative.startsWith('..')` was the "outside the root" test, and it also
  // refused every file whose NAME begins with two dots: a deny `Read(*)`
  // reported no conflict with a declaration naming `..secret`. Outside the
  // root is `..` itself or a path that starts with `../`, nothing else.
  it('matches a file under the root whose name starts with `..`', () => {
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '..foo'), '*', PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '..secret'), '..secret', PLUGIN_DIR)).toBe(true);
    expect(ruleConstrainsDeclaration('Read(..secret)', READ_STAR, 'deny', PLUGIN_DIR)).toBe(true);
  });

  it('still refuses a path that leaves the root', () => {
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '../x'), '*', PLUGIN_DIR)).toBe(false);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '..'), '*', PLUGIN_DIR)).toBe(false);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '../..foo'), '*', PLUGIN_DIR)).toBe(false);
  });
});

describe('relativePathUnderRoot — a file on another drive', () => {
  // 🚩 `path.win32.relative` across drive letters (or from a drive to a UNC
  // share) returns the target's ABSOLUTE path, not a `..`-prefixed one. It is
  // neither `..`, `../…` nor empty, so the outside-the-root guard passed it to
  // the matcher as if it were a path under the root, where `**` matched it:
  // deny `Read(~/**)` with `~` on C: reported a conflict with a plugin on D:
  // that declared `Read(./src/**)`, and the reverse pair likewise. GitHub's
  // Windows runners are exactly that layout (`C:\Users\runneradmin` against a
  // `D:\a\…` workspace). Driven through `path.win32` so the CI leg that is not
  // Windows pins it too.
  const win = path.win32;
  const HOME = String.raw`C:\Users\me`;

  it('refuses a path on another drive, or on a UNC share', () => {
    expect(relativePathUnderRoot(HOME, String.raw`D:\plugin\src\x`, win)).toBeUndefined();
    expect(relativePathUnderRoot(String.raw`D:\plugin`, String.raw`C:\Users\me\.ssh\id_rsa`, win)).toBeUndefined();
    expect(relativePathUnderRoot(HOME, String.raw`\\server\share\x`, win)).toBeUndefined();
  });

  it('still reads a path under the root, forward-slashed and case-blind, on the same drive', () => {
    expect(relativePathUnderRoot(HOME, String.raw`C:\Users\me\.ssh\id_rsa`, win)).toBe(SSH_KEY_UNDER_HOME);
    expect(relativePathUnderRoot(HOME, String.raw`c:\users\ME\x`, win)).toBe('x');
    expect(relativePathUnderRoot(HOME, String.raw`.ssh\id_rsa`, win)).toBe(SSH_KEY_UNDER_HOME);
    expect(relativePathUnderRoot(HOME, HOME, win)).toBe('');
    expect(relativePathUnderRoot(HOME, String.raw`C:\Users\other`, win)).toBeUndefined();
    expect(relativePathUnderRoot(HOME, String.raw`C:\Users\me\..`, win)).toBeUndefined();
  });

  it('answers the same on POSIX', () => {
    const posix = path.posix;
    expect(relativePathUnderRoot('/home/me', `/home/me/${SSH_KEY_UNDER_HOME}`, posix)).toBe(SSH_KEY_UNDER_HOME);
    expect(relativePathUnderRoot('/home/me', SSH_KEY_UNDER_HOME, posix)).toBe(SSH_KEY_UNDER_HOME);
    expect(relativePathUnderRoot('/home/me', '/proj/src/x', posix)).toBeUndefined();
    expect(relativePathUnderRoot('/home/me', '/home/me/..foo', posix)).toBe('..foo');
  });
});

describe('ruleConstrainsDeclaration — a `..` segment in a rule or declaration', () => {
  // 🚩 The path side of a match is resolved (`safePath.resolve`), so a `..` in
  // it collapses; the pattern side kept `..` as a literal segment, which no
  // resolved path carries. The text witness went through `join` and lost its
  // `..`, the compiled witness kept it, and `matchesPathRule` refused both —
  // so a rule spelled with `..` constrained nothing and did not contain
  // itself: `Read(../x)` vs `Read(../x)` → false, `Read(a/../b)` vs `Read(*)`
  // → false. A rule path is now read the way a file path is: `..` climbs.
  it('reads `..` in a pattern the way it is read in a path', () => {
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, 'b'), 'a/../b', PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, 'b'), './a/../b', PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, 'b'), '/a/../b', PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, 'a/b'), 'a/../b', PLUGIN_DIR)).toBe(false);
    // Climbing out of the root moves the root, so the sibling IS reachable.
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '../x'), '../x', PLUGIN_DIR)).toBe(true);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '../y'), '../x', PLUGIN_DIR)).toBe(false);
    expect(matchesPathRule(safePath.join(PLUGIN_DIR, '../x'), '../**', PLUGIN_DIR)).toBe(true);
  });

  it('reports an identical pair, and a pair that meet once `..` is resolved, as a conflict', () => {
    const rows: ReadonlyArray<readonly [decl: string, rule: string]> = [
      [READ_PARENT_X, READ_PARENT_X],
      ['Read(./a/../b)', 'Read(./a/../b)'],
      [READ_A_UP_B, READ_STAR],
      [READ_A_UP_B, 'Read(b)'],
      ['Read(b)', READ_A_UP_B],
      ['Read(**/../x)', READ_STAR],
      [READ_SRC_ALL, 'Read(./src/../src/index.ts)'],
    ];
    for (const [decl, rule] of rows) {
      expect(ruleConstrainsDeclaration(decl, rule, 'deny', PLUGIN_DIR), `${decl} vs ${rule}`).toBe(true);
    }
  });

  it('still reports no conflict where the resolved paths are disjoint', () => {
    const rows: ReadonlyArray<readonly [decl: string, rule: string]> = [
      [READ_A_UP_B, 'Read(a/**)'],
      [READ_PARENT_X, 'Read(./x)'],
      ['Read(./x)', READ_PARENT_X],
    ];
    for (const [decl, rule] of rows) {
      expect(ruleConstrainsDeclaration(decl, rule, 'deny', PLUGIN_DIR), `${decl} vs ${rule}`).toBe(false);
    }
  });
});

// ============================================================================
// The path lane's cost — the same class as the Bash lane's, one layer over
// ============================================================================

/**
 * A `Read`/`Edit` declaration carrying wildcards separated by literals, the
 * shape whose regex form backtracks polynomially in the path's length.
 */
const starryDeclaration = (stars: number): string => `Read(${'a*'.repeat(stars)}b)`;

/** A deny rule naming a path of `n` `a`s and a tail the declaration refuses. */
const longPathRule = (n: number, tail: string): string => `Read(./${'a'.repeat(n)}${tail})`;

describe('path-lane matching cost is linear in the input', () => {
  // 🚩 THE FINDING. `ruleConstrainsDeclaration`'s witness direction compiles the
  // plugin-authored declaration as a PATTERN and runs it over the org rule's
  // path. Both are files `vat audit --compat --settings` reads from ONE tree,
  // and the pattern compiler in use turned each `*` into a backtracking
  // `[^/]*`. Measured on the shipped module, ten stars against a path of `n`
  // `a`s: n=30 → 303 ms, n=40 → 2,604 ms, n=50 → 29,158 ms (~10× per +10
  // characters); an end-to-end `vat audit --compat --settings` on a 21-character
  // declaration and a 44-character rule took 11.1 s against a 0.24 s control.
  it('does not blow up when a declaration with many wildcards is the pattern', () => {
    const stars = 10;
    // 8 and 32 `a`s: 4× and no more, because a backtracking pattern here is exponential.
    const sizes = [8, 32] as const;
    // The blindness guard: the timed pair has to be the shape the finding
    // measured — a path the declaration REFUSES (the backtracking case), and one
    // it accepts, so a matcher that answered `false` in O(1) fails here.
    expect(ruleConstrainsDeclaration(starryDeclaration(stars), longPathRule(32, 'c'), 'deny', PLUGIN_DIR))
      .toBe(false);
    expect(ruleConstrainsDeclaration(starryDeclaration(stars), longPathRule(32, 'b'), 'deny', PLUGIN_DIR))
      .toBe(true);
    for (const tail of ['c', 'b']) {
      expectNoBlowUp((n) => {
        const [declaration, rule] = [starryDeclaration(stars), longPathRule(n, tail)];
        return () => {
          ruleConstrainsDeclaration(declaration, rule, 'deny', PLUGIN_DIR);
        };
      }, sizes);
    }
  });

  // The rule is attacker-supplied too, so the honest input is one where the
  // pattern and the path grow together — a ratio blind to a fixed star count
  // is not blind to this.
  it('stays linear when the pattern and the path grow together', () => {
    const pattern = (n: number): string => `${'a*'.repeat(n)}b`;
    const path = (n: number): string => 'a'.repeat(n) + 'c';
    const sizes = [250, 16_000] as const;
    const prepareFor = (pathLength: (n: number) => number): PreparedCall => (n) => {
      const [builtPath, builtPattern] = [path(pathLength(n)), pattern(n)];
      return () => {
        matchesPathRule(builtPath, builtPattern, PLUGIN_DIR);
      };
    };
    // First, for the reason the Bash lane's case gives.
    expectNoBlowUp(prepareFor((n) => 2 * n), REGEX_BLOW_UP_SIZES);
    // At the larger timed size: the path timed is refused, and one the pattern does match is not.
    expect(matchesPathRule(path(sizes[1]), pattern(sizes[1]), PLUGIN_DIR)).toBe(false);
    expect(matchesPathRule('a'.repeat(sizes[1]) + 'b', pattern(sizes[1]), PLUGIN_DIR)).toBe(true);
    expectLinearCost(prepareFor((n) => n), sizes);
  });

  // The other direction has had the mirror exposure all along: the org RULE as
  // the pattern over the declaration's path.
  it('does not blow up when a rule with many wildcards is the pattern', () => {
    const rule = `Read(${'a*'.repeat(10)}b)`;
    const declaration = (n: number): string => `Read(./${'a'.repeat(n)}c)`;
    expect(ruleConstrainsDeclaration(declaration(32), rule, 'deny', PLUGIN_DIR)).toBe(false);
    // 4× and no more, for the reason the first case gives.
    expectNoBlowUp((n) => {
      const built = declaration(n);
      return () => {
        ruleConstrainsDeclaration(built, rule, 'deny', PLUGIN_DIR);
      };
    }, [8, 32]);
  });

  // 🚩 COMPILE, not match. The three ratios above time the scan over a pattern
  // whose compile is trivial, and the module header's "no input can push it
  // past O(pattern × path)" was true of the scan only: `parseClass` searched
  // from each `[` to the END of the segment for a `]`, and an unterminated `[`
  // advanced one character to the next `[`, which searched to the end again.
  // Measured on the shipped module: 5,000 `[` → 85 ms, 10,000 → 316 ms, 20,000
  // → 1,279 ms, 40,000 → 5,855 ms (~4× per doubling), and one 40 KB
  // `allowed-tools: Read([[[[…)` entry cost 12–18 s PER deny rule through
  // `ruleConstrainsDeclaration`. The Bash lane at the same size: 0.1 ms.
  //
  // ⛔ `lastIndexOf(']')` once per segment is NOT the fix, and the second shape
  // here is why: `[\]` repeated puts a `]` at the very end, so every `[` sits
  // before it and every scan still runs to the end. The property is that each
  // character is scanned a bounded number of times, whatever comes after it.
  it('compiles a run of unterminated `[` in linear time', () => {
    // Each unit, and the one path segment it compiles to match.
    const shapes: ReadonlyArray<readonly [unit: string, member: string]> = [
      ['[', '['],
      [String.raw`[\]`, '[]'],
    ];
    const sizes = [250, 16_000] as const;
    for (const [unit, member] of shapes) {
      const pattern = (n: number): string => unit.repeat(n);
      // The blindness guard: the compiled pattern is live and every `[` is a
      // literal, so it matches exactly its own text and nothing shorter.
      const compiled = compilePathPattern(pattern(sizes[1]));
      expect(matchesPathPattern(compiled, member.repeat(sizes[1])), unit).toBe(true);
      expect(matchesPathPattern(compiled, member.repeat(sizes[1] - 1)), unit).toBe(false);
      expectLinearCost((n) => {
        const built = pattern(n);
        return () => {
          compilePathPattern(built);
        };
      }, sizes);
    }
  });

  // The attacker-reachable surface, end to end: a SKILL.md declaration made of
  // `[` against the bare-ish deny rule an org actually writes, and the reverse.
  it('does not blow up when a declaration or a rule is a run of `[`', () => {
    const brackets = (n: number): string => `Read(${'['.repeat(n)})`;
    const sizes = [250, 16_000] as const;
    expect(ruleConstrainsDeclaration(brackets(sizes[1]), READ_STAR, 'deny', PLUGIN_DIR)).toBe(true);
    expect(ruleConstrainsDeclaration(READ_X, brackets(sizes[1]), 'deny', PLUGIN_DIR)).toBe(false);
    expectLinearCost((n) => {
      const built = brackets(n);
      return () => {
        ruleConstrainsDeclaration(built, READ_STAR, 'deny', PLUGIN_DIR);
      };
    }, sizes);
    expectLinearCost((n) => {
      const built = brackets(n);
      return () => {
        ruleConstrainsDeclaration(READ_X, built, 'deny', PLUGIN_DIR);
      };
    }, sizes);
  });
});

// ============================================================================
// Both sides of a path containment read the same prefix table
// ============================================================================

describe('ruleConstrainsDeclaration — path spellings', () => {
  // 🚩 `~/`, `//`, `/` and `./` were interpreted on the PATTERN side only. The
  // other side of each containment was handed across as a file path and
  // resolved verbatim, so `~/.ssh/id_rsa` became a literal `~` directory under
  // the root and `Read(~/.ssh/**)` did not contain ITSELF. Every row here is a
  // spelling Claude Code's own documentation uses.
  it('reports the identical rule, and a narrowing of it, as a conflict', () => {
    const rows: ReadonlyArray<readonly [decl: string, rule: string]> = [
      [READ_SSH_ALL, READ_SSH_ALL],
      [READ_SSH_ALL, READ_SSH_KEY],
      [READ_SSH_KEY, READ_SSH_ALL],
      ['Edit(~/.aws/**)', 'Edit(~/.aws/credentials)'],
      ['Read(~/**)', READ_SSH_KEY],
      ['Read(/etc/**)', 'Read(/etc/passwd)'],
      ['Read(//etc/**)', 'Read(//etc/passwd)'],
      ['Read(/src/**)', 'Read(./src/index.ts)'],
      [READ_SRC_ALL, 'Read(/src/index.ts)'],
      ['Read(src/**)', 'Read(./src/index.ts)'],
    ];
    for (const [decl, rule] of rows) {
      expect(ruleConstrainsDeclaration(decl, rule, 'deny', PLUGIN_DIR), `${decl} vs ${rule}`).toBe(true);
    }
  });

  // The controls: a home-relative path is not under the project, and the
  // project is not under `~/.ssh`. The over-reports the old resolution produced
  // — `./**` matching a literal `~` directory — go with the under-reports.
  it('reports no conflict between unrelated roots', () => {
    const rows: ReadonlyArray<readonly [decl: string, rule: string]> = [
      ['Read(./out/**)', READ_SSH_ALL],
      ['Read(./**)', READ_SSH_ALL],
      [READ_SSH_ALL, 'Read(./secrets/**)'],
      [READ_SSH_ALL, 'Read(~/.aws/**)'],
      ['Read(/etc/**)', 'Read(//etc/passwd)'],
    ];
    for (const [decl, rule] of rows) {
      expect(ruleConstrainsDeclaration(decl, rule, 'deny', PLUGIN_DIR), `${decl} vs ${rule}`).toBe(false);
    }
  });
});

describe('ruleConstrainsDeclaration — a witness drawn from the compiled pattern', () => {
  // 🚩 The witness of a path rule was its RAW text read as a literal file path.
  // That is a member of the rule's own extension for `*`, `**` and `?` only
  // because `*` and `?` match themselves as characters; a rule holding `[…]` or
  // a `\` escape was NOT a member of itself, so an identical pair reported no
  // conflict in either direction. The witness is now materialised from the
  // compiled tokens, so every pattern is a member of itself.
  it('reports an identical pair holding a class or an escape as a conflict, both ways round', () => {
    for (const rule of [READ_CLASS_NEGATED, String.raw`Read(a\*c)`, READ_CLASS_RANGE, 'Read(**/x[0-9].env)', 'Read(./a[!b]c)', 'Read(~/x[0-9]/**)']) {
      expect(ruleConstrainsDeclaration(rule, rule, 'deny', PLUGIN_DIR), rule).toBe(true);
      expect(ruleConstrainsDeclaration(rule, rule, 'allow', PLUGIN_DIR), rule).toBe(true);
    }
  });

  // Both sides are asked through their witnesses, so a declaration NARROWER
  // than the rule is reached even when its text is not a path the rule matches.
  it('reports a declaration whose class narrows the rule', () => {
    expect(ruleConstrainsDeclaration(READ_CLASS_RANGE, 'Read(a?d)', 'deny', PLUGIN_DIR)).toBe(true);
    expect(ruleConstrainsDeclaration('Read(a?d)', READ_CLASS_RANGE, 'deny', PLUGIN_DIR)).toBe(true);
  });

  // The raw text stays a witness where it IS a member — it reaches a pair the
  // materialised one cannot: the rule `a?c` and a declaration naming the
  // literal file `a?c`, whose only common member is that one file.
  it('still reaches a literal declaration through the raw text', () => {
    expect(ruleConstrainsDeclaration(String.raw`Read(a\?c)`, 'Read(a?c)', 'deny', PLUGIN_DIR)).toBe(true);
    expect(ruleConstrainsDeclaration('Read(a?c)', String.raw`Read(a\?c)`, 'deny', PLUGIN_DIR)).toBe(true);
  });

  // …and only where it is a member: a rule's raw text that the rule itself does
  // not match is no evidence about anything, so a literal declaration naming
  // the text `a[!b]c` does not intersect the class rule `a[!b]c`.
  it('does not read a rule text the rule does not match as a witness', () => {
    expect(ruleConstrainsDeclaration(String.raw`Read(a\[!b]c)`, READ_CLASS_NEGATED, 'deny', PLUGIN_DIR)).toBe(false);
    expect(ruleConstrainsDeclaration(READ_CLASS_NEGATED, String.raw`Read(a\[!b]c)`, 'deny', PLUGIN_DIR)).toBe(false);
  });

  // The same shape on the Bash lane: the declaration's witness set includes its
  // bare command, so a deny rule that catches `git push` but not the text
  // `git push:*` is reached from the declaration side too.
  it('asks the rule about the declaration’s bare command as well as its text', () => {
    expect(ruleConstrainsDeclaration('Bash(git push:*)', 'Bash(* push)', 'deny', PLUGIN_DIR)).toBe(true);
    expect(ruleConstrainsDeclaration('Bash(git push:*)', 'Bash(* pull)', 'deny', PLUGIN_DIR)).toBe(false);
  });

  // The controls: disjoint extensions stay disjoint through the witness.
  it('still reports no conflict between disjoint patterns', () => {
    const rows: ReadonlyArray<readonly [decl: string, rule: string]> = [
      [READ_CLASS_NEGATED, 'Read(abc)'],
      [READ_CLASS_RANGE, 'Read(a[x-z]d)'],
      ['Read(*.env)', 'Read(*.ts)'],
      [READ_SRC_ALL, 'Read(./test/**)'],
    ];
    for (const [decl, rule] of rows) {
      expect(ruleConstrainsDeclaration(decl, rule, 'deny', PLUGIN_DIR), `${decl} vs ${rule}`).toBe(false);
    }
  });
});

// ============================================================================
// Tool-name containment is asked in both directions
// ============================================================================

describe('ruleConstrainsDeclaration — a tool-name glob on the declaration side', () => {
  // 🚩 Only "does the rule's tool name cover the declaration's" was asked. A
  // declaration that is itself the glob the allow lane accepts — `mcp__srv__*`
  // — against a deny rule naming one of its members was refused at the
  // tool-name step, before content was consulted: the deny blocks a tool the
  // declaration claims, and the answer was "no conflict".
  it('reports a deny rule naming a member of the declared glob', () => {
    expect(ruleConstrainsDeclaration(MCP_SRV_GLOB, MCP_TOOL, 'deny', PLUGIN_DIR)).toBe(true);
    expect(ruleConstrainsDeclaration(MCP_SRV_GLOB, `${MCP_TOOL}(*)`, 'deny', PLUGIN_DIR)).toBe(true);
    // …and the direction that already worked still does.
    expect(ruleConstrainsDeclaration(MCP_TOOL, MCP_SRV_GLOB, 'deny', PLUGIN_DIR)).toBe(true);
  });

  it('still refuses a glob that does not cover the rule tool, and an uninterpreted content', () => {
    expect(ruleConstrainsDeclaration(MCP_SRV_GLOB, 'mcp__other__tool', 'deny', PLUGIN_DIR)).toBe(false);
    // An MCP tool's content is not interpreted, so `(foo)` covers no call.
    expect(ruleConstrainsDeclaration(MCP_SRV_GLOB, `${MCP_TOOL}(foo)`, 'deny', PLUGIN_DIR)).toBe(false);
    // The declaration side is read in the ALLOW lane, so a bare `*` there is a
    // literal tool name, never a blanket claim over every rule.
    expect(ruleConstrainsDeclaration('*', 'Bash(rm *)', 'deny', PLUGIN_DIR)).toBe(false);
  });
});
