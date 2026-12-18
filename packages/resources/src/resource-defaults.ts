/**
 * The default resource globs, in a leaf module so the data-claim decider can read the default exclude
 * without importing the registry. Imports only the crawl glob constants.
 */

import { BUILD_OUTPUT_GLOBS, NEVER_CONTENT_GLOBS } from '@vibe-agent-toolkit/utils/crawl';

/**
 * The file kinds a resource crawl treats as resources when the caller supplies
 * no `include` patterns of its own.
 *
 * ONE home, deliberately exported: a caller that needs to NARROW the default
 * scan (the CLI scopes these to a subtree when `vat resources validate <path>`
 * is given a path argument) must derive its patterns from this list rather than
 * restate it — two copies would silently disagree the moment a new extension is
 * recognized here.
 */
export const DEFAULT_RESOURCE_INCLUDE: readonly string[] = ['**/*.md', '**/*.html', '**/*.htm'];

/**
 * What a resource crawl excludes when the caller supplies no `exclude` of its own:
 * only what can never be authored content (`NEVER_CONTENT_GLOBS` — dependencies, git
 * internals, worktree copies, a build's staging residue) and build output. Not
 * `coverage/` or `.turbo/`, which an author may name a directory. A caller's
 * `exclude` REPLACES it; spread this to keep it. Exported for the same reason as
 * {@link DEFAULT_RESOURCE_INCLUDE}: one home, never a restated copy.
 */
export const DEFAULT_RESOURCE_EXCLUDE: readonly string[] = Object.freeze([...NEVER_CONTENT_GLOBS, ...BUILD_OUTPUT_GLOBS]);
