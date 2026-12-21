/**
 * The `.` barrel's runtime export set — a ratchet, both ways. How to react when
 * this fails is written on `findBarrelDrift` in
 * `packages/dev-tools/src/pin-barrel-exports.ts`; in one line: a removal is a
 * breaking change (restore it, or record it in CHANGELOG.md), an addition is
 * deliberate and needs a consumer outside this package before it is added here.
 */

import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { findBarrelDrift } from '../../dev-tools/src/pin-barrel-exports.js';

// This list and `subpath-purity.test.ts`'s `index.ts` row are two halves of one
// rule: a module that brings a third-party dependency — directly, or
// transitively through anything it imports — belongs on a subpath. Adding such
// a name here reddens the purity row, and the fix is a subpath entry, not a
// longer list. Names whose modules reach only `node:*` are the ones this list
// is for. Test scaffolding (the temp-dir suite family, the fs-refusal fakes,
// the crawl-timing `__*ForTest` seams) is on `./testing`, never here.
const BARREL_EXPORTS = [
  'ARCHIVE_ENTRY_UNREADABLE_CODE',
  'ARCHIVE_REFUSED_CODE',
  'CRAWL_BLOB_POPULATE_ID',
  'CRAWL_CLOSURE_CONTRIBUTE_ID',
  'CRAWL_CLOSURE_RESOLVE_ID',
  'CRAWL_PASS_INSIDE',
  'CRAWL_REGISTRY_ADMIT_ID',
  'CRAWL_REGISTRY_ENUMERATE_ID',
  'CRAWL_REGISTRY_ID_PREFIX',
  'CRAWL_REGISTRY_RESOLVE_LINKS_ID',
  'CRAWL_SHARED_GIT_TRACKER_ID',
  'CRAWL_STORE_READ_ID',
  'CRAWL_STORE_WRITE_ID',
  'CRAWL_STRATA',
  'CRAWL_WALKER_GITIGNORE_ID',
  'CRAWL_WALKER_ID',
  'FS_CONCURRENCY',
  'FS_FAULT_CODE',
  'FS_FAULT_ERRNOS_BY_CLASS',
  'FS_SIDES',
  'FsFaultError',
  'INHERITED_GIT_ENV',
  'LINK_CHAIN_REFUSED_CODE',
  'PathEscapesRootError',
  'RAG_DATABASE_UNREADABLE_CODE',
  'RAG_INDEX_EMPTY_CODE',
  'SKILL_SCOPE_NAMES',
  'SKILL_TARGETS',
  'SKILL_TARGET_NAMES',
  'SOURCE_ORIGINS',
  'TextTooLargeError',
  'VatError',
  'WORK_COUNTER_NAMES',
  'WORK_COUNTER_ROLES',
  'ZodTypeNames',
  'appendAll',
  'archiveEntryPlace',
  'assertUnresolvableLink',
  'classifyFsFault',
  'compareCodeUnits',
  'countWork',
  'crawlTimingStart',
  'decodeTextContent',
  'decodeUtf8Exactly',
  'deepFreeze',
  'detachGitEnv',
  'direntKind',
  'errnoError',
  'everyInOrder',
  'everywhere',
  'foldedSegment',
  'forEachInOrder',
  'forbidWorkCounting',
  'forbiddenWorkCountPolicy',
  'fsFaultOf',
  'getRelativePath',
  'getZodTypeName',
  'globMagicRemainder',
  'hasParentTraversalSegment',
  'installWorkCounterDump',
  'isAbsoluteAnyPlatform',
  'isAbsolutePath',
  'isAlreadyExistsError',
  'isArchiveEntryReadRefusal',
  'isBrokenPipeError',
  'isCapacityFault',
  'isFileInTheWayError',
  'isFinalPathUnanswerableError',
  'isFsFaultError',
  'isGlob',
  'isInvalidArgumentError',
  'isLayoutFault',
  'isNoSuchEntryError',
  'isNotARegularFileError',
  'isPathAbsentError',
  'isProcessGoneError',
  'isReadOnlyFilesystemError',
  'isRenameContentionError',
  'isSingleFsSegment',
  'isSymlinkUnsupportedError',
  'isTimedOutError',
  'isUnresolvableLinkError',
  'isVatError',
  'isWouldBlockError',
  'isZodNullable',
  'isZodOptional',
  'isZodType',
  'issueLocation',
  'linkResolutionFault',
  'mapConcurrentFailingInOrder',
  'mapInOrder',
  'mapWithConcurrency',
  'memoized',
  'parseEnvBoolean',
  'parseWholeNumberAtLeast',
  'prefixMessageOnce',
  'promised',
  'readWorkCounters',
  'recordContributorInvocation',
  'recordCrawlPass',
  'recordRegistryPass',
  'recordSharedPass',
  'recordSuppressedFault',
  'refusedPathOf',
  'relativeEscapesRoot',
  'resolveSkillTarget',
  'safePath',
  'shownName',
  'sideWithin',
  'staticGlobBase',
  'suppressedFaultsOf',
  'toAbsolutePath',
  'toForwardSlash',
  'toForwardSlashAnyPlatform',
  'toNfc',
  'unwrapZodType',
  'visibleText',
  'withContributorStratum',
  'withFsFault',
  'withFsFaultSync',
  'withOuterBracket',
  'withWorkPhase',
  'workCountsObserved',
];

describe('@vibe-agent-toolkit/utils — the `.` barrel export surface', () => {
  it('exports exactly the recorded set, sorted — nothing added, dropped, or out of order', async () => {
    expect(findBarrelDrift(await import('../src/index.js'), BARREL_EXPORTS)).toEqual({ added: [], removed: [], unsorted: [] });
  });

  it('re-exports nothing from src/io/', () => {
    expect(readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8')).not.toMatch(/from '\.\/io\//u);
  });
});
