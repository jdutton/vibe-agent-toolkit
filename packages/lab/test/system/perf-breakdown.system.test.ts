/**
 * `perf breakdown` against the built vat, over one cold run: the real dumps of both timings are read and
 * paired, each kind of time lands in its own table, and the parse-tier passes the breakdown classifies are
 * exactly the ones vat writes.
 *
 * System-tier: real git, the built vat, its own store, home and dump directories.
 */

import { afterAll, describe, expect, it } from 'vitest';

import { breakdownEnv, commandBreakdown, TIER_PASS_TIME } from '../../src/facets/perf/breakdown.js';
import { EMPTY_ARM_ENVIRONMENT } from '../../src/harness/arm-env.js';
import { MEASURABLE_COMMANDS } from '../../src/harness/commands.js';
import { captureCommandRows } from '../../src/harness/dump-capture.js';
import { readDumpFiles } from '../../src/harness/dumps.js';
import { PARSE_DUMP_KIND, PARSE_TIMING_DIR_ENV } from '../../src/harness/parse-dump.js';
import { probeSubject } from '../capture-fixtures.js';
import { cleanupVerdictFixtures, tempDir } from '../integration/verdict-fixtures.js';

import { CANDIDATE_VAT, cleanSubject } from './candidate-subject.js';

afterAll(cleanupVerdictFixtures);

describe('perf breakdown over the built vat', () => {
  it('accounts for a cold run: its own rows, what it waited for, its workers, and every pass vat writes', async () => {
    const { rows } = await captureCommandRows(
      {
        instrument: CANDIDATE_VAT,
        subject: probeSubject(cleanSubject(), 'candidate', 'f'.repeat(64)),
        commands: [MEASURABLE_COMMANDS['resources-validate']],
        runs: 1,
        cache: 'cold',
        env: EMPTY_ARM_ENVIRONMENT,
        arms: { root: tempDir('lab-breakdown-arms-'), build: 'b' },
        capturedAt: '2026-08-09T00:00:00.000Z',
      },
      'lab-breakdown-',
      breakdownEnv,
      async (measurement, directories) => ({
        command: await commandBreakdown(measurement, directories),
        parse: await readDumpFiles(breakdownEnv(directories[0] ?? '')[PARSE_TIMING_DIR_ENV], PARSE_DUMP_KIND),
      }),
    );
    const [row] = rows;
    if (row === undefined) throw new Error('no command row');
    const { command, parse } = row;
    expect(command.failure).toBeNull();
    // The wrapper waits for the CLI it runs, so its wall is the longer.
    expect(command.processes.map(({ role }) => role)).toEqual(['wrapper', 'cli']);
    const cli = command.processes[1];
    if (cli === undefined) throw new Error('no CLI process');
    const main = cli.main.map(({ name }) => name);
    expect(main).toEqual(expect.arrayContaining([expect.stringMatching(/^startup/), expect.stringMatching(/^io\.fs\.lstat at /)]));
    // Nothing is on the main thread twice, and nothing it only waited for or a worker did is there at all.
    expect(main.filter((name, index) => main.indexOf(name) !== index)).toEqual([]);
    expect(main.filter((name) => ['waiting', 'worker'].includes(TIER_PASS_TIME[name] ?? 'blocking'))).toEqual([]);
    expect(cli.waiting.map(({ name }) => name)).toContain('any io');
    expect(cli.workers.map(({ name }) => name)).toContain('worker-job');

    if (!parse.ok) throw new Error(parse.refusal);
    const written = new Set(parse.dumps.flatMap(({ threads }) => threads.flatMap(({ tier }) => tier.map(({ pass }) => pass))));
    expect(written).toEqual(new Set(Object.keys(TIER_PASS_TIME)));
  });
});
