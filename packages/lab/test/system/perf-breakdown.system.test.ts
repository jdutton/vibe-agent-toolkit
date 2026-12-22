/**
 * `perf breakdown` against the built vat: the real dumps of both timings are read, paired and add up, and
 * the parse-tier passes the breakdown classifies are exactly the ones vat writes.
 *
 * System-tier: real git, the built vat, its own store, home and dump directories.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { PARSE_DUMP_KIND, PARSE_TIMING_DIR_ENV } from '../../src/facets/parse/dump.js';
import { type BreakdownCommand, captureBreakdown, TIER_PASS_TIME } from '../../src/facets/perf/breakdown.js';
import { EMPTY_ARM_ENVIRONMENT } from '../../src/harness/arm-env.js';
import { MEASURABLE_COMMANDS } from '../../src/harness/commands.js';
import { captureCommandRows } from '../../src/harness/dump-capture.js';
import { readDumpFiles } from '../../src/harness/dumps.js';
import type { CacheMode, CaptureRequest } from '../../src/harness/types.js';
import { probeSubject } from '../capture-fixtures.js';
import { cleanupVerdictFixtures, tempDir } from '../integration/verdict-fixtures.js';

import { CANDIDATE_VAT, cleanSubject } from './candidate-subject.js';

afterAll(cleanupVerdictFixtures);

function request(cache: CacheMode): CaptureRequest {
  return {
    instrument: CANDIDATE_VAT,
    subject: probeSubject(cleanSubject(), 'candidate', 'f'.repeat(64)),
    commands: [MEASURABLE_COMMANDS['resources-validate']],
    runs: 1,
    cache,
    env: EMPTY_ARM_ENVIRONMENT,
    arms: { root: tempDir('lab-breakdown-arms-'), build: 'b' },
    capturedAt: '2026-08-09T00:00:00.000Z',
  };
}

async function breakdown(cache: CacheMode): Promise<BreakdownCommand> {
  const [command] = (await captureBreakdown(request(cache))).body.commands;
  if (command === undefined) throw new Error('no command row');
  return command;
}

describe('perf breakdown over the built vat', () => {
  it('accounts for a cold run: its own rows, what it waited for, and its workers', async () => {
    const command = await breakdown('cold');
    expect(command.failure).toBeNull();
    // The wrapper waits for the CLI it runs, so its wall is the longer.
    expect(command.processes.map(({ role }) => role)).toEqual(['wrapper', 'cli']);
    const cli = command.processes[1];
    if (cli === undefined) throw new Error('no CLI process');
    expect(cli.main.map(({ name }) => name)).toEqual(expect.arrayContaining([expect.stringMatching(/^startup/), expect.stringMatching(/^io\.fs\.lstat at /)]));
    expect(cli.waiting.map(({ name }) => name)).toContain('any io');
    expect(cli.workers.map(({ name }) => name)).toContain('worker-job');
    const accounted = cli.main.reduce((sum, row) => sum + row.ms, cli.idleMs + cli.unattributedMs);
    expect(accounted).toBeCloseTo(cli.wallMs, 6);
    // Nothing on the main thread was counted twice.
    expect(cli.unattributedMs).toBeGreaterThan(0);
  });

  it('classifies exactly the parse-tier passes vat writes', async () => {
    const { rows } = await captureCommandRows(
      request('cold'),
      'lab-breakdown-parse-',
      (directory) => ({ [PARSE_TIMING_DIR_ENV]: directory }),
      (_measurement, [directory = '']) => readDumpFiles(directory, PARSE_DUMP_KIND),
    );
    const [read] = rows;
    if (read?.ok !== true) throw new Error(read?.refusal ?? 'no dump');
    const written = new Set(read.dumps.flatMap(({ threads }) => threads.flatMap(({ tier }) => tier.map(({ pass }) => pass))));
    expect(written).toEqual(new Set(Object.keys(TIER_PASS_TIME)));
  });
});
