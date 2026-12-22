import type { ChildProcess, SpawnOptions } from 'node:child_process';

import {
  buildWindowsShellLine,
  isPathLike,
  resolveShellCommandToken,
  shouldUseShell,
} from '../../windows-shell.js';

import { spawnAt, type SpawnPlace, whichSync } from './primitives.js';

/**
 * Cross-platform hardened async `spawn`, returning a live {@link ChildProcess} with
 * streaming stdio intact (unlike the sync, buffered {@link ./safe-exec.ts} path).
 *
 * The one thing it does that a bare `child_process.spawn` does not: correctly launch
 * Windows `.cmd`/`.bat`/`.ps1` wrappers. Since the CVE-2024-27980 fix, `spawn` throws
 * `EINVAL` on such a wrapper unless `shell: true` — and npm-installed CLIs (`claude`,
 * `npm`, …) resolve to exactly that on Windows. When shell mode is required we join the
 * command + args into a SINGLE string with per-arg {@link windowsShellQuote} (Node's
 * DEP0190 rejects `shell: true` with a separate args array); everywhere else we spawn
 * `shell: false` with the resolved absolute path, keeping the no-injection guarantee.
 *
 * POSIX is a pure passthrough to `child_process.spawn` (`shouldUseShell` is always
 * false off-Windows), so process-group / `detached` semantics are unchanged there.
 *
 * @param command - Bare command name (PATH-resolved) or an explicit path (used as-is).
 * @param args - Arguments, passed as an array (never string-concatenated on POSIX).
 * @param options - Standard `SpawnOptions` (cwd, env, stdio, detached, …), passed through.
 */
export function spawnHardened(
  command: string,
  args: string[],
  options: SpawnOptions = {},
): ChildProcess {
  return spawnHardenedAt('classify', command, args, options);
}

/**
 * INTERNAL to the io module (on no barrel). {@link spawnHardened} counted at `place`: `git` for a
 * git process (one `io.process.spawns` and one `io.place.git`, its cwd never classified), or
 * `classify` (the place of the child's cwd). A bare command's PATH search counts one
 * `io.resolve.calls` either way.
 *
 * @param place - Where the spawn is counted; required, there is no default
 * @param command - Bare command name (PATH-resolved) or an explicit path (used as-is).
 * @param args - Arguments, passed as an array (never string-concatenated on POSIX).
 * @param options - Standard `SpawnOptions`, passed through.
 * @returns The child
 */
export function spawnHardenedAt(
  place: SpawnPlace,
  command: string,
  args: string[],
  options: SpawnOptions,
): ChildProcess {
  const resolved = isPathLike(command) ? command : whichSync(command);

  if (!shouldUseShell(resolved)) {
    return spawnAt(place, resolved, args, { ...options, shell: false });
  }

  // Windows shell path (.cmd/.bat/.ps1). Token selection is shared with the sync
  // `safeExecSync` path so the two cannot drift — see `resolveShellCommandToken`.
  const shellLine = buildWindowsShellLine(resolveShellCommandToken(command, resolved), args);
  return spawnAt(place, shellLine, null, { ...options, shell: true });
}
