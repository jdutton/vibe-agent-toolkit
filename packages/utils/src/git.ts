/**
 * @vibe-agent-toolkit/utils/git
 *
 * Git primitives for build guards and gates: command execution, root discovery,
 * tracked-file enumeration, tree snapshots, gitignore evaluation, and git URL
 * parsing. Node-only — shells out to `git` and reads the filesystem.
 *
 * This is the ONLY published route to `runGit`. `safeExecSync`/`safeExecResult`
 * on `./process` refuse the `git` binary outright and point here, so a caller
 * that wants git gets the scrubbed environment rather than the ambient one by
 * construction. The scrub itself, and dirty-corrected tree snapshots, come from
 * `@vibe-validate/git`.
 *
 * The re-exports below are explicit rather than `export *` on purpose. A
 * blanket re-export surfaced TWO root finders under two names — `gitFindRoot`
 * and a `findGitRoot` alias whose entire body was `return gitFindRoot(startDir)`
 * — which guarantees half of all adopters reach for each.
 *
 * Curating this entry alone only moved the coin flip: `findGitRoot` stayed on
 * the `.` barrel, the entry with the most consumers, so both names remained
 * reachable from one import. The alias is now DELETED (pre-1.0 policy: remove
 * old code rather than maintain two APIs). `gitFindRoot` is the only root
 * finder in the package.
 */

// `gitIsMissing` is deliberately NOT here: classify git's silence through `gitNoAnswerFor` or, for a
// snapshot, `gitSnapshotFailureOf` — the one classifier — so no caller decides the cause with its own sentence.
export {
  OBJECT_READ_ENV,
  runGit,
  runGitBytes,
  runGitOrThrow,
  type GitBytesRunResult,
  type GitRunOptions,
  type GitRunResult,
} from './io/git/git-run.js';
export {
  GIT_CHANGED_FILES_KIND_BY_CODE,
  gitChangedFiles,
  type GitChangedFile,
  type GitChangedFilesRefusalKind,
  type GitChangedFilesResult,
  type GitChangeKind,
} from './io/git/git-changed-files.js';
export { batchCheckOf, frameBatchRecord, parseBatchHeader, type BatchFrame, type BatchHeader } from './git-cat-file.js';
export { gitFindRoot } from './io/git/git-root.js';
export { gitLsFiles, gitLsOthers, isGitIgnored } from './io/git/git-utils.js';
export { type ShippingAnswer, shippingFindings, type ShippingQuestion, type ShippingRefusal, shippingRefusalText, shippingRefusalWords, whetherEachShips, whetherShips } from './io/git/may-ship.js';
export { judgingProject } from './io/git/judging-project.js';
export { gitLinksCheckedOutAsFiles } from './io/git/git-index-links.js';
export {
  GIT_FAILED_CODE,
  GIT_NO_ANSWER_CODE,
  GIT_NOT_FOUND_CODE,
  GIT_SNAPSHOT_INDEX_HIDES_CODE,
  GIT_SNAPSHOT_REFUSED_CODE,
  GIT_SNAPSHOT_UNREADABLE_CODE,
  gitNoAnswerError,
  gitNoAnswerFor,
  gitSnapshotError,
  gitSnapshotFailureOf,
  type GitNoAnswer,
  type GitNoAnswerCode,
} from './git-no-answer.js';
// The listings' REQUIRED `unreadable` option is typed on `./crawl` (`UnreadablePolicy`,
// `RefuseListingContext`): one home per name, and the class and every settler live there.
export {
  freshGitTreeSnapshot,
  gitTreeSnapshot,
  peekGitTreeSnapshot,
  withGitSnapshotCache,
  type GitHiddenEntry,
  type GitSnapshotEntry,
  type GitSnapshotFailure,
  type GitSnapshotOutcome,
  type GitTreeKey,
  type GitTreeKeyFailure,
  type GitTreeKeyOutcome,
  type GitTreeSnapshot,
  type LfsPointer,
  type LfsReading,
} from './io/git/git-snapshot.js';
export { freshGitTreeKey, gitSnapshotAbsentEntries, gitTreeKey } from './git-tree-key.js';
export {
  GitObjectMissingError,
  GitObjectReadError,
  openGitObjectReaders,
  type GitObjectReaders,
  type GitObjectReadersOptions,
  type GitVersion,
} from './io/git/git-object-reader.js';
export { gitMembersOf, type GitMember, type GitMemberKeyKind, type GitMembers } from './io/git/git-members.js';
export { loadGitignoreRules } from './io/git/gitignore-checker.js';
export { GitTracker, type GitTrackerInitOptions } from './io/git/git-tracker.js';
export {
  isGitUrl,
  nonInteractiveGitOverrides,
  parseGitUrl,
  type NonInteractiveGitOverrides,
  type ParsedGitUrl,
} from './git-url.js';
