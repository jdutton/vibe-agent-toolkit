/**
 * The error codes the domain packages throw that a command maps to a refusal.
 *
 * A `VatError` says which mistake it is by its `code`. The package that throws one and the CLI's one
 * refusal map (`refusalCodeOf`) both read the constant from here, so they cannot drift, and the map,
 * which every command loads, loads none of those packages to learn a string. A code only its own
 * package reads stays there.
 */

import type { RefusalCode } from './validation-codes.js';

// Thrown by `@vibe-agent-toolkit/resources`, and by the projection backend built on it.

/** A config that exists and does not parse or validate. */
export const CONFIG_LOAD_CODE = 'CONFIG_LOAD';

/** `LinkAuthConfigError`'s code. */
export const LINK_AUTH_CONFIG_CODE = 'LINK_AUTH_CONFIG';

/** A bundle argument the project does not declare under `okf.bundles`. */
export const OKF_UNKNOWN_BUNDLE_CODE = 'OKF_UNKNOWN_BUNDLE';

/**
 * A statement the run database REFUSES to run: not a query, a second statement, placeholders that do
 * not pair with their values, or SQLite's own refusal (a name the schema lacks, an unevaluated derived
 * relation). It tells "the statement is wrong", the author's to fix, from "the store failed".
 */
export const PROJECTION_STATEMENT_REFUSED_CODE = 'PROJECTION_STATEMENT_REFUSED';

/** The code of a stored tier that could not be read (`StoreTierReadError`): the store's refusal. */
export const PROJECTION_STORE_READ_FAILED_CODE = 'PROJECTION_STORE_READ_FAILED';

// Thrown by `@vibe-agent-toolkit/claude-marketplace`.

/**
 * A Claude Code registry or settings file whose CONTENT VAT cannot use: not JSON, the wrong shape (not
 * an object, no `plugins` object, an entry with no `source`), or an entry that is not a plugin key. A
 * file the OS refuses is a classified filesystem fault (`FS_FAULT`), not this.
 */
export const CLAUDE_USER_STATE_UNREADABLE_CODE = 'CLAUDE_USER_STATE_UNREADABLE';

/** A plugin key, or a plugin name, marketplace name or version given to an install, that cannot name one entry under ~/.claude. */
export const PLUGIN_KEY_INVALID_CODE = 'PLUGIN_KEY_INVALID';

/** `ApiRequestError`'s code. */
export const API_REQUEST_CODE = 'API_REQUEST';

/** `ApiTransportError`'s code. */
export const API_TRANSPORT_CODE = 'API_TRANSPORT';

/** The code a call carries when its endpoint's key is not set: nothing was sent. */
export const ORG_API_KEY_MISSING_CODE = 'ORG_API_KEY_MISSING';

/** The code of a call this client will not make, such as one whose path leads off the API's host: nothing was sent. */
export const ORG_API_REQUEST_REFUSED_CODE = 'ORG_API_REQUEST_REFUSED';

// Thrown by `@vibe-agent-toolkit/agent-skills`.

/** A fetch-cache root or entry that another user owns: VAT will not read, replace or verify it. */
export const FETCH_CACHE_NOT_OWNED_CODE = 'FETCH_CACHE_NOT_OWNED';

/**
 * A clone that did not happen: the remote would not hand the repository over (unreachable, refused, a
 * ref it does not have, a timeout), or the commit holds a path VAT cannot name (not UTF-8).
 */
export const GIT_CLONE_FAILED_CODE = 'GIT_CLONE_FAILED';

/** A subpath the clone does not hold, absent or escaping the repo: the source WAS read, so it is a usage mistake. */
export const GIT_SUBPATH_INVALID_CODE = 'GIT_SUBPATH_INVALID';

/** The code of a `SkillSourceDigestRequiredError`. */
export const SKILL_SOURCE_DIGEST_REQUIRED_CODE = 'SKILL_SOURCE_DIGEST_REQUIRED';

/** `SkillSourceFetchError`'s code: the source's bytes could not be obtained, or are not those the declaration pinned. */
export const SKILL_SOURCE_FETCH_FAILED_CODE = 'SKILL_SOURCE_FETCH_FAILED';

/** The code of a `SkillStagingNotOwnedError`. */
export const SKILL_STAGING_NOT_OWNED_CODE = 'SKILL_STAGING_NOT_OWNED';

/** The `VatError` code of a skill source staging refuses on purpose: one holding a symlink, or a named pipe, socket or device. */
export const SKILL_SOURCE_UNREADABLE_CODE = 'SKILL_SOURCE_UNREADABLE';

/**
 * WHICH refusal each error the skill test throws for an operator-fixable reason is, keyed by its
 * code: the published `error.code` of a `vat skill test run` that could not run. The harness and the
 * CLI's one refusal lookup (`refusalCodeOf`) read it.
 *
 * - `INPUT_UNREADABLE`: an input the run must read is absent or unusable, a suite, a declared input
 *   file, a staged skill source, or a `url` source that could not be obtained.
 * - `USAGE_INVALID`: everything else the operator fixes. A `SkillBuildError` carrying a `cause` is
 *   classified by that cause, not by this row (see `SkillBuildError`).
 * - `CONFIG_INVALID`: a `test.evals` npm specifier that names nothing installed.
 * - `RUN_INCOMPLETE`: VAT's own scratch (the fetch cache, the staging) is another user's.
 *
 * A filesystem refusal is none of these: `fsFaultRefusal` decides a classified `FsFaultError`. An
 * absent or too old `claude` is `BACKEND_UNAVAILABLE`, decided by the preflight check that saw it
 * (`preflightRefusal`). A code missing from this map is `INTERNAL_ERROR`: right for the `internal`
 * classes, a defect for any other.
 */
export const SKILL_TEST_REFUSAL_BY_ERROR_CODE = {
  SKILL_TEST_BOOTSTRAP_NEEDED: 'INPUT_UNREADABLE',
  EVAL_INPUT: 'INPUT_UNREADABLE',
  [SKILL_SOURCE_UNREADABLE_CODE]: 'INPUT_UNREADABLE',
  [GIT_CLONE_FAILED_CODE]: 'INPUT_UNREADABLE',
  [SKILL_SOURCE_FETCH_FAILED_CODE]: 'INPUT_UNREADABLE',
  [SKILL_SOURCE_DIGEST_REQUIRED_CODE]: 'USAGE_INVALID',
  [FETCH_CACHE_NOT_OWNED_CODE]: 'RUN_INCOMPLETE',
  [SKILL_STAGING_NOT_OWNED_CODE]: 'RUN_INCOMPLETE',
  AUTH_PREFLIGHT: 'USAGE_INVALID',
  BUILD_HOOK: 'USAGE_INVALID',
  HARNESS_LOCATION: 'USAGE_INVALID',
  HARNESS_LOCK_BUSY: 'USAGE_INVALID',
  PROMPT_INVARIANT: 'USAGE_INVALID',
  SKILL_TEST_BUILD_FAILED: 'USAGE_INVALID',
  SKILL_TEST_DUPLICATE_STAGED_SKILL: 'USAGE_INVALID',
  SKILL_TEST_EVALS_REQUIRED: 'USAGE_INVALID',
  SKILL_TEST_EVALS_UNRESOLVED: 'CONFIG_INVALID',
  SKILL_TEST_SECURITY_ACK_MISSING: 'USAGE_INVALID',
  UNKNOWN_ENV_TOKEN: 'USAGE_INVALID',
  UNRESOLVABLE_ENV_TOKEN: 'USAGE_INVALID',
} as const satisfies Readonly<Record<string, RefusalCode>>;
