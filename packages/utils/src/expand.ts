/**
 * @vibe-agent-toolkit/utils/expand
 *
 * The files a pattern names in one directory. Its own entry because it is the only one that reaches
 * `glob`: a consumer of anything else never loads it.
 *
 * Which of the two directory searches to use:
 *
 * - `expandFilePattern` answers "what is in this directory": a file git ignores, a build's output and
 *   a file reached through a linked directory all count. For a pattern an author wrote about files
 *   they mean to use, or for a tree that was built or installed.
 * - `crawlDirectory` (`./crawl`) answers "which files belong to this project": ignore rules apply, and
 *   what it does with a directory it cannot list is the caller's choice.
 *
 * `filePatternReach` tells, reading nothing, where the first one's answers can be: what to watch.
 */

export { expandFilePattern, filePatternReach, type UnreadablePathRuling } from './io/expand/primitives.js';
