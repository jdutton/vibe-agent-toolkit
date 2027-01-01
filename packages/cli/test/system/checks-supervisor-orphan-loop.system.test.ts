/**
 * 🚨 A checks child orphaned IN THE MIDDLE OF ITS CHECK LOOP ends itself — unpublished.
 *
 * The child learns its supervisor is gone by reading end-of-file on the stdin pipe the supervisor
 * held (`endWhenSupervisorGone`), and it reads that only when its event loop turns. The checks run
 * one after another synchronously, and a check blocked inside SQLite reaches nothing until it
 * returns — so here the child is held INSIDE its first check (`child-only-slow-check.mjs`, an
 * `Atomics.wait` the way a slow statement blocks the thread) while the supervisor is SIGKILLed.
 *
 * What holds, and what `vat resources check --help` says: on POSIX, once that check returns, the
 * child ends — its one stderr line, exit 2 — and it publishes NOTHING: no document reaches its report's pipe.
 * On Windows the supervisor's `TerminateProcess` closes libuv's kill-on-close job object, and the
 * OS terminates the child, as a rule mid-check, gone within the bound. The job and the pipe close in
 * no promised order, so the same ending, whole or cut off, is allowed there; publishing never is
 * (`orphanEndingFault`).
 */

import fs from 'node:fs';

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { useScratchTmpdir } from '../helpers/scratch-tmpdir.js';

import { cleanupTestTempDir, safePath } from './test-common.js';
import { preload, TXT_ROWS, writeConfig } from './test-helpers/checks-phase.js';
import { createMarkdownGitFixture } from './test-helpers/index.js';
import {
  alive,
  childEndedWithin,
  expectOrphanedChildEnding,
  killStillRunning,
  type LiveVat,
  pidWrittenTo,
  startVat,
} from './test-helpers/live-vat.js';

// ⛔ Disposal paths: every `vat` process (and its checks child) inherits the scratch TMPDIR.
const scratch = useScratchTmpdir('vat-scratch-checks-orphan-loop-');

/**
 * How long the orphaned child may outlive its RELEASE: the held check returns, then end-of-file
 * at the next turn — with headroom for a loaded runner.
 */
const ORPHAN_BOUND_MS = 5000;

/** Where one held child says what it did, and how it is let go. */
interface HeldFiles {
  readonly pid: string;
  readonly trace: string;
  readonly release: string;
}

/** Start `vat resources check` over `dir`, its child held inside its first check until `release` exists. */
function startHeld(name: string): { running: LiveVat; files: HeldFiles } {
  const at = (what: string): string => safePath.join(scratch(), `${name}.${what}`);
  const files = { pid: at('pid'), trace: at('trace'), release: at('release') };
  const running = startVat(dir, ['resources', 'check', '--budget', '600'], {
    nodeOptions: [preload('child-only-slow-check.mjs')],
    env: { TEST_CHILD_PID_FILE: files.pid, TEST_CHILD_TRACE_FILE: files.trace, TEST_CHILD_RELEASE_FILE: files.release },
  });
  supervisor = running;
  return { running, files };
}

let dir: string;
let supervisor: LiveVat | undefined;
let child: number | undefined;

describe('a checks child orphaned inside a check', () => {
  beforeAll(() => {
    dir = createMarkdownGitFixture('vat-check-orphan-loop-');
    writeConfig(dir, [['quick', TXT_ROWS], ['second', TXT_ROWS]]);
  });

  afterEach(() => {
    killStillRunning(supervisor, child);
    supervisor = undefined;
    child = undefined;
  });

  afterAll(() => {
    cleanupTestTempDir(dir);
  });

  it('the same child, its supervisor alive, is seen to publish and exit 0', async () => {
    const { running, files } = startHeld('healthy');
    fs.writeFileSync(files.release, '', 'utf-8');

    expect((await running.ended).code, running.stderr()).toBe(0);
    expect(fs.readFileSync(files.trace, 'utf-8')).toBe('published\nexit:0\n');
  });

  it('ends itself once the check returns: its one line, exit 2, and nothing published', async () => {
    const { running, files } = startHeld('orphaned');
    child = await pidWrittenTo(files.pid);
    const childPid = child;
    // The positive control: the child is held inside its check now, and stays held until released.
    expect(alive(childPid)).toBe(true);

    running.process.kill('SIGKILL');

    await running.ended;
    // Only now does the held check return — however long the kill took to land.
    fs.writeFileSync(files.release, '', 'utf-8');
    // The bound FIRST, from the release — before anything waits on the child.
    expect(await childEndedWithin(ORPHAN_BOUND_MS, running, childPid), running.stderr()).toBe(true);
    // Its own ending, unpublished; on Windows the job object may have cut it off, or come first.
    await expectOrphanedChildEnding(running, files.trace);
  });
});
