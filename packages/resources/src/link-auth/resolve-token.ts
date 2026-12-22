/**
 * Token resolution — ordered, first-non-empty-wins.
 *
 * Iterates a provider's `token` source list and returns the first source that
 * yields a non-empty value. Two source shapes:
 *   - `{ env: "NAME" }`                — read from process env (no trimming)
 *   - `{ command: argv }`              — run a command, return trimmed stdout
 *   - `{ command: "gh auth token" }`   — convenience: whitespace-tokenized into
 *     argv. **Not** passed through a shell — operators (`|`, `&&`, `$(...)`)
 *     become literal argv elements, per the design's §6.1 sharp-edge note.
 *
 * Command sources can be disabled at runtime by setting
 * `VAT_LINKAUTH_ALLOW_COMMAND` to any false spelling (`0`, `false`, `no`,
 * `off`, case- and whitespace-insensitive), or by passing `allowCommand: false`
 * in deps. Useful in security-sensitive environments where arbitrary command
 * execution is undesirable. A value the parser does not recognise also
 * disables them — see `readAllowCommandFlag`.
 *
 * Returns `undefined` if every source fails or yields an empty/whitespace
 * value — the caller's `resolveAuthenticatedUrl` translates that to the
 * `unverified` outcome (surfaced as `LINK_AUTH_UNVERIFIED` by the validator).
 *
 * Per the linkAuth design §4 (token vocabulary) and §6.1 (command execution,
 * `safeExecSync`-backed, `shell: false`).
 */

import { parseEnvBoolean } from '@vibe-agent-toolkit/utils';
import { envSnapshot, readEnv, readOperatorEnv } from '@vibe-agent-toolkit/utils/io';
import { safeExecResult } from '@vibe-agent-toolkit/utils/process';

export type TokenSource = { readonly env: string } | { readonly command: string | readonly string[] };

export interface TokenResolutionDeps {
  /**
   * Environment lookup map, looked up by exact own name on every platform.
   * Absent, the process's environment is read, where Windows finds a name in
   * any casing. Injectable so a caller need not depend on ambient state.
   */
  readonly env: Record<string, string | undefined>;

  /**
   * Command runner. Defaults to `safeExecResult`-wrapped invocation. Injectable
   * for tests. Receives argv; returns `success` + `stdout`. Should NOT throw
   * for normal exec failures (return `success: false` instead). Throws are
   * propagated by `resolveToken` — they indicate operator-level bugs.
   */
  readonly runCommand: (argv: readonly string[]) => { success: boolean; stdout: string };

  /**
   * Whether `{ command: ... }` sources are allowed. Defaults to reading
   * `VAT_LINKAUTH_ALLOW_COMMAND` from the injected `env` map when there is one
   * (never the ambient environment beside it), so a caller supplying a curated
   * `deps.env` can control the flag without touching real process state. Set to `false` (or set
   * `VAT_LINKAUTH_ALLOW_COMMAND` to any false spelling — `0`, `false`, `no`,
   * `off`) to skip all command sources and rely solely on env-var sources —
   * useful in locked-down CI or security reviews. An explicit value here always
   * wins over the env var.
   */
  readonly allowCommand: boolean;
}

/**
 * Return a copy of the given env with all `GIT_*` keys removed. Case-insensitive
 * on the key so Windows env vars (which are case-insensitive at the OS level,
 * though `process.env` preserves original case) can't sneak through as e.g.
 * `Git_Dir`.
 *
 * Exported for unit testing and for callers assembling their own `runCommand`
 * who want the exact same scrub `defaultRunCommand` applies.
 *
 * Rationale: `vat resources validate` is often invoked from git pre-commit
 * hooks, which pre-set `GIT_DIR` / `GIT_WORK_TREE` / `GIT_INDEX_FILE`. These
 * poison any nested tool that shells out to git, notably `gh auth token`.
 */
export function scrubGitEnv(source: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(
    Object.entries(source).filter(([k]) => !k.toUpperCase().startsWith('GIT_')),
  ) as NodeJS.ProcessEnv;
}

/**
 * Default `runCommand` implementation — exported so callers that want to
 * memoize per-validate-run can wrap it without duplicating the spawn logic.
 * Forwards to `safeExecResult` (no shell, argv-based), with `GIT_*` vars
 * stripped from the child env — see {@link scrubGitEnv}.
 */
export const defaultRunCommand: TokenResolutionDeps['runCommand'] = (argv) => {
  if (argv.length === 0) return { success: false, stdout: '' };
  const [bin, ...args] = argv;
  if (bin === undefined) return { success: false, stdout: '' };
  const result = safeExecResult(bin, [...args], {
    encoding: 'utf8',
    env: scrubGitEnv(envSnapshot()),
    // The operator chose this argv; VAT neither composed it nor knows whether it
    // means a path or the ambient repository, so the usual "say which you mean"
    // refusal has nobody to ask. `git credential fill` and friends are ordinary
    // things to configure here. The env is already handled above, and more
    // strictly than runGit would: every GIT_* key, case-insensitively.
    allowGit: true,
  });
  // Not a file read: these bytes are the stdout of the credential helper spawned
  // three lines up, and its encoding is that program's contract, not a property
  // of any file. `safeExecResult` was already asked for `encoding: 'utf8'`, so
  // this branch only runs when it handed back a Buffer anyway.
  // eslint-disable-next-line local/no-raw-text-decode -- subprocess stdout; producer is the credential helper spawned above
  const stdout = typeof result.stdout === 'string' ? result.stdout : result.stdout.toString('utf8');
  return { success: result.success, stdout };
};

/**
 * Resolve a token from an ordered list of sources.
 *
 * @returns the first non-empty value, or `undefined` if every source failed.
 * @throws whatever the injected `runCommand` throws (operator-level bug; not
 *   swallowed). Standard `safeExecResult` does not throw under normal use.
 */
export function resolveToken(
  sources: readonly TokenSource[],
  deps?: Partial<TokenResolutionDeps>,
): string | undefined {
  const env = tokenEnvOf(deps?.env);
  const runCommand = deps?.runCommand ?? defaultRunCommand;
  const allowCommand = deps?.allowCommand ?? readAllowCommandFlag(env.allowCommandFlag());

  for (const source of sources) {
    if (!allowCommand && 'command' in source) continue;
    const value = tryResolveSource(source, env.token, runCommand);
    if (value !== undefined && value.length > 0) return value;
  }
  return undefined;
}

/** Where a resolution reads its variables from. */
interface TokenEnv {
  /** The variable a token source names. */
  readonly token: (name: string) => string | undefined;
  /** The raw `VAT_LINKAUTH_ALLOW_COMMAND` value. */
  readonly allowCommandFlag: () => string | undefined;
}

/**
 * The injected map, or the process's environment when there is none. The process's is read name by
 * name, never through a copy: a copy is a plain object and loses Windows' any-casing lookup.
 */
function tokenEnvOf(injected: TokenResolutionDeps['env'] | undefined): TokenEnv {
  if (injected === undefined) {
    return {
      token: (name) => readOperatorEnv(name, 'linkAuthToken'),
      allowCommandFlag: () => readEnv('VAT_LINKAUTH_ALLOW_COMMAND'),
    };
  }
  return {
    // An own property only: `__proto__` must not answer `Object.prototype`.
    token: (name) => (Object.hasOwn(injected, name) ? injected[name] : undefined),
    allowCommandFlag: () => injected['VAT_LINKAUTH_ALLOW_COMMAND'],
  };
}

/**
 * Decide whether `{ command: … }` sources may spawn, from the raw
 * `VAT_LINKAUTH_ALLOW_COMMAND` value.
 *
 * 🚨 **Unset and unreadable are different answers.** Unset means the operator
 * never spoke, so the shipped default stands and commands run. A value we
 * cannot parse means the operator *did* speak and we failed to understand
 * them — and since the only reason to touch this variable is to turn command
 * execution off, the safe reading of an unintelligible value is "off".
 *
 * This replaced `raw !== '0'`, under which `VAT_LINKAUTH_ALLOW_COMMAND=false`
 * still spawned subprocesses. Empty string is deliberately in the "off" bucket
 * rather than the "unset" one: `--flag "$UNSET_VAR"` producing `''` is an
 * operator error either way, and the cheap failure is a `LINK_AUTH_UNVERIFIED`
 * finding, not a subprocess the operator thought they had forbidden.
 */
function readAllowCommandFlag(raw: string | undefined): boolean {
  if (raw === undefined) return true;
  return parseEnvBoolean(raw) ?? false;
}

function tryResolveSource(
  source: TokenSource,
  readToken: TokenEnv['token'],
  runCommand: TokenResolutionDeps['runCommand'],
): string | undefined {
  if ('env' in source) return readToken(source.env);

  const argv = toArgv(source.command);
  if (argv.length === 0) return undefined;

  const result = runCommand(argv);
  if (!result.success) return undefined;
  const trimmed = result.stdout.trim();
  return trimmed.length === 0 ? undefined : trimmed;
}

function toArgv(command: string | readonly string[]): readonly string[] {
  if (Array.isArray(command)) return command;
  // Whitespace-tokenize the string form. Empty segments (from multiple spaces)
  // are filtered. Shell operators ('|', '&&', etc.) become literal argv, NOT
  // pipes — see design §6.1.
  return (command as string).split(/\s+/).filter((s) => s.length > 0);
}
