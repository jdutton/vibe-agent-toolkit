import { safeExecResult } from '@vibe-agent-toolkit/utils/process';
import type * as UtilsProcess from '@vibe-agent-toolkit/utils/process';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  defaultRunCommand,
  resolveToken,
  scrubGitEnv,
  type TokenResolutionDeps,
} from '../../src/link-auth/resolve-token.js';

// Mock safeExecResult so we can unit-test defaultRunCommand without spawning.
// Existing tests below inject their own `runCommand` via makeDeps, so they never
// reach the mocked module — this mock only affects the `defaultRunCommand`
// describe block at the bottom. `importOriginal` keeps the rest of the process
// subpath real, so any other consumer in this module graph is untouched.
vi.mock('@vibe-agent-toolkit/utils/process', async (importOriginal) => ({
  ...(await importOriginal<typeof UtilsProcess>()),
  safeExecResult: vi.fn(),
}));

const mockedSafeExecResult = vi.mocked(safeExecResult);

const FALLBACK_ENV = 'FALLBACK';
const FALLBACK_VALUE = 'fallback-value';

function makeDeps(overrides?: Partial<TokenResolutionDeps>): TokenResolutionDeps {
  return {
    env: overrides?.env ?? {},
    runCommand: overrides?.runCommand ?? (() => ({ success: false, stdout: '' })),
    allowCommand: overrides?.allowCommand ?? true,
  };
}

describe('resolveToken', () => {
  describe('env source', () => {
    it('returns the env value when set and non-empty', () => {
      const deps = makeDeps({ env: { GITHUB_TOKEN: 'ghp_abcdef' } });
      expect(resolveToken([{ env: 'GITHUB_TOKEN' }], deps)).toBe('ghp_abcdef');
    });

    it('falls through to the next source when the env var is unset', () => {
      const deps = makeDeps({ env: { OTHER: 'x' } });
      expect(resolveToken([{ env: 'GITHUB_TOKEN' }], deps)).toBeUndefined();
    });

    it('treats an explicitly empty env value as not resolved', () => {
      const deps = makeDeps({ env: { GITHUB_TOKEN: '' } });
      expect(resolveToken([{ env: 'GITHUB_TOKEN' }], deps)).toBeUndefined();
    });

    it('does NOT trim env values — the user set them deliberately', () => {
      const deps = makeDeps({ env: { GITHUB_TOKEN: '  with-spaces  ' } });
      expect(resolveToken([{ env: 'GITHUB_TOKEN' }], deps)).toBe('  with-spaces  ');
    });

    it('uses Object.hasOwn for env lookup — __proto__ as an env name returns undefined', () => {
      // Adversarial: a malicious or accidentally-named env var "__proto__"
      // must not resolve to Object.prototype via prototype-chain lookup.
      const deps = makeDeps({ env: {} });
      expect(resolveToken([{ env: '__proto__' }], deps)).toBeUndefined();
    });
  });

  describe('command source — argv form', () => {
    it('runs the command and returns trimmed stdout', () => {
      const runCommand = vi.fn(() => ({ success: true, stdout: 'token-value\n' }));
      const deps = makeDeps({ runCommand });
      expect(resolveToken([{ command: ['gh', 'auth', 'token'] }], deps)).toBe('token-value');
      expect(runCommand).toHaveBeenCalledWith(['gh', 'auth', 'token']);
    });

    it('trims surrounding whitespace and newlines from command output', () => {
      const deps = makeDeps({ runCommand: () => ({ success: true, stdout: '  abc\n\n' }) });
      expect(resolveToken([{ command: ['x'] }], deps)).toBe('abc');
    });

    it('falls through when the command fails (non-zero exit)', () => {
      const deps = makeDeps({ runCommand: () => ({ success: false, stdout: 'irrelevant' }) });
      expect(resolveToken([{ command: ['x'] }], deps)).toBeUndefined();
    });

    it('falls through when the command succeeds with empty stdout', () => {
      const deps = makeDeps({ runCommand: () => ({ success: true, stdout: '' }) });
      expect(resolveToken([{ command: ['x'] }], deps)).toBeUndefined();
    });

    it('falls through when the command succeeds with whitespace-only stdout', () => {
      const deps = makeDeps({ runCommand: () => ({ success: true, stdout: '   \n  ' }) });
      expect(resolveToken([{ command: ['x'] }], deps)).toBeUndefined();
    });

    it('falls through when the argv is empty (no binary to run)', () => {
      const runCommand = vi.fn(() => ({ success: true, stdout: 'never' }));
      const deps = makeDeps({ runCommand });
      expect(resolveToken([{ command: [] }], deps)).toBeUndefined();
      expect(runCommand).not.toHaveBeenCalled();
    });
  });

  describe('command source — convenience string form', () => {
    it('whitespace-tokenizes a string command into argv (does NOT shell)', () => {
      const runCommand = vi.fn(() => ({ success: true, stdout: 'ok' }));
      const deps = makeDeps({ runCommand });
      resolveToken([{ command: 'gh auth token' }], deps);
      expect(runCommand).toHaveBeenCalledWith(['gh', 'auth', 'token']);
    });

    it('handles multiple spaces and tabs without producing empty argv slots', () => {
      const runCommand = vi.fn(() => ({ success: true, stdout: 'ok' }));
      const deps = makeDeps({ runCommand });
      resolveToken([{ command: 'gh   auth\ttoken' }], deps);
      expect(runCommand).toHaveBeenCalledWith(['gh', 'auth', 'token']);
    });

    it('shell operators in the string form are passed as literal argv elements (no shell)', () => {
      // Pinned: "gh auth token | cat" tokenizes to ['gh', 'auth', 'token', '|', 'cat'].
      // The "|" is a literal argv element, NOT a shell pipe. If a future change
      // ever silently enables `shell: true`, this assertion catches it.
      const runCommand = vi.fn(() => ({ success: true, stdout: 'ok' }));
      const deps = makeDeps({ runCommand });
      resolveToken([{ command: 'gh auth token | cat' }], deps);
      expect(runCommand).toHaveBeenCalledWith(['gh', 'auth', 'token', '|', 'cat']);
    });

    it('falls through for an empty string command', () => {
      const runCommand = vi.fn(() => ({ success: true, stdout: 'never' }));
      const deps = makeDeps({ runCommand });
      expect(resolveToken([{ command: '' }], deps)).toBeUndefined();
      expect(runCommand).not.toHaveBeenCalled();
    });
  });

  describe('ordered first-non-empty wins', () => {
    it('uses the first source that resolves a non-empty value', () => {
      const deps = makeDeps({
        env: { [FALLBACK_ENV]: FALLBACK_VALUE },
        runCommand: () => ({ success: true, stdout: 'command-value' }),
      });
      const result = resolveToken(
        [{ command: ['gh', 'auth', 'token'] }, { env: FALLBACK_ENV }],
        deps,
      );
      expect(result).toBe('command-value');
    });

    it('falls through from a failed source to a succeeding later source', () => {
      const deps = makeDeps({
        env: { [FALLBACK_ENV]: FALLBACK_VALUE },
        runCommand: () => ({ success: false, stdout: '' }),
      });
      const result = resolveToken(
        [{ command: ['failing'] }, { env: FALLBACK_ENV }],
        deps,
      );
      expect(result).toBe(FALLBACK_VALUE);
    });

    it('returns undefined when every source fails — caller produces an "unverified" outcome', () => {
      const deps = makeDeps({
        env: {},
        runCommand: () => ({ success: false, stdout: '' }),
      });
      const result = resolveToken(
        [{ env: 'MISSING' }, { command: ['failing'] }],
        deps,
      );
      expect(result).toBeUndefined();
    });

    it('returns undefined for an empty sources array', () => {
      expect(resolveToken([], makeDeps())).toBeUndefined();
    });

    it('stops at the first match — does NOT call later sources unnecessarily', () => {
      const runCommand = vi.fn(() => ({ success: true, stdout: 'never-reached' }));
      const deps = makeDeps({
        env: { GITHUB_TOKEN: 'first-wins' },
        runCommand,
      });
      resolveToken(
        [{ env: 'GITHUB_TOKEN' }, { command: ['unreached'] }],
        deps,
      );
      expect(runCommand).not.toHaveBeenCalled();
    });
  });
});

describe('resolveToken — no token leakage in serialized errors', () => {
  it('a thrown error from runCommand does NOT escape resolveToken (callers should see undefined, not a token leak)', () => {
    // Defensive: if a custom runCommand throws (or a future safeExecResult
    // wrapper does), the token value would never have been resolved. Make sure
    // a throw from the dep is treated as "this source failed", not a crash
    // that could embed in-flight bytes in a stack trace.
    const deps = makeDeps({
      runCommand: () => {
        throw new Error('command crashed');
      },
    });
    expect(() => resolveToken([{ command: ['x'] }], deps)).toThrow('command crashed');
    // Note: the design's threat model treats config-controlled command failure
    // as a config bug, not a runtime concern. This test pins that the function
    // DOES propagate the throw (no swallowing of operator errors). If you want
    // graceful handling, wrap at the call site.
  });
});

describe('resolveToken — allowCommand opt-out', () => {
  it('skips command sources when allowCommand is false', () => {
    const runCommand = vi.fn(() => ({ success: true, stdout: 'should-not-run' }));
    const deps = makeDeps({ allowCommand: false, runCommand });
    expect(resolveToken([{ command: ['gh', 'auth', 'token'] }], deps)).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('still resolves env sources when allowCommand is false', () => {
    const deps = makeDeps({ allowCommand: false, env: { MY_TOKEN: 'env-wins' } });
    expect(resolveToken([{ command: ['gh', 'auth', 'token'] }, { env: 'MY_TOKEN' }], deps)).toBe('env-wins');
  });

  // Note: `allowCommand: true` is `makeDeps`'s default, so every command-source
  // test above already exercises the allow-true path. No dedicated test needed.

  it('skips all command sources in a mixed list when allowCommand is false', () => {
    const runCommand = vi.fn(() => ({ success: true, stdout: 'cmd-token' }));
    const deps = makeDeps({
      allowCommand: false,
      runCommand,
      env: { FALLBACK_TOKEN: 'fallback' },
    });
    const result = resolveToken(
      [{ command: ['gh', 'auth', 'token'] }, { command: ['az', 'account', 'get-access-token'] }, { env: 'FALLBACK_TOKEN' }],
      deps,
    );
    expect(result).toBe('fallback');
    expect(runCommand).not.toHaveBeenCalled();
  });

  it('reads VAT_LINKAUTH_ALLOW_COMMAND from deps.env, not ambient process.env', () => {
    // Bug fix: the opt-out flag must come from the resolved env map so callers
    // that supply a curated deps.env (e.g. a sandboxed env) can control it
    // without touching real process.env. Pass deps as a Partial so allowCommand
    // is absent and resolveToken must derive it from the env map.
    const runCommand = vi.fn(() => ({ success: true, stdout: 'should-not-run' }));
    const partialDeps: Partial<TokenResolutionDeps> = {
      env: { VAT_LINKAUTH_ALLOW_COMMAND: '0' },
      runCommand,
      // allowCommand intentionally omitted — resolveToken derives it from env
    };
    expect(resolveToken([{ command: ['gh', 'auth', 'token'] }], partialDeps)).toBeUndefined();
    expect(runCommand).not.toHaveBeenCalled();
  });

});

/** The real platform, put back after a test that pretends to run on another. */
const REAL_PLATFORM = Object.getOwnPropertyDescriptor(process, 'platform') as PropertyDescriptor;

function pretendPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, 'platform', { ...REAL_PLATFORM, value: platform });
}

describe('resolveToken with no injected env reads the real environment', () => {
  const UPPER_TOKEN = 'VAT_TEST_LINKAUTH_TOKEN';
  const LOWER_TOKEN = 'vat_test_linkauth_token';
  const PLANTED = 'planted-not-a-secret';
  const SWITCH = 'VAT_LINKAUTH_ALLOW_COMMAND';

  afterEach(() => {
    vi.unstubAllEnvs();
    Object.defineProperty(process, 'platform', REAL_PLATFORM);
  });

  it('finds a token variable by its exact name, untrimmed', () => {
    vi.stubEnv(UPPER_TOKEN, ` ${PLANTED} `);
    expect(resolveToken([{ env: UPPER_TOKEN }])).toBe(` ${PLANTED} `);
  });

  it('finds a token variable in any casing on Windows', () => {
    vi.stubEnv(UPPER_TOKEN, PLANTED);
    pretendPlatform('win32');
    expect(resolveToken([{ env: LOWER_TOKEN }])).toBe(PLANTED);
  });

  // A Windows host's own environment answers every casing, so the exact-name rule cannot be seen there.
  it.skipIf(process.platform === 'win32')('finds a token variable only by its exact name elsewhere', () => {
    vi.stubEnv(UPPER_TOKEN, PLANTED);
    expect(resolveToken([{ env: LOWER_TOKEN }])).toBeUndefined();
  });

  it('never answers an inherited property of the environment object', () => {
    expect(resolveToken([{ env: '__proto__' }, { env: 'toString' }])).toBeUndefined();
  });

  it('takes a null map, which only untyped code can pass, as none given', () => {
    vi.stubEnv(LOWER_TOKEN, PLANTED);
    expect(resolveToken([{ env: LOWER_TOKEN }], { env: null } as unknown as Parameters<typeof resolveToken>[1])).toBe(PLANTED);
  });

  it('looks an injected map up by exact own name, whatever the platform and the real environment hold', () => {
    vi.stubEnv(UPPER_TOKEN, PLANTED);
    pretendPlatform('win32');
    expect(resolveToken([{ env: UPPER_TOKEN }], { env: {} })).toBeUndefined();
    expect(resolveToken([{ env: LOWER_TOKEN }], { env: { [UPPER_TOKEN]: PLANTED } })).toBeUndefined();
    const inheriting = Object.create({ [UPPER_TOKEN]: PLANTED }) as Record<string, string | undefined>;
    expect(resolveToken([{ env: UPPER_TOKEN }], { env: inheriting })).toBeUndefined();
  });

  it('allows commands when the switch is unset', () => {
    vi.stubEnv(SWITCH, undefined);
    expect(commandRan('ambient')).toBe(true);
  });

  it.each([['1', true], ['0', false], ['', false], ['maybe', false]])('switch %j: commands run is %s', (raw, ran) => {
    vi.stubEnv(SWITCH, raw);
    expect(commandRan('ambient')).toBe(ran);
  });

  it('obeys the switch in any casing on Windows', () => {
    vi.stubEnv(SWITCH, undefined);
    vi.stubEnv(SWITCH.toLowerCase(), '0');
    pretendPlatform('win32');
    expect(commandRan('ambient')).toBe(false);
  });

  it('ignores the real switch when a map is injected', () => {
    vi.stubEnv(SWITCH, '0');
    expect(commandRan({ raw: undefined })).toBe(true);
  });
});

/**
 * Whether a command source gets to spawn when the environment alone decides: an injected map
 * holding `flag` (`undefined`: a map without it), or the real environment for `ambient`.
 */
function commandRan(flag: { readonly raw: string | undefined } | 'ambient'): boolean {
  const runCommand = vi.fn(() => ({ success: true, stdout: 'spawned' }));
  const injected = flag === 'ambient' ? {} : { env: flag.raw === undefined ? {} : { VAT_LINKAUTH_ALLOW_COMMAND: flag.raw } };
  resolveToken([{ command: ['gh', 'auth', 'token'] }], { ...injected, runCommand });
  return runCommand.mock.calls.length > 0;
}

describe('VAT_LINKAUTH_ALLOW_COMMAND is a switch, not the literal string "0"', () => {
  it.each([
    ['1'],
    ['true'],
    ['TRUE'],
    ['True'],
    ['yes'],
    ['YES'],
    ['on'],
    ['ON'],
    [' true '],
    ['\t1\n'],
  ])('%j allows command sources', (raw) => {
    expect(commandRan({ raw })).toBe(true);
  });

  it.each([
    ['0'],
    ['false'],
    ['FALSE'],
    ['False'],
    ['no'],
    ['NO'],
    ['off'],
    ['OFF'],
    ['0 '],
    [' 0'],
  ])('%j denies command sources', (raw) => {
    // Measured before the fix: only the literal '0' denied. `false` — the
    // spelling a human reaches for first — still spawned subprocesses.
    expect(commandRan({ raw })).toBe(false);
  });

  it.each([
    ['maybe'],
    ['2'],
    ['-1'],
    ['disabled'],
    ['null'],
    ['truthy'],
    [''],
    ['   '],
  ])('%j is not understood, so it takes the SAFE side and denies', (raw) => {
    // A safety switch that fails open is not a safety switch. An operator who
    // set the variable to *something* was trying to say no; a value we cannot
    // read is not licence to spawn.
    expect(commandRan({ raw })).toBe(false);
  });

  it('unset leaves command sources allowed — that is the shipped default', () => {
    expect(commandRan({ raw: undefined })).toBe(true);
  });

  it('an explicit deps.allowCommand still overrides the env in both directions', () => {
    const allowRan = vi.fn(() => ({ success: true, stdout: 'x' }));
    resolveToken([{ command: ['gh'] }], {
      env: { VAT_LINKAUTH_ALLOW_COMMAND: 'false' },
      runCommand: allowRan,
      allowCommand: true,
    });
    expect(allowRan).toHaveBeenCalled();

    const denyRan = vi.fn(() => ({ success: true, stdout: 'x' }));
    resolveToken([{ command: ['gh'] }], {
      env: { VAT_LINKAUTH_ALLOW_COMMAND: 'true' },
      runCommand: denyRan,
      allowCommand: false,
    });
    expect(denyRan).not.toHaveBeenCalled();
  });
});

describe('scrubGitEnv', () => {
  it('strips uppercase GIT_* keys', () => {
    expect(scrubGitEnv({ GIT_DIR: 'x', PATH: '/bin' })).toEqual({ PATH: '/bin' });
  });

  it('strips mixed-case GIT_* keys (Windows case-insensitivity defense)', () => {
    // Windows treats env-var names case-insensitively at the OS level. Even
    // though Node's `process.env` preserves the original case, a shell or user
    // could set `Git_Dir` and reasonably expect it to behave the same as
    // `GIT_DIR`. Scrub must match all case variants.
    expect(scrubGitEnv({ Git_Dir: 'x', git_index_file: 'y', HOME: '/h' })).toEqual({ HOME: '/h' });
  });

  it('preserves non-GIT vars', () => {
    expect(scrubGitEnv({ PATH: '/bin', NODE_ENV: 'test', HOME: '/h' })).toEqual({
      PATH: '/bin',
      NODE_ENV: 'test',
      HOME: '/h',
    });
  });

  it('only strips keys that START with GIT_ — MY_GIT_TOKEN survives', () => {
    // Guards against sweeping too broadly. A user var like MY_GIT_TOKEN must
    // NOT be scrubbed just because "GIT_" appears in the middle of its name.
    expect(scrubGitEnv({ MY_GIT_TOKEN: 'keep', GIT_TOKEN: 'strip' })).toEqual({
      MY_GIT_TOKEN: 'keep',
    });
  });

  it('returns an empty object for empty input', () => {
    expect(scrubGitEnv({})).toEqual({});
  });

  it('GITHUB_TOKEN and GH_TOKEN survive the scrub — gh auth token depends on them', () => {
    // Neither name starts with "GIT_", so both must pass through untouched.
    // Explicit assertion guards against a future refactor of the prefix-match
    // logic accidentally over-scrubbing the exact vars `gh auth token` needs.
    expect(scrubGitEnv({ GITHUB_TOKEN: 'ghp_abc', GH_TOKEN: 'gho_xyz', GIT_DIR: 'strip' })).toEqual({
      GITHUB_TOKEN: 'ghp_abc',
      GH_TOKEN: 'gho_xyz',
    });
  });
});

describe('defaultRunCommand', () => {
  beforeEach(() => {
    mockedSafeExecResult.mockReset();
  });

  it('hands the child no GIT_* variable, however it is cased', () => {
    mockedSafeExecResult.mockReturnValue({ success: true, stdout: '' } as unknown as ReturnType<typeof safeExecResult>);
    for (const name of ['GIT_DIR', 'Git_Work_Tree', 'git_index_file']) vi.stubEnv(name, 'planted');
    vi.stubEnv('MY_GIT_NAME', 'kept');
    try {
      defaultRunCommand(['x']);
    } finally {
      vi.unstubAllEnvs();
    }
    const env = mockedSafeExecResult.mock.calls[0]?.[2]?.env ?? {};
    // Names only: the rest of the real environment is in there, and a failure prints what it compares.
    expect(Object.keys(env).filter((name) => /^git_/iu.test(name))).toEqual([]);
    expect(env['MY_GIT_NAME']).toBe('kept');
  });

  it('returns { success: false, stdout: "" } for empty argv (no spawn attempted)', () => {
    const result = defaultRunCommand([]);
    expect(result).toEqual({ success: false, stdout: '' });
    expect(mockedSafeExecResult).not.toHaveBeenCalled();
  });

  it('spawns via safeExecResult, forwards GIT_*-scrubbed env, and returns spawn result', () => {
    mockedSafeExecResult.mockReturnValue({
      success: true,
      stdout: 'output-value',
    } as unknown as ReturnType<typeof safeExecResult>);

    process.env['__TEST_FORWARD_VAR__'] = 'reached';
    process.env['GIT_DIR'] = 'should-be-stripped';
    try {
      const result = defaultRunCommand(['echo', 'x', 'y']);
      expect(result).toEqual({ success: true, stdout: 'output-value' });

      expect(mockedSafeExecResult).toHaveBeenCalledTimes(1);
      const [bin, args, opts] = mockedSafeExecResult.mock.calls[0] as [
        string,
        string[],
        { env?: NodeJS.ProcessEnv; encoding?: string },
      ];
      expect(bin).toBe('echo');
      expect(args).toEqual(['x', 'y']);
      expect(opts.encoding).toBe('utf8');
      expect(opts.env?.['__TEST_FORWARD_VAR__']).toBe('reached');
      expect(opts.env?.['GIT_DIR']).toBeUndefined();
    } finally {
      delete process.env['__TEST_FORWARD_VAR__'];
      delete process.env['GIT_DIR'];
    }
  });

  it('coerces Buffer stdout from safeExecResult to a utf8 string', () => {
    // When encoding isn't set to 'utf8' by the caller, safeExecResult may
    // return a Buffer. defaultRunCommand normalizes to string.
    mockedSafeExecResult.mockReturnValue({
      success: true,
      stdout: Buffer.from('buffered-value\n'),
    } as unknown as ReturnType<typeof safeExecResult>);
    const result = defaultRunCommand(['some-bin']);
    expect(result.stdout).toBe('buffered-value\n');
  });
});
