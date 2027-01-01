/**
 * Every published subpath's runtime export set: a ratchet, both ways, the same one
 * `barrel-exports.test.ts` applies to the `.` barrel (reaction rules: `findBarrelDrift` in
 * `packages/dev-tools/src/pin-barrel-exports.ts`), plus the rule that makes the entries one
 * namespace: no name, runtime or type, is exported by two entries, except the declared mirrors.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { findBarrelDrift } from '../../dev-tools/src/pin-barrel-exports.js';
import { compareCodeUnits } from '../src/compare-code-units.js';

import { declarationEntries, declaredNamesByEntry, PACKAGE_DIR } from './declared-exports.js';

const IO_EXPORTS = [
  'ASSET_REFERENCE_UNREADABLE_CODE',
  'ASSET_REFERENCE_UNRESOLVED_CODE',
  'CACHE_ENV',
  'COPY_LINK_ESCAPES_SOURCE_CODE',
  'CopyLinkEscapesSourceError',
  'DIRECTORY_WALK_REVISITED_CODE',
  'DirectorySpellingIndex',
  'DirectoryWalkRevisitedError',
  'ENV_NAMES',
  'EXTENT_SOURCE_ENV',
  'FollowedWalk',
  'FsLookupCache',
  'GIT_SPAWNS_ENV',
  'HOST_PATH_FLAVOR',
  'INVENTORY_CRAWL_ENV',
  'IO_TIMING_ENV',
  'MAX_DECODABLE_BYTES',
  'NON_ABSOLUTE_ANY_PLATFORM_RE',
  'NON_BARE_SPECIFIER_RE',
  'PARSE_TIMING_SPLIT_ENV',
  'PROJECTION_STORE_ENV',
  'REDUCE_OUTCOMES_ENV',
  'TEMP_DIR_OUTSIDE_TMPDIR_CODE',
  'TEST_EVICT_REDUCE_BEFORE_COPY_ENV',
  'TEST_EVICT_ROW_SET_BEFORE_DECLARED_READ_ENV',
  'TEST_EVICT_ROW_SET_ENV',
  'TEST_FAIL_REDUCE_WRITE_ENV',
  'TEST_STORE_FAULT_ENV',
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
  'assumeProjectRoot',
  'canonicalPath',
  'changeDirectory',
  'chmod',
  'contentAnswer',
  'copyRegularFile',
  'copyTree',
  'createSymlink',
  'createSymlinkAsync',
  'currentDirectory',
  'direntKindFollowing',
  'direntKindFollowingSync',
  'disposeTempDir',
  'disposeTempDirAfterFailure',
  'disposeTempDirSync',
  'dynamicImportPath',
  'ensureTimingDirectory',
  'entryIdentities',
  'entryPresentAs',
  'entryPresentIn',
  'envSnapshot',
  'exceedsDecodableLength',
  'existsSync',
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
  'homeDirectory',
  'isInsideByIdentity',
  'isLinkChainRefusedError',
  'isParkedTreeEntry',
  'isTreeChangeResidue',
  'isUnderRoot',
  'isWithinUnder',
  'libraryCall',
  'lstat',
  'lstatSync',
  'makeDirectoryUnder',
  'markVatCacheRoot',
  'mkdir',
  'mkdirSync',
  'mkdirSyncReal',
  'mkdirSyncRealAs',
  'mkdtemp',
  'modelCacheDirectory',
  'normalizePath',
  'normalizeTimingDirectory',
  'normalizedTmpdir',
  'openForReading',
  'openForReadingSync',
  'openOnceSync',
  'opendirNamesSync',
  'operatorEnvironment',
  'operatorUserName',
  'outside',
  'pathPresent',
  'pathSpellingFrom',
  'planTreeChanges',
  'proveTreeReadable',
  'readDecodableBytes',
  'readEnv',
  'readFile',
  'readFileForText',
  'readFileSync',
  'readOperatorEnv',
  'readRegularFile',
  'readTextContent',
  'readTextContentSync',
  'readTimingProcess',
  'readdir',
  'readdirSync',
  'readlink',
  'readlinkSync',
  'realpath',
  'realpathNative',
  'realpathNativeSync',
  'realpathRowFrom',
  'realpathSync',
  'recogniseVatCacheRoot',
  'refuseEscapingLinks',
  'refuseSharedTempState',
  'rename',
  'renameFileAtomic',
  'renameFileAtomicAs',
  'replaceFile',
  'requireConfirmedAbsent',
  'requireFollowedStat',
  'requireFollowedStatSync',
  'requireTestScratch',
  'resetProjectRootCaches',
  'resolveAssetReference',
  'resolveFromImportMeta',
  'resolvePackage',
  'rm',
  'rmSync',
  'rmdir',
  'sameEntry',
  'setEnv',
  'spellingWalkRoot',
  'stat',
  'statSync',
  'statWalkedTo',
  'symlink',
  'symlinkCapability',
  'symlinkSync',
  'tempDirectoryName',
  'transientRefusalClause',
  'treeChain',
  'treeContainment',
  'unlink',
  'unlinkSync',
  'untrustedLinkRefusal',
  'untrustedTextRefusal',
  'vatCacheRoot',
  'vatLinkCacheDirectory',
  'walkedPlaceSync',
  'win32FoldedName',
  'withPlaceKindSnapshot',
  'withTempDir',
  'withWalkPlaceKindSnapshot',
  'withoutPlaceKindSnapshot',
  'writeFile',
  'writeFileSync',
  'writeFileUnder',
  'writeTimingDump',
];

const PROCESS_EXPORTS = [
  'AuthPreflightError',
  'CommandExecutionError',
  'REPEAT_SIGNAL_WINDOW_MS',
  'REPORT_OUTPUT',
  'STANDARD_ERROR',
  'STANDARD_OUTPUT',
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
  'installSqliteWarningFilter',
  'isEntrypoint',
  'isPathLike',
  'isProtectedName',
  'isTerminatingSignal',
  'isToolAvailable',
  'killAllActiveClaudeChildren',
  'killProcessTree',
  'makeStdioBlocking',
  'observeContinueSignal',
  'openAhead',
  'openChildOutput',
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
  'spawn',
  'spawnHardened',
  'spawnHeadlessClaude',
  'spawnSync',
  'startWorker',
  'stopChild',
  'whenStandardInputEnds',
  'windowsShellQuote',
  'writeOutput',
];

const PATH_EXPORTS = [
  'PathEscapesRootError',
  'getRelativePath',
  'hasParentTraversalSegment',
  'isAbsoluteAnyPlatform',
  'isAbsolutePath',
  'isSingleFsSegment',
  'issueLocation',
  'nodeModulesAbove',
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
  'judgingProject',
  'loadGitignoreRules',
  'nonInteractiveGitOverrides',
  'openGitObjectReaders',
  'parseBatchHeader',
  'parseGitUrl',
  'peekGitTreeSnapshot',
  'runGit',
  'runGitBytes',
  'runGitOrThrow',
  'shippingFindings',
  'shippingRefusalText',
  'shippingRefusalWords',
  'whetherEachShips',
  'whetherShips',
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
  'Composer',
  'Document',
  'Parser',
  'YAMLError',
  'YAML_EDIT_INPUT_REFUSED_CODE',
  'isAlias',
  'isCollection',
  'isMap',
  'isNode',
  'isScalar',
  'isSeq',
  'parse',
  'parseDocument',
  'stringify',
  'updateYamlIn',
  'verifyConfinedYamlEdit',
  'visit',
];

const WORKER_IO_EXPORTS = [
  'deferWorkerIo',
  'giveBackWorkerIo',
  'ioIsTimed',
  'settleWorkerIo',
  'takeWorkerIo',
] as const;

const TESTING_EXPORTS = [
  'CANNOT_DENY_READS',
  'EMPTY_WORKER_IO',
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
  '__timeIoForTest',
  '__workerIoTimedForTest',
  '__writeCrawlTimingDumpForTest',
  'absenceObservations',
  'archiveEntriesOfDirectory',
  'archiveFixture',
  'atLeastTierTimeout',
  'buildHostileTree',
  'buildPathSubstitutions',
  'countersMoved',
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
  'impersonateHost',
  'injectedErrnoError',
  'installFaultFs',
  'ioBesideProject',
  'ioMovedBy',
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
  'selfSignedCert',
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
  'workerIoText',
  'zipFixture',
];

const NET_EXPORTS = ['NO_REQUEST_MADE', 'NetError', 'fetch', 'isKeyText', 'retryAfterMs', 'withoutKey'];

const SQLITE_EXPORTS = ['holdSqliteLock', 'isSqliteContended', 'openDatabase', 'openMemoryDatabase', 'sqlitePrimaryResultCode'];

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

const EXPAND_EXPORTS = ['expandFilePattern'];

/**
 * The runtime export set of every published subpath that has a source module, keyed by the subpath
 * as `package.json` `exports` spells it. The root `.` is pinned by `barrel-exports.test.ts`.
 */
const PINNED: Readonly<Record<string, readonly string[]>> = {
  './archive': ARCHIVE_EXPORTS,
  './crawl': CRAWL_EXPORTS,
  './expand': EXPAND_EXPORTS,
  './git': GIT_EXPORTS,
  './glob': GLOB_EXPORTS,
  './io': IO_EXPORTS,
  './net': NET_EXPORTS,
  './path': PATH_EXPORTS,
  './process': PROCESS_EXPORTS,
  './recorded-calls': RECORDED_CALLS_EXPORTS,
  './reduce-outcomes': REDUCE_OUTCOMES_EXPORTS,
  './sqlite': SQLITE_EXPORTS,
  './testing': TESTING_EXPORTS,
  './text': TEXT_EXPORTS,
  './worker-io': WORKER_IO_EXPORTS,
  './yaml': YAML_EXPORTS,
  './zod': ZOD_EXPORTS,
};

/**
 * The TYPE-only export set of every published entry, read from its built `.d.ts` (a name that is also
 * a runtime value is pinned above). Same ratchet, both ways, and the same disjointness rule as the
 * runtime names: one home per name, the declared mirrors excepted.
 */
const TYPE_PINNED: Readonly<Record<string, readonly string[]>> = {
  '.': [
    'CrawlDriverStratum',
    'CrawlStratum',
    'CrawlTimingDump',
    'CrawlTimingEntry',
    'CrawlTimingProcess',
    'DecodedText',
    'DirentKind',
    'EncodingSource',
    'FollowedKind',
    'ForbiddenWorkCountPolicy',
    'FsFaultClass',
    'FsFaultContext',
    'FsFaultFacts',
    'FsSide',
    'GitSpawn',
    'GitSpawnDump',
    'IoCounter',
    'IoIntent',
    'IoIntentEntry',
    'IoIntentList',
    'LoggedGitSpawn',
    'SideOfPath',
    'SkillScope',
    'SkillTarget',
    'SourceOrigin',
    'TextEncoding',
    'TextProvenance',
    'WorkCounter',
    'WorkCounterDump',
    'WorkCounterRole',
    'ZodTypeName',
  ],
  './archive': [
    'ArchiveEntry',
    'ArchiveEntryKind',
    'ArchiveExtractOptions',
    'ArchiveFormat',
    'ArchiveLimits',
    'ArchiveReadOptions',
    'ArchiveRefusalReason',
    'ArchiveSource',
    'EntryRefusal',
    'OpenedArchive',
  ],
  './crawl': [
    'CrawlOptions',
    'DirectoryRefusal',
    'RefuseListingContext',
    'UnreadablePolicy',
  ],
  './expand': ['UnreadablePathRuling'],
  './git': [
    'BatchFrame',
    'BatchHeader',
    'GitBytesRunResult',
    'GitChangeKind',
    'GitChangedFile',
    'GitChangedFilesRefusalKind',
    'GitChangedFilesResult',
    'GitHiddenEntry',
    'GitMember',
    'GitMemberKeyKind',
    'GitMembers',
    'GitNoAnswer',
    'GitNoAnswerCode',
    'GitObjectReaders',
    'GitObjectReadersOptions',
    'GitRunOptions',
    'GitRunResult',
    'GitSnapshotEntry',
    'GitSnapshotFailure',
    'GitSnapshotOutcome',
    'GitTrackerInitOptions',
    'GitTreeKey',
    'GitTreeKeyFailure',
    'GitTreeKeyOutcome',
    'GitTreeSnapshot',
    'GitVersion',
    'LfsPointer',
    'LfsReading',
    'NonInteractiveGitOverrides',
    'ParsedGitUrl',
    'ShippingAnswer',
    'ShippingQuestion',
    'ShippingRefusal',
  ],
  './glob': [],
  './io': [
    'AbsenceCause',
    'ApplyOptions',
    'ApplyOutcome',
    'ApplyResult',
    'CacheRootRecognition',
    'ComponentMatch',
    'ConfirmationContext',
    'ConfirmationProbe',
    'Containment',
    'CopyOnto',
    'CopyRegularFileOptions',
    'CopyTreeOptions',
    'CountedReader',
    'CountedReaderSync',
    'EntryContainment',
    'EntryKind',
    'EntrySameness',
    'EnvName',
    'FileContents',
    'FilenameMatch',
    'FollowedPathKind',
    'FsBoundary',
    'FsRoots',
    'Identity',
    'IoPurpose',
    'LinkContainmentCheck',
    'LinkPolicy',
    'ListOptions',
    'OperatorEnvPurpose',
    'Ownership',
    'OwnershipVerdict',
    'PathProbe',
    'PathSpelling',
    'PathSpellingRequest',
    'PathSpellingTable',
    'PlainList',
    'PlainStat',
    'PlannedAction',
    'PlannedChange',
    'PresenceMode',
    'ProveTreeReadableOptions',
    'RealpathFault',
    'RealpathRow',
    'RealpathTable',
    'StatOptions',
    'SymlinkCapability',
    'SymlinkType',
    'TempDirOutcome',
    'TimingProcess',
    'TreeChange',
    'TreeChangeWarning',
    'TreeFill',
    'TreePlan',
    'TreeRollbackStranded',
    'TreeWalkOptions',
    'VerifiedPrefix',
    'WriteOptions',
  ],
  './net': [
    'NetErrorCode',
    'NetReadRequest',
    'NetRequest',
    'NetResponse',
  ],
  './path': [],
  './process': [
    'AuthMechanism',
    'AuthMode',
    'AuthStatusProbe',
    'AuthStatusResult',
    'ChildOutput',
    'ChildOutputSlot',
    'ChildSpawnOptions',
    'ClaudeSpawnArgs',
    'DeclaredEnvInput',
    'DeclaredEnvResult',
    'ForwardEnvOptions',
    'KillProcessTreeOptions',
    'KillableChild',
    'OpensAhead',
    'ParsedTranscript',
    'ResolveAuthOptions',
    'ResolvedAuth',
    'SafeExecOptions',
    'SafeExecResult',
    'SpawnHeadlessOptions',
    'SpawnResult',
    'StdioBlockingResult',
    'TerminatingSignal',
    'TerminatingSignalCleanup',
    'TerminatingSignalGuard',
  ],
  './recorded-calls': [
    'CallAnswer',
    'CallAnswers',
    'CallRecorder',
    'RecordedCall',
    'RecordedCalls',
  ],
  './reduce-outcomes': [],
  './sqlite': ['SqliteLockHold'],
  './testing': [
    'AbsenceObservation',
    'AbsenceRows',
    'AbsenceSignature',
    'ArchiveFixtureEntry',
    'EachTestHooks',
    'FaultFsSession',
    'FaultFsSpec',
    'FaultRule',
    'FaultSpec',
    'FsApi',
    'FsCall',
    'FsOpFamily',
    'HostRequest',
    'HostileArchiveRow',
    'HostileTree',
    'HostileTreePerTest',
    'ImpersonatedHost',
    'InjectedErrno',
    'LfsFixtureRepo',
    'NormalizeContext',
    'PathSubstitution',
    'RefusableAsyncFsMethod',
    'RefusableSyncFsMethod',
    'RemoveScratchDirOptions',
    'ReplantableCorpus',
    'SnapshotEntry',
    'SnapshotOptions',
    'SnapshotRewrite',
    'StatRewrite',
    'TempCorpus',
    'TreeSnapshot',
    'WorkSpent',
  ],
  './text': [
    'DecodedText',
    'EncodingSource',
    'TextEncoding',
    'TextProvenance',
  ],
  './worker-io': [
    'WorkerIo',
  ],
  './yaml': [
    'Node',
    'YamlPath',
    'YamlScalarValue',
  ],
  './zod': [
    'ZodTypeName',
  ],
};

/**
 * Names the root `.` deliberately exports as well as a subpath, each with the reason. The root
 * mirrors a pure subpath so a consumer that loads nothing else still has the name; every other
 * overlap is one name with two homes, and the disjointness test refuses it.
 */
const MIRRORS: ReadonlyArray<{
  readonly entries: readonly [string, string];
  readonly names: readonly string[];
  /** The mirrored names that are TYPE-only, declared the same way (an empty list when there are none). */
  readonly types: readonly string[];
  readonly reason: string;
}> = [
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
      'nodeModulesAbove',
      'relativeEscapesRoot',
      'safePath',
      'toAbsolutePath',
      'toForwardSlash',
      'toForwardSlashAnyPlatform',
      'toNfc'
    ],
    types: [],
    reason: 'the root re-exports the whole pure path module: it reaches node:path only',
  },
  {
    entries: ['.', './text'],
    names: ['TextTooLargeError', 'compareCodeUnits', 'decodeTextContent'],
    types: ['DecodedText', 'EncodingSource', 'TextEncoding', 'TextProvenance'],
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
    types: ['ZodTypeName'],
    reason: 'the root re-exports the whole dependency-free zod introspection module',
  },
  {
    entries: ['.', './glob'],
    names: ['globMagicRemainder', 'isGlob', 'staticGlobBase'],
    types: [],
    reason: 'the root re-exports the whole pure glob-pattern module: it reaches node:path only',
  },
  {
    entries: ['.', './archive'],
    names: ['ARCHIVE_ENTRY_UNREADABLE_CODE', 'ARCHIVE_REFUSED_CODE'],
    types: [],
    reason: 'a consumer that loads no archive reader still names the two refusal codes (the readers stay behind ./archive)',
  },
];

/** The `exports` keys that map to a built module, root excluded. */
function publishedSubpathsWithSource(): string[] {
  return declarationEntries().filter(({ key }) => key !== '.').map(({ key }) => key);
}

/** Each published entry's module, loaded by its `exports` key (a literal specifier per entry: the bundler cannot resolve a computed one). */
const LOADERS: Readonly<Record<string, () => Promise<Record<string, unknown>>>> = {
  '.': async () => await import('../src/index.js'),
  './archive': async () => await import('../src/archive.js'),
  './crawl': async () => await import('../src/crawl.js'),
  './expand': async () => await import('../src/expand.js'),
  './git': async () => await import('../src/git.js'),
  './glob': async () => await import('../src/glob.js'),
  './io': async () => await import('../src/io.js'),
  './net': async () => await import('../src/net.js'),
  './path': async () => await import('../src/path.js'),
  './process': async () => await import('../src/process.js'),
  './recorded-calls': async () => await import('../src/recorded-calls.js'),
  './reduce-outcomes': async () => await import('../src/reduce-outcomes.js'),
  './sqlite': async () => await import('../src/sqlite.js'),
  './testing': async () => await import('../src/testing.js'),
  './text': async () => await import('../src/text.js'),
  './worker-io': async () => await import('../src/worker-io.js'),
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

describe('@vibe-agent-toolkit/utils type exports, read from the built declarations', () => {
  const declared = declaredNamesByEntry();

  it('reads every published entry, the root included', () => {
    expect([...declared.keys()].sort(compareCodeUnits)).toEqual(['.', ...Object.keys(PINNED)].sort(compareCodeUnits));
  });

  it.each(Object.keys(TYPE_PINNED))('%s exports exactly the recorded type set, sorted', (key) => {
    const actual = declared.get(key)?.typeOnly ?? [];
    const pinned = TYPE_PINNED[key] ?? [];
    expect({
      added: actual.filter((name) => !pinned.includes(name)),
      removed: pinned.filter((name) => !actual.includes(name)),
      unsorted: pinned.filter((name, index) => name !== [...pinned].sort(compareCodeUnits)[index]),
    }).toEqual({ added: [], removed: [], unsorted: [] });
  });

  it('pins the types of every entry, and no other', () => {
    expect(Object.keys(TYPE_PINNED).sort(compareCodeUnits)).toEqual([...declared.keys()].sort(compareCodeUnits));
  });

  it('no name, runtime or type, is exported by two entries except the declared mirrors', () => {
    const homes = new Map<string, string[]>();
    for (const [key, { all }] of declared) for (const name of all) homes.set(name, [...(homes.get(name) ?? []), key]);
    const declaredMirrors = new Map<string, string>();
    for (const mirror of MIRRORS) {
      for (const name of [...mirror.names, ...mirror.types]) declaredMirrors.set(name, [...mirror.entries].sort(compareCodeUnits).join(' + '));
    }
    const pairOf = (name: string): string => [...(homes.get(name) ?? [])].sort(compareCodeUnits).join(' + ');
    const undeclared = [...homes]
      .filter(([, entries]) => entries.length > 1)
      .filter(([name]) => declaredMirrors.get(name) !== pairOf(name))
      .map(([name, entries]) => `${name}: ${entries.join(' + ')}`);
    const stale = [...declaredMirrors].filter(([name, pair]) => pairOf(name) !== pair).map(([name]) => name);
    expect({ undeclared, stale }).toEqual({ undeclared: [], stale: [] });
  });

  it('declares each mirrored type as type-only on both of its entries', () => {
    for (const mirror of MIRRORS) {
      for (const entry of mirror.entries) {
        const typeOnly = declared.get(entry)?.typeOnly ?? [];
        for (const name of mirror.types) expect(typeOnly, `${name} on ${entry}`).toContain(name);
      }
    }
  });
});

describe('the root barrel carries no io names', () => {
  it('src/index.ts names no ./io module in any export or import specifier', () => {
    const source = readFileSync(`${PACKAGE_DIR}/src/index.ts`, 'utf8');
    const specifiers = [...source.matchAll(/\bfrom\s+'([^']+)'|\bimport\s+'([^']+)'/gu)].map((match) => match[1] ?? match[2] ?? '');
    expect(specifiers.length).toBeGreaterThan(0);
    expect(specifiers.filter((specifier) => /^\.\/io(\/|\.js$)/u.test(specifier))).toEqual([]);
  });
});
