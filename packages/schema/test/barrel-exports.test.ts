/**
 * The `.` barrel's runtime export set — a ratchet, both ways. How to react when
 * this fails is written on `findBarrelDrift` in
 * `packages/dev-tools/src/pin-barrel-exports.ts`; in one line: a removal is a
 * breaking change (restore it, or record it in CHANGELOG.md), an addition is
 * deliberate and needs a consumer outside this package before it is added here.
 */

import { describe, expect, it } from 'vitest';

import { findBarrelDrift } from '../../dev-tools/src/pin-barrel-exports.js';

const BARREL_EXPORTS = [
  'API_REQUEST_CODE',
  'API_TRANSPORT_CODE',
  'AllowEntrySchema',
  'CLAUDE_USER_STATE_UNREADABLE_CODE',
  'CODE_REGISTRY',
  'COLUMN_REQUIRES_LINE_JSON_RULE',
  'CONSISTENCY_CODES',
  'CUSTOM_CHECK_CODE_PATTERN_SOURCE',
  'CUSTOM_CHECK_CODE_PREFIX',
  'ExitCode',
  'FETCH_CACHE_NOT_OWNED_CODE',
  'FS_FAULT_REFUSALS',
  'FindingCodeSchema',
  'FindingSchema',
  'GIT_CLONE_FAILED_CODE',
  'GIT_SUBPATH_INVALID_CODE',
  'GateSchema',
  'IssueCodeSchema',
  'IssueSeveritySchema',
  'ORG_API_KEY_MISSING_CODE',
  'ORG_API_REQUEST_REFUSED_CODE',
  'PLUGIN_KEY_INVALID_CODE',
  'PROJECT_LOCATION_RULE',
  'REFUSAL_CODES',
  'REPORT_ENVELOPE_KEYS',
  'REPORT_STATUSES',
  'RefusalCodeSchema',
  'ReportStatusSchema',
  'SEVERITIES',
  'SKILL_NAME_REGEX',
  'SKILL_NAME_REGEX_MESSAGE',
  'SKILL_SOURCE_DIGEST_REQUIRED_CODE',
  'SKILL_SOURCE_FETCH_FAILED_CODE',
  'SKILL_SOURCE_UNREADABLE_CODE',
  'SKILL_STAGING_NOT_OWNED_CODE',
  'SKILL_TEST_REFUSAL_BY_ERROR_CODE',
  'SeverityCountsSchema',
  'SeveritySchema',
  'ValidationConfigSchema',
  'ValidationIssueObjectSchema',
  'ValidationIssueSchema',
  'VatPackageMetadataSchema',
  'VatSkillMetadataSchema',
  'allowUnusedIssues',
  'anchoredAt',
  'applyAllowFilter',
  'buildErrorReport',
  'buildReport',
  'columnRequiresLine',
  'compareSeverity',
  'countBySeverity',
  'createAllowUsageLedger',
  'createRegistryIssue',
  'customCheckCode',
  'errorDiagnostics',
  'exitCodeForReport',
  'exitCodeOfChild',
  'fsFaultRefusal',
  'installLastResortExit',
  'isAbsoluteOnAnyHost',
  'isCustomCheckCode',
  'isExitCode',
  'isProjectLocation',
  'isoTimestamp',
  'keyedRecord',
  'numberOrInfinity',
  'presenceImplies',
  'projectLocationOf',
  'reportSchema',
  'resolveFindings',
  'resolveSeverity',
  'resultStatus',
  'runSingleUnitValidation',
  'runValidationFramework',
  'strongerSeverity',
  'summarizeIssues',
  'textUpTo',
  'toFindings',
  'toJsonSchema',
  'wholeNumber',
  'withAddedFindings',
  'withDurationMs',
];

describe('@vibe-agent-toolkit/schema — the `.` barrel export surface', () => {
  it('exports exactly the recorded set, sorted — nothing added, dropped, or out of order', async () => {
    expect(findBarrelDrift(await import('../src/index.js'), BARREL_EXPORTS)).toEqual({ added: [], removed: [], unsorted: [] });
  });
});

/** The whole of `./exit-code`, which the root mirrors: a process that only needs an exit code loads no Zod. */
const EXIT_CODE_EXPORTS = ['ExitCode', 'errorDiagnostics', 'exitCodeForReport', 'exitCodeOfChild', 'installLastResortExit', 'isExitCode'];

describe('@vibe-agent-toolkit/schema — the entries for a module an adopter writes', () => {
  it('export the declaration schema and the comparison with config, and types that load nothing', async () => {
    expect(findBarrelDrift(await import('../src/module-parameters.js'), ['AdopterNameSchema', 'OneOfSchema', 'ParameterSpecsSchema', 'ReadColumnSchema', 'readParameters'])).toEqual({ added: [], removed: [], unsorted: [] });
    expect(findBarrelDrift(await import('../src/module-types.js'), [])).toEqual({ added: [], removed: [], unsorted: [] });
  });
});

describe('@vibe-agent-toolkit/schema/exit-code', () => {
  it('exports exactly the recorded set, each the very value the root exports', async () => {
    const entry: Record<string, unknown> = await import('../src/exit-code.js');
    const root: Record<string, unknown> = await import('../src/index.js');
    expect(findBarrelDrift(entry, EXIT_CODE_EXPORTS)).toEqual({ added: [], removed: [], unsorted: [] });
    for (const name of EXIT_CODE_EXPORTS) expect(root[name], name).toBe(entry[name]);
  });
});
