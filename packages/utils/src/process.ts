/**
 * @vibe-agent-toolkit/utils/process
 *
 * Narrow subpath export for process/command-execution primitives: sync exec,
 * stdio blocking, hardened async spawn, and Windows `.cmd`/`.bat`/`.ps1` shell
 * invocation. Import this entry point when you need cross-platform spawn
 * helpers without pulling in the linkAuth, git, skill-testing, or
 * macro-expansion machinery from the full `"."` barrel.
 */

export {
  type StdioBlockingResult,
  makeStdioBlocking,
  describeStdioBlocking,
} from './stdio-blocking.js';

export {
  type SafeExecOptions,
  type SafeExecResult,
  CommandExecutionError,
  safeExecSync,
  safeExecResult,
  isToolAvailable,
  getToolVersion,
  hasShellSyntax,
  safeExecFromString,
} from './io/process/safe-exec.js';

export { spawnHardened } from './io/process/spawn-hardened.js';

export {
  type ChildOutput,
  type ChildOutputSlot,
  type ChildSpawnOptions,
  installSqliteWarningFilter,
  openChildOutput,
  spawn,
  spawnSync,
  startWorker,
  whenStandardInputEnds,
  writeOutput,
} from './io/process/primitives.js';
export { REPORT_OUTPUT, STANDARD_ERROR, STANDARD_OUTPUT } from './io/process/output-descriptors.js';
export { openAhead, type OpensAhead } from './io/fs/open-ahead.js';

export {
  type KillableChild,
  type KillProcessTreeOptions,
  killProcessTree,
  stopChild,
} from './io/process/kill-process-tree.js';

export {
  type TerminatingSignal,
  TERMINATING_SIGNALS,
  isTerminatingSignal,
  REPEAT_SIGNAL_WINDOW_MS,
  reRaiseSignal,
  type TerminatingSignalCleanup,
  type TerminatingSignalGuard,
  handleTerminatingSignals,
  observeContinueSignal,
} from './terminating-signals.js';

/**
 * On `./process` because "is this process running me as its entry script?" is a
 * question about the process, and because every package that has a bin or a
 * build script needs it — including ones that must not depend on the private
 * `dev-tools` package, which is where it used to live.
 */
export { isEntrypoint } from './entrypoint.js';

export {
  shouldUseShell,
  windowsShellQuote,
  buildWindowsShellLine,
  isPathLike,
  resolveShellCommandToken,
} from './windows-shell.js';

// The skill-test child-process plumbing (auth resolution, env scrubbing, headless claude, transcripts).
export {
  applyDeclaredEnv,
  buildForwardedEnv,
  formatForwardedEnvLine,
  isProtectedName,
  protectedEnvNames,
  type DeclaredEnvInput,
  type DeclaredEnvResult,
  type ForwardEnvOptions,
} from './io/process/skill-test/env-scrub.js';
export {
  AuthPreflightError,
  probeAuthStatus,
  resolveAuth,
  type AuthMechanism,
  type AuthMode,
  type AuthStatusProbe,
  type AuthStatusResult,
  type ResolveAuthOptions,
  type ResolvedAuth,
} from './io/process/skill-test/auth-resolver.js';
export {
  assembleClaudeArgs,
  killAllActiveClaudeChildren,
  spawnHeadlessClaude,
  type ClaudeSpawnArgs,
  type SpawnHeadlessOptions,
  type SpawnResult,
} from './io/process/skill-test/spawn-claude.js';
export {
  detectInvocationFromTranscript,
  parseStreamJsonTranscript,
  type ParsedTranscript,
} from './io/process/skill-test/transcript.js';
