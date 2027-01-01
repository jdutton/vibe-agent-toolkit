#!/usr/bin/env tsx
import { readFileSync, existsSync } from 'node:fs';

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { safePath } from '@vibe-agent-toolkit/utils';

import { log } from './common.js';
import { releaseNotesFor } from './release-notes.js';

const version = process.argv[2];
if (!version) {
  console.error('Usage: extract-changelog.ts <version>');
  process.exit(ExitCode.ERROR);
}

const changelogPath = safePath.join(process.cwd(), 'CHANGELOG.md');
if (!existsSync(changelogPath)) {
  log('✗ CHANGELOG.md not found', 'red');
  process.exit(ExitCode.ERROR);
}

const notes = releaseNotesFor(readFileSync(changelogPath, 'utf-8'), version);
if (notes === undefined) {
  log(`✗ Version ${version} not found in CHANGELOG.md`, 'red');
  process.exit(ExitCode.ERROR);
}
process.stdout.write(notes);
