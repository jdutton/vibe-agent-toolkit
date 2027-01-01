/**
 * A supervised child's writer: its document goes to its supervisor's pipe, and every finding is left
 * to that supervisor, so none prints twice across the parent/child boundary. Its own file, because
 * the switch is process-wide and never turned back off.
 */

import { buildErrorReport, buildReport, ExitCode, type Finding } from '@vibe-agent-toolkit/schema';
import type * as ProcessModule from '@vibe-agent-toolkit/utils/process';
import { REPORT_OUTPUT } from '@vibe-agent-toolkit/utils/process';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import {
  endWithRefusal,
  findingsGoToStderr,
  leftoverIssue,
  NOTHING_FINISHED,
  publishToSupervisor,
  writeDocument,
} from '../../src/utils/document-writer.js';
import { useProcessSpies, writtenTo } from '../helpers/process-spies.js';

const writeOutput = vi.hoisted(() => vi.fn<typeof ProcessModule.writeOutput>());
vi.mock('@vibe-agent-toolkit/utils/process', async (original) => ({ ...await original<typeof ProcessModule>(), writeOutput }));

const FINDING: Finding = { code: 'OKF_CONCEPT_MISSING_TYPE', severity: 'error', message: 'concept has no type' };

const ZERO_BUNDLES = buildErrorReport({
  error: { code: 'RUN_INCOMPLETE', message: 'stopped' }, gate: { strict: false }, examined: 0, findings: [], data: { bundles: [] },
});

const spies = useProcessSpies();
const saidOnStderr = (): string => writtenTo(spies.stderr);

beforeEach(() => {
  writeOutput.mockReset();
});

describe('a supervised child\'s writer', () => {
  it('prints no finding once it leaves them to its supervisor', () => {
    expect(findingsGoToStderr('resources check', 'json')).toBe(true);
    publishToSupervisor();

    expect(findingsGoToStderr('resources check', 'json')).toBe(false);
    // Zero examined: the writer's own run-integrity refusal is added, and not said here.
    writeDocument('okf validate', buildReport({ examined: 0, findings: [], data: { bundles: [] }, gate: { strict: false } }), 'json');
    endWithRefusal('okf validate', 'INPUT_UNREADABLE', 'refused', 'yaml', { strict: false }, { ...NOTHING_FINISHED, findings: [FINDING, leftoverIssue('left behind', '/tmp/left')] });

    // Not even the refusal's message: the supervisor forwarding the document says it, once.
    expect(saidOnStderr()).toBe('');
  });

  it('says no error report a verb built itself either', () => {
    publishToSupervisor();
    writeDocument('okf validate', ZERO_BUNDLES, 'json');

    expect(saidOnStderr()).toBe('');
  });

  it.each(['json', 'yaml', 'text'] as const)('hands its %s document to its supervisor, and writes nothing to stdout', (format) => {
    publishToSupervisor();
    writeDocument('okf validate', ZERO_BUNDLES, format);

    expect(writeOutput).toHaveBeenCalledExactlyOnceWith(REPORT_OUTPUT, expect.any(Buffer));
    expect(String(writeOutput.mock.calls[0]?.[1])).toContain('stopped');
    expect(spies.stdout).not.toHaveBeenCalled();
  });

  it.each(['EPIPE', 'ECONNRESET', 'EOF'])('ends in silence on its document\'s code once its supervisor is gone (%s), never in a second document', (code) => {
    publishToSupervisor();
    writeOutput.mockImplementation(() => {
      throw Object.assign(new Error(`${code}: write`), { code });
    });
    endWithRefusal('okf validate', 'INPUT_UNREADABLE', 'refused', 'json', { strict: false }, NOTHING_FINISHED);

    expect(writeOutput).toHaveBeenCalledTimes(1);
    expect(saidOnStderr()).toBe('');
    expect(spies.exit.mock.calls).toEqual([[ExitCode.ERROR]]);
  });

  it('says once that its report could not be handed over, and ends, when the write fails for any other reason', () => {
    publishToSupervisor();
    writeOutput.mockImplementation(() => {
      throw Object.assign(new Error('EBADF: bad file descriptor, write'), { code: 'EBADF' });
    });
    spies.exit.mockImplementation(() => {
      throw new Error('ended');
    });
    expect(() => { writeDocument('okf validate', buildReport({ examined: 1, findings: [], data: { bundles: [] }, gate: { strict: false } }), 'json'); }).toThrow('ended');

    expect(writeOutput).toHaveBeenCalledTimes(1);
    expect(saidOnStderr()).toBe('This run\'s report could not be handed to the process supervising it: EBADF: bad file descriptor, write\n');
    expect(spies.exit).toHaveBeenCalledExactlyOnceWith(ExitCode.ERROR);
  });
});
