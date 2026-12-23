/**
 * Runs one link check in a process of its own and writes a {@link ProbeOutcome} to stdout as JSON.
 *
 * Nothing here prevents the ending it reports. An uncaught error is only observed, so the process
 * still dies of it, and a check that never settles is seen when the event loop runs dry and Node
 * ends the process itself: a fact about the check rather than a guess from a clock.
 */

import { writeSync } from 'node:fs';

import { messageOf, probeLink, recordRetryWaits, type ProbeOutcome, type ProbeRequest } from './external-link-parity-probe.js';

const STDOUT_FD = 1;

const request = JSON.parse(process.argv[2] ?? '') as ProbeRequest;
const { waitsMs } = recordRetryWaits(request);
let reported = false;

/** Synchronous, because the process may be about to end. */
function report(outcome: ProbeOutcome): void {
  if (reported) return;
  reported = true;
  writeSync(STDOUT_FD, JSON.stringify(outcome));
}

process.on('uncaughtExceptionMonitor', (error) => {
  report({ outcome: 'crashed', message: messageOf(error), waitsMs });
});
process.on('exit', () => {
  report({ outcome: 'never settled', waitsMs });
});

report(await probeLink(request, waitsMs));
