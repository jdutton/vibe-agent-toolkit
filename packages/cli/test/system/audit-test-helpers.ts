/**
 * Shared helpers for audit pipeline tests (capture script + parity harness).
 *
 * Extracted to eliminate duplication between:
 *   - capture-legacy-snapshot.ts  (one-shot capture tool)
 *   - inventory-parity.system.test.ts  (regression parity harness)
 */

import * as path from 'node:path';

import { safePath } from '@vibe-agent-toolkit/utils';

import { getValidationResults } from '../../src/commands/audit.js';
import { createLogger } from '../../src/utils/logger.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

export interface FindingTuple {
	path: string;
	code: string;
	/** Project-relative POSIX path of the file the finding is in (anchor contract). */
	location: string;
	/** Dotted document-internal pointer, when the finding names one. */
	field: string;
	severity: string;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

/**
 * Normalize an absolute path to a corpus-relative POSIX path.
 * If the value is not absolute or cannot be made relative, return it unchanged.
 */
export function toCorpusRelative(corpus: string, value: string): string {
	if (!value) return value;
	if (path.isAbsolute(value)) {
		return safePath.relative(corpus, value);
	}
	return value;
}

// ---------------------------------------------------------------------------
// Sort helpers
// ---------------------------------------------------------------------------

export function compareStrings(a: string, b: string): number {
	if (a < b) return -1;
	if (a > b) return 1;
	return 0;
}

export function sortTuples(tuples: FindingTuple[]): FindingTuple[] {
	return [...tuples].sort((a, b) => {
		if (a.path !== b.path) return compareStrings(a.path, b.path);
		if (a.code !== b.code) return compareStrings(a.code, b.code);
		if (a.location !== b.location) return compareStrings(a.location, b.location);
		return compareStrings(a.field, b.field);
	});
}

// ---------------------------------------------------------------------------
// Collection helper
// ---------------------------------------------------------------------------

/**
 * Run the audit pipeline over `corpus` (recursive) and return sorted
 * (path, code, location, field, severity) tuples for all findings.
 */
export async function collectFindings(corpus: string): Promise<FindingTuple[]> {
	const logger = createLogger({});
	const results = await getValidationResults(corpus, true, { validation: undefined }, logger, corpus);

	const tuples: FindingTuple[] = [];
	for (const result of results) {
		const resultPath = toCorpusRelative(corpus, result.path);
		for (const issue of result.issues) {
			const rawLoc = issue.location ?? '';
			const location = toCorpusRelative(corpus, rawLoc);
			tuples.push({
				path: resultPath,
				code: String(issue.code),
				location,
				field: issue.field ?? '',
				severity: String(issue.severity),
			});
		}
	}

	return sortTuples(tuples);
}
