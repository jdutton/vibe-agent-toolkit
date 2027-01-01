/**
 * What `superviseRun` hands the spawned child as its stdio: a pipe for its report beside the three
 * standard streams, its stderr inherited, or the sink's write end for an overlapped run, closed in this process once the spawn returned.
 * Integration tier: the sink is a real file with real descriptors.
 */
import nodeFs, { fstatSync, mkdtempSync, rmSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { normalizedTmpdir } from '@vibe-agent-toolkit/utils/io';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { openOverlapSink, type ProgressLog, superviseRun } from '../../src/commands/resources/check-supervisor.js';
import { type SinkDescriptors, sinkDescriptorsOf } from '../helpers/overlap-sink-descriptors.js';

const { spawnMock, binPathMock } = vi.hoisted(() => ({ spawnMock: vi.fn(), binPathMock: vi.fn(() => 'vat-bin.js') }));
// The io module calls `spawn` on the module's default object; every case below asserts the stub is reached.
vi.mock('node:child_process', () => {
  const stubs = { spawn: spawnMock, spawnSync: vi.fn() };
  return { ...stubs, default: stubs };
});
vi.mock('../../src/utils/vat-bin-path.js', () => ({ resolveVatBinPath: binPathMock }));

const log = { path: 'progress.log', guard: { watch: vi.fn() } } as unknown as ProgressLog;
const base = { verb: 'resources check', args: [], log, budgetMs: 500, format: 'json' } as const;
/** No case abandons its run. */
const NEVER_ABANDONED = new Promise<void>(() => undefined);

describe('superviseRun stdio', () => {
  let dir: string;
  let sink: ReturnType<typeof openOverlapSink>;
  let descriptors: SinkDescriptors;
  /** `superviseRun`'s stderr for an overlapped run writing to `sink`. */
  const overlapped = (): Parameters<typeof superviseRun>[0]['stderr'] =>
    ({ sink, stray: () => undefined, graceFrom: Promise.resolve(), abandoned: NEVER_ABANDONED });
  beforeEach(() => {
    dir = mkdtempSync(safePath.join(normalizedTmpdir(), 'vat-supervisor-stdio-'));
    const opened = vi.spyOn(nodeFs, 'openSync');
    sink = openOverlapSink(safePath.join(dir, 'progress.log'));
    descriptors = sinkDescriptorsOf(opened);
    // A spawn that throws ends the run at once on `spawn-failed`, with no child to wait for.
    spawnMock.mockImplementation(() => {
      throw new Error('spawn refused');
    });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    spawnMock.mockReset();
    sink.closeWriteEnd();
    // Windows refuses to remove the directory of an open file.
    sink.closeReadEnd();
    rmSync(dir, { recursive: true, force: true });
  });

  it("gives the child a pipe for its report, and its stdout a pipe of its own, never this process's stdout or stderr", async () => {
    await superviseRun({ ...base, stderr: 'inherit' });
    expect(spawnMock.mock.calls[0]?.[2]).toMatchObject({ stdio: ['pipe', 'pipe', 'inherit', 'pipe'] });
  });

  it("passes the sink's write end as stderr, closes it after the spawn, and leaves the read end open", async () => {
    await superviseRun({ ...base, stderr: overlapped() });
    expect(spawnMock.mock.calls[0]?.[2]).toMatchObject({ stdio: ['pipe', 'pipe', descriptors.writeEnd, 'pipe'] });
    expect(() => fstatSync(descriptors.writeEnd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
    expect(fstatSync(descriptors.readEnd).isFile(), 'the turn still reads it').toBe(true);
  });

  it('closes the write end when resolving the binary throws before the spawn', async () => {
    const refusal = new Error('no vat binary');
    binPathMock.mockImplementationOnce(() => {
      throw refusal;
    });

    await expect(superviseRun({ ...base, stderr: overlapped() })).rejects.toBe(refusal);

    expect(spawnMock).not.toHaveBeenCalled();
    expect(() => fstatSync(descriptors.writeEnd)).toThrow(expect.objectContaining({ code: 'EBADF' }));
  });

  it('hands a spawned child to the guard before closing the write end, so a close that throws orphans nothing', async () => {
    const realClose = nodeFs.closeSync;
    const refusal = Object.assign(new Error('EBADF: bad file descriptor, close'), { code: 'EBADF' });
    vi.spyOn(nodeFs, 'closeSync').mockImplementationOnce((descriptor) => {
      realClose(descriptor);
      throw refusal;
    });
    const child = { pid: 4242 };
    spawnMock.mockImplementationOnce(() => child);
    const watch = vi.mocked(log.guard.watch);
    watch.mockClear();

    await expect(superviseRun({ ...base, stderr: overlapped() })).rejects.toBe(refusal);

    expect(watch).toHaveBeenCalledWith(child);
  });
});
