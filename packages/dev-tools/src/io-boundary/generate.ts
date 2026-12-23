#!/usr/bin/env tsx
/**
 * `bun run io-boundary --purposes` writes `purpose-callers.generated.ts`: every file that states each
 * purpose for leaving the root. Run it after reviewing a new purpose call.
 *
 * Nothing writes `IO_FILES` (`io-set.cjs`): a row is added by hand, with its reason, or not at all.
 */

import { writeFileSync } from 'node:fs';

import { ExitCode, type ExitCodeValue } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';

import { isEntrypoint, log, PROJECT_ROOT } from '../common.js';
import { readWorkspaceGraph } from '../workspace-graph.js';

import { purposeCallers, renderPurposeCallers } from './purposes.js';
import { readScanSources } from './scan.js';

const OUTPUT_FILE = 'packages/dev-tools/src/io-boundary/purpose-callers.generated.ts';

function main(argv: readonly string[]): ExitCodeValue {
  if (argv.length !== 1 || argv[0] !== '--purposes') {
    log('usage: io-boundary --purposes', 'red');
    return ExitCode.ERROR;
  }
  const sources = readScanSources(readWorkspaceGraph(PROJECT_ROOT).packages);
  writeFileSync(safePath.join(PROJECT_ROOT, OUTPUT_FILE), renderPurposeCallers(purposeCallers(sources)), 'utf8');
  log(`Wrote ${OUTPUT_FILE}`, 'green');
  return ExitCode.OK;
}

if (isEntrypoint(import.meta.url)) {
  process.exitCode = main(process.argv.slice(2));
}
