/**
 * Utilities for checking if files are gitignored.
 * Used by file-crawler and link validation.
 *
 * @deprecated This module uses pattern-based checking which doesn't respect tracked files.
 * Use git-utils.ts for authoritative git commands (gitFindRoot, isGitIgnored, gitLsFiles).
 */

import path from 'node:path';

import ignore, { type Ignore } from 'ignore';

import { isPathAbsentError } from '../../errors/errno-table.js';
import { safePath, toForwardSlash } from '../../path-core.js';
import { followedKindSync } from '../fs/link-following.js';
import { readTextContentSync } from '../fs/text-file.js';
import { withGivenRoot } from '../place/root-store.js';

/**
 * Load and parse .gitignore files from git root to baseDir.
 * Returns an ignore instance configured with all applicable .gitignore rules.
 *
 * Every read is beneath `gitRoot`, the root this call is given: a `.gitignore` above a nested root
 * (the repository's own, read for a project root inside it) is inside the repository it governs,
 * so it is classified against `gitRoot`, never counted as unintended.
 *
 * @param gitRoot - Git repository root directory
 * @param baseDir - Base directory being checked (optional, defaults to gitRoot)
 * @returns Configured ignore instance, or null if no gitignore files found
 */
export function loadGitignoreRules(gitRoot: string, baseDir?: string): Ignore | null {
  return withGivenRoot(gitRoot, () => loadRulesBeneath(gitRoot, baseDir));
}

/** {@link loadGitignoreRules} inside its given root. */
function loadRulesBeneath(gitRoot: string, baseDir: string | undefined): Ignore | null {
  const ig = ignore();
  let hasRules = false;

  // Always ignore .git directory
  ig.add('.git');
  hasRules = true;

  // Collect all directories from gitRoot to baseDir
  const dirsToCheck: string[] = [];
  let currentDir = safePath.resolve(baseDir ?? gitRoot);
  const resolvedGitRoot = safePath.resolve(gitRoot);

  // Normalize for cross-platform path comparison
  const normalizedGitRoot = toForwardSlash(resolvedGitRoot);

  while (toForwardSlash(currentDir).startsWith(normalizedGitRoot)) {
    dirsToCheck.unshift(currentDir);
    if (currentDir === resolvedGitRoot) {
      break;
    }
    currentDir = path.dirname(currentDir);
  }

  // Load .gitignore files from git root down to baseDir
  for (const dir of dirsToCheck) {
    const gitignorePath = safePath.join(dir, '.gitignore');
    // Committed content: a `.gitignore` that is a link is read only once its chain beneath the repository is.
    if (followedKindSync(gitignorePath, resolvedGitRoot) !== 'absent') {
      try {
        // Through the decoding seam. A `.gitignore` written by PowerShell's `>`
        // is UTF-16LE, and `readFileSync(p, 'utf-8')` would hand `ignore` a
        // string of NUL-interleaved garbage — every pattern silently wrong, with
        // no error anywhere.
        ig.add(readTextContentSync(gitignorePath).text);
      } catch (error) {
        // Gone between the probe and the read: no rules here. A `.gitignore`
        // the OS refuses to read (`EACCES`), or one that is a directory
        // (`EISDIR`), holds rules this checker cannot honour — and a crawl that
        // quietly proceeded without them enumerated the ignored tree with
        // nothing anywhere saying so. Those stay loud.
        if (!isPathAbsentError(error)) throw error;
      }
    }
  }

  return hasRules ? ig : null;
}

