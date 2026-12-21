/**
 * Every published subpath's runtime export set: a ratchet, both ways, the same one
 * `barrel-exports.test.ts` applies to the `.` barrel (reaction rules: `findBarrelDrift` in
 * `packages/dev-tools/src/pin-barrel-exports.ts`), plus the rule that makes the entries one
 * namespace: no runtime name is exported by two entries, except the declared mirrors.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { findBarrelDrift } from '../../dev-tools/src/pin-barrel-exports.js';
import { compareCodeUnits } from '../src/compare-code-units.js';
import { resolveFromImportMeta } from '../src/io.js';

const IO_EXPORTS = [
  'ASSET_REFERENCE_UNREADABLE_CODE',
  'ASSET_REFERENCE_UNRESOLVED_CODE',
  'CACHE_ENV',
  'COPY_LINK_ESCAPES_SOURCE_CODE',
  'CopyLinkEscapesSourceError',
  'DIRECTORY_WALK_REVISITED_CODE',
  'DirectorySpellingIndex',
  'DirectoryWalkRevisitedError',
  'EXTENT_SOURCE_ENV',
  'FollowedWalk',
  'FsLookupCache',
  'GIT_SPAWNS_ENV',
  'HOST_PATH_FLAVOR',
  'INVENTORY_CRAWL_ENV',
  'MAX_DECODABLE_BYTES',
  'NON_ABSOLUTE_ANY_PLATFORM_RE',
  'NON_BARE_SPECIFIER_RE',
  'PARSE_TIMING_SPLIT_ENV',
  'PROJECTION_STORE_ENV',
  'REDUCE_OUTCOMES_ENV',
  'TEMP_DIR_OUTSIDE_TMPDIR_CODE',
  'TEST_EVICT_REDUCE_BEFORE_COPY_ENV',
  'TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV',
  'TEST_EVICT_ROW_SET_BEFORE_VALUES_ENV',
  'TEST_EVICT_ROW_SET_ENV',
  'TEST_FAIL_REDUCE_WRITE_ENV',
  'TEST_TREE_HASH_FILE_ENV',
  'TEST_USER_STATE_UNDER',
  'TREE_CLEANUP_INCOMPLETE_CODE',
  'TREE_DESTS_OVERLAP_CODE',
  'TREE_DEST_HOLDS_SOURCE_CODE',
  'TREE_DEST_NOT_OWNED_CODE',
  'TREE_DEST_OCCUPIED_CODE',
  'TREE_ROLLBACK_INCOMPLETE_CODE',
  'TREE_SOURCE_HOLDS_DEST_CODE',
  'TreeRollbackIncompleteError',
  'VALIDATE_DEBUG_FACTS_ENV',
  'VAT_CACHE_DIR_ENV',
  'VAT_CACHE_TAG_FILE',
  'WORK_COUNTERS_ENV',
  'WRITE_UNDER_PLACE_KIND_SNAPSHOT_CODE',
  'applyTreePlan',
  'applyTreePlanOrLeftover',
  'assertLocalChain',
  'canonicalPath',
  'contentAnswer',
  'copyRegularFile',
  'copyTree',
  'createSymlink',
  'createSymlinkAsync',
  'direntKindFollowing',
  'direntKindFollowingSync',
  'disposeTempDir',
  'disposeTempDirAfterFailure',
  'disposeTempDirSync',
  'dynamicImportPath',
  'ensureTimingDirectory',
  'entryIdentities',
  'exceedsDecodableLength',
  'fileContentHash',
  'fillPathSpellings',
  'fillRealpaths',
  'findConfigFile',
  'findNodeWorkspaceRoot',
  'findProjectRoot',
  'foldsCase',
  'followedKind',
  'followedKindSync',
  'followedRealpath',
  'followedRealpathSync',
  'followedStat',
  'followedStatSync',
  'fsBoundary',
  'isInsideByIdentity',
  'isLinkChainRefusedError',
  'isParkedTreeEntry',
  'isTreeChangeResidue',
  'isUnderRoot',
  'isWithinUnder',
  'makeDirectoryUnder',
  'markVatCacheRoot',
  'mkdirSyncReal',
  'normalizePath',
  'normalizeTimingDirectory',
  'normalizedTmpdir',
  'openForReading',
  'pathPresent',
  'pathSpellingFrom',
  'planTreeChanges',
  'proveTreeReadable',
  'readDecodableBytes',
  'readRegularFile',
  'readTextContent',
  'readTextContentSync',
  'readTimingProcess',
  'realpathNative',
  'realpathNativeSync',
  'realpathRowFrom',
  'recogniseVatCacheRoot',
  'refuseEscapingLinks',
  'refuseSharedTempState',
  'renameFileAtomic',
  'replaceFile',
  'requireConfirmedAbsent',
  'requireFollowedStat',
  'requireFollowedStatSync',
  'requireTestScratch',
  'resetProjectRootCaches',
  'resolveAssetReference',
  'resolveFromImportMeta',
  'sameEntry',
  'spellingWalkRoot',
  'symlinkCapability',
  'transientRefusalClause',
  'treeChain',
  'treeContainment',
  'untrustedLinkRefusal',
  'untrustedTextRefusal',
  'vatCacheRoot',
  'vatLinkCacheDirectory',
  'win32FoldedName',
  'withPlaceKindSnapshot',
  'withTempDir',
  'withWalkPlaceKindSnapshot',
  'withoutPlaceKindSnapshot',
  'writeFileUnder',
  'writeTimingDump',
];

const PROCESS_EXPORTS = [
  'AuthPreflightError',
  'CommandExecutionError',
  'REPEAT_SIGNAL_WINDOW_MS',
  'TERMINATING_SIGNALS',
  'applyDeclaredEnv',
  'assembleClaudeArgs',
  'buildForwardedEnv',
  'buildWindowsShellLine',
  'describeStdioBlocking',
  'detectInvocationFromTranscript',
  'formatForwardedEnvLine',
  'getToolVersion',
  'handleTerminatingSignals',
  'hasShellSyntax',
  'isEntrypoint',
  'isPathLike',
  'isProtectedName',
  'isTerminatingSignal',
  'isToolAvailable',
  'killAllActiveClaudeChildren',
  'killProcessTree',
  'makeStdioBlocking',
  'observeContinueSignal',
  'parseStreamJsonTranscript',
  'probeAuthStatus',
  'protectedEnvNames',
  'reRaiseSignal',
  'resolveAuth',
  'resolveShellCommandToken',
  'safeExecFromString',
  'safeExecResult',
  'safeExecSync',
  'shouldUseShell',
  'spawnHardened',
  'spawnHeadlessClaude',
  'windowsShellQuote',
];

const PATH_EXPORTS = [
  'PathEscapesRootError',
  'getRelativePath',
  'hasParentTraversalSegment',
  'isAbsoluteAnyPlatform',
  'isAbsolutePath',
  'isSingleFsSegment',
  'issueLocation',
  'relativeEscapesRoot',
  'safePath',
  'toAbsolutePath',
  'toForwardSlash',
  'toForwardSlashAnyPlatform',
  'toNfc',
];

const TEXT_EXPORTS = [
  'TextTooLargeError',
  'compareCodeUnits',
  'decodeTextContent',
];

const REDUCE_OUTCOMES_EXPORTS = [
  'ROOT_DEPENDENCE_ORDER',
  'SUBJECT_OUTCOMES',
];

const RECORDED_CALLS_EXPORTS = [
  'callsDigest',
  'createCallRecorder',
  'decodeCalls',
  'encodeCalls',
  'firstChangedCall',
];

const GIT_EXPORTS = [
  'GIT_CHANGED_FILES_KIND_BY_CODE',
  'GIT_FAILED_CODE',
  'GIT_NOT_FOUND_CODE',
  'GIT_NO_ANSWER_CODE',
  'GIT_SNAPSHOT_INDEX_HIDES_CODE',
  'GIT_SNAPSHOT_REFUSED_CODE',
  'GIT_SNAPSHOT_UNREADABLE_CODE',
  'GitObjectMissingError',
  'GitObjectReadError',
  'GitTracker',
  'OBJECT_READ_ENV',
  'batchCheckOf',
  'frameBatchRecord',
  'freshGitTreeKey',
  'freshGitTreeSnapshot',
  'gitChangedFiles',
  'gitFindRoot',
  'gitLinksCheckedOutAsFiles',
  'gitLsFiles',
  'gitLsOthers',
  'gitMembersOf',
  'gitNoAnswerError',
  'gitNoAnswerFor',
  'gitSnapshotAbsentEntries',
  'gitSnapshotError',
  'gitSnapshotFailureOf',
  'gitTreeKey',
  'gitTreeSnapshot',
  'isGitIgnored',
  'isGitUrl',
  'loadGitignoreRules',
  'nonInteractiveGitOverrides',
  'openGitObjectReaders',
  'parseBatchHeader',
  'parseGitUrl',
  'peekGitTreeSnapshot',
  'runGit',
  'runGitBytes',
  'runGitOrThrow',
  'withGitSnapshotCache',
];

const GLOB_EXPORTS = [
  'globMagicRemainder',
  'isGlob',
  'staticGlobBase',
];

const ZOD_EXPORTS = [
  'ZodTypeNames',
  'getZodTypeName',
  'isZodNullable',
  'isZodOptional',
  'isZodType',
  'unwrapZodType',
];

const YAML_EXPORTS = [
  'YAML_EDIT_INPUT_REFUSED_CODE',
  'updateYamlIn',
  'verifyConfinedYamlEdit',
];

const TESTING_EXPORTS = [
  'CANNOT_DENY_READS',
  'HOSTILE_NAMES',
  'INHERITED_GIT_ENV',
  'INJECTED_ERRNOS',
  'NODE_EXECUTABLE',
  'PARSE_LOOKUP_COUNTERS',
  'PERMISSIONS_ENFORCED',
  '__readCrawlTimingSnapshot',
  '__readWorkCounterDumpForTest',
  '__resetWorkCountersForTest',
  '__setCrawlTimingForTest',
  '__throwOnForbiddenWorkCountForTest',
  '__writeCrawlTimingDumpForTest',
  'absenceObservations',
  'archiveEntriesOfDirectory',
  'archiveFixture',
  'atLeastTierTimeout',
  'buildHostileTree',
  'buildPathSubstitutions',
  'createLfsFixtureRepo',
  'createTempCorpus',
  'createTempDir',
  'createTempDirAsync',
  'detachGitEnv',
  'diffSnapshots',
  'entryHoldingMoreThanDeclared',
  'errnoError',
  'executableCandidates',
  'expectAbsenceCause',
  'faultFsSpecOf',
  'faultRuleOf',
  'findExecutable',
  'getTestOutputBase',
  'getTestOutputDir',
  'gitExecutable',
  'hostileArchive',
  'hostileArchiveRows',
  'hostileTreePerTest',
  'injectedErrnoError',
  'installFaultFs',
  'isolatedGitEnv',
  'lfsFilterCommand',
  'lfsOidOf',
  'lfsPointerOf',
  'matchesAbsenceCause',
  'normalizeCommandOutput',
  'overOutputRowsMarkdown',
  'parseLookupsIn',
  'paxRecord',
  'plantFiles',
  'refuseAsyncFs',
  'refuseSyncFs',
  'refuseUnreadableFixture',
  'registerScratchTmpdir',
  'removeScratchDir',
  'removeTempDir',
  'replantableCorpus',
  'resolveExecutable',
  'scratchTmpdirEnv',
  'seededRandom',
  'setupAsyncTempDirSuite',
  'setupSyncTempDirSuite',
  'snapshotTree',
  'subtree',
  'tarFixture',
  'tempDirTracker',
  'tmpdirFoldsCase',
  'underTemp',
  'untracedFs',
  'withReaddirSyncRefused',
  'withSyncFsRefused',
  'withUnlistedLocalEntry',
  'withZipStub',
  'workSpentNow',
  'workSpentSince',
  'zipFixture',
];

const ARCHIVE_EXPORTS = [
  'ARCHIVE_DOWNLOAD_MAX_BYTES',
  'ARCHIVE_ENTRY_UNREADABLE_CODE',
  'ARCHIVE_LIMITS',
  'ARCHIVE_REFUSED_CODE',
  'ArchiveEntryReadError',
  'ArchiveRefusedError',
  'archiveEntryRefusal',
  'extractArchive',
  'listArchive',
  'openArchive',
  'readArchiveFile',
  'zipOfArchive',
  'zipOfDirectory',
];

const CRAWL_EXPORTS = [
  'BUILD_OUTPUT_GLOBS',
  'DirectoryListingRefusedError',
  'NEVER_CONTENT_GLOBS',
  'NEVER_CRAWL_GLOBS',
  'crawlDirectory',
  'crawlDirectorySync',
  'crawlPathFilter',
  'onCrawlOutput',
  'refusedListingMessage',
  'rootListingRefusal',
  'settleCrawlRefusal',
  'settleRefusal',
];

/**
 * The runtime export set of every published subpath that has a source module, keyed by the subpath
 * as `package.json` `exports` spells it. The root `.` is pinned by `barrel-exports.test.ts`.
 */
const PINNED: Readonly<Record<string, readonly string[]>> = {
  './archive': ARCHIVE_EXPORTS,
  './crawl': CRAWL_EXPORTS,
  './git': GIT_EXPORTS,
  './glob': GLOB_EXPORTS,
  './io': IO_EXPORTS,
  './path': PATH_EXPORTS,
  './process': PROCESS_EXPORTS,
  './recorded-calls': RECORDED_CALLS_EXPORTS,
  './reduce-outcomes': REDUCE_OUTCOMES_EXPORTS,
  './testing': TESTING_EXPORTS,
  './text': TEXT_EXPORTS,
  './yaml': YAML_EXPORTS,
  './zod': ZOD_EXPORTS,
};

/**
 * Names the root `.` deliberately exports as well as a subpath, each with the reason. The root
 * mirrors a pure subpath so a consumer that loads nothing else still has the name; every other
 * overlap is one name with two homes, and the disjointness test refuses it.
 */
const MIRRORS: ReadonlyArray<{ readonly entries: readonly [string, string]; readonly names: readonly string[]; readonly reason: string }> = [
  {
    entries: ['.', './path'],
    names: [
      'PathEscapesRootError',
      'getRelativePath',
      'hasParentTraversalSegment',
      'isAbsoluteAnyPlatform',
      'isAbsolutePath',
      'isSingleFsSegment',
      'issueLocation',
      'relativeEscapesRoot',
      'safePath',
      'toAbsolutePath',
      'toForwardSlash',
      'toForwardSlashAnyPlatform',
      'toNfc'
    ],
    reason: 'the root re-exports the whole pure path module: it reaches node:path only',
  },
  {
    entries: ['.', './text'],
    names: ['TextTooLargeError', 'compareCodeUnits', 'decodeTextContent'],
    reason: 'the root mirrors the pure content-decoding seam: it reaches no I/O',
  },
  {
    entries: ['.', './zod'],
    names: [
      'ZodTypeNames',
      'getZodTypeName',
      'isZodNullable',
      'isZodOptional',
      'isZodType',
      'unwrapZodType'
    ],
    reason: 'the root re-exports the whole dependency-free zod introspection module',
  },
  {
    entries: ['.', './glob'],
    names: ['globMagicRemainder', 'isGlob', 'staticGlobBase'],
    reason: 'the root re-exports the whole pure glob-pattern module: it reaches node:path only',
  },
  {
    entries: ['.', './archive'],
    names: ['ARCHIVE_ENTRY_UNREADABLE_CODE', 'ARCHIVE_REFUSED_CODE'],
    reason: 'a consumer that loads no archive reader still names the two refusal codes (the readers stay behind ./archive)',
  },
];

const PACKAGE_DIR = resolveFromImportMeta(import.meta.url, '..');

/** The `exports` keys whose types path maps to a `src/<name>.ts`, root excluded. */
function publishedSubpathsWithSource(): string[] {
  const manifest = JSON.parse(readFileSync(`${PACKAGE_DIR}/package.json`, 'utf8')) as { exports: Record<string, { types?: string }> };
  return Object.entries(manifest.exports)
    .filter(([key, entry]) => key !== '.' && /^\.\/dist\/[\w-]+\.d\.ts$/u.test(entry.types ?? ''))
    .map(([key]) => key)
    .sort(compareCodeUnits);
}

/** Each published entry's module, loaded by its `exports` key (a literal specifier per entry: the bundler cannot resolve a computed one). */
const LOADERS: Readonly<Record<string, () => Promise<Record<string, unknown>>>> = {
  '.': async () => await import('../src/index.js'),
  './archive': async () => await import('../src/archive.js'),
  './crawl': async () => await import('../src/crawl.js'),
  './git': async () => await import('../src/git.js'),
  './glob': async () => await import('../src/glob.js'),
  './io': async () => await import('../src/io.js'),
  './path': async () => await import('../src/path.js'),
  './process': async () => await import('../src/process.js'),
  './recorded-calls': async () => await import('../src/recorded-calls.js'),
  './reduce-outcomes': async () => await import('../src/reduce-outcomes.js'),
  './testing': async () => await import('../src/testing.js'),
  './text': async () => await import('../src/text.js'),
  './yaml': async () => await import('../src/yaml.js'),
  './zod': async () => await import('../src/zod.js'),
};

/** Load a published entry's module namespace by its `exports` key. */
async function loadEntry(key: string): Promise<Record<string, unknown>> {
  const load = LOADERS[key];
  if (load === undefined) throw new Error(`no loader for the published entry ${key}`);
  return await load();
}

describe('@vibe-agent-toolkit/utils subpath export surfaces', () => {
  it('pins every published subpath that has a source module, and no other', () => {
    expect(Object.keys(PINNED).sort(compareCodeUnits)).toEqual(publishedSubpathsWithSource());
  });

  it.each(Object.keys(PINNED))('%s exports exactly the recorded set, sorted', async (key) => {
    expect(findBarrelDrift(await loadEntry(key), PINNED[key] ?? [])).toEqual({ added: [], removed: [], unsorted: [] });
  });

  it('goes red when a recorded set is emptied', async () => {
    const drift = findBarrelDrift(await loadEntry('./zod'), []);
    expect(drift.added).toEqual([...ZOD_EXPORTS]);
  });
});

describe('@vibe-agent-toolkit/utils entries are disjoint', () => {
  it('no runtime name is exported by two entries except the declared mirrors', async () => {
    const homes = new Map<string, string[]>();
    for (const key of ['.', ...Object.keys(PINNED)]) {
      for (const name of Object.keys(await loadEntry(key))) homes.set(name, [...(homes.get(name) ?? []), key]);
    }
    const declared = new Map<string, string>();
    for (const mirror of MIRRORS) for (const name of mirror.names) declared.set(name, [...mirror.entries].sort(compareCodeUnits).join(' + '));
    const undeclared = [...homes]
      .filter(([, entries]) => entries.length > 1)
      .filter(([name, entries]) => declared.get(name) !== [...entries].sort(compareCodeUnits).join(' + '))
      .map(([name, entries]) => `${name}: ${entries.join(' + ')}`);
    const stale = [...declared].filter(([name, pair]) => [...(homes.get(name) ?? [])].sort(compareCodeUnits).join(' + ') !== pair).map(([name]) => name);
    expect({ undeclared, stale }).toEqual({ undeclared: [], stale: [] });
  });

  it('declares every mirror once, each with its reason', () => {
    const pairs = MIRRORS.map((mirror) => mirror.entries.join(' + '));
    expect(new Set(pairs).size).toBe(pairs.length);
    for (const mirror of MIRRORS) expect(mirror.reason.length).toBeGreaterThan(0);
  });
});
