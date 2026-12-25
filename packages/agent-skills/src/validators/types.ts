import type { SeverityCounts, ValidationConfig, ValidationIssue } from '@vibe-agent-toolkit/schema';
import type { FsSide } from '@vibe-agent-toolkit/utils';

import type { EvidenceRecord } from '../evidence/index.js';
import type { SkillTextRun } from '../skill-text-lane.js';

export interface ValidationResult {
  path: string;
  type: 'agent-skill' | 'claude-plugin' | 'marketplace' | 'registry' | 'unknown';
  /**
   * `findings` when any issue is published, `ok` when none is — derived by
   * `resultStatus(issues)` from `@vibe-agent-toolkit/schema`, the same
   * derivation `buildReport` uses, so a report built from this result cannot
   * disagree with it.
   *
   * LITERAL, not a verdict: an info-only result is `findings`. How much of it
   * is actionable is {@link ValidationResult.summary}; whether warnings fail a
   * run is the caller's gate.
   */
  status: 'ok' | 'findings';
  /** A one-line sentence for a human ("Valid plugin", "0 errors, 2 warnings, 1 info") — from `describeIssues`. Never parsed. */
  description: string;
  issues: ValidationIssue[];
  /**
   * Issue counts by resolved severity — the same name and shape the report
   * envelope publishes. REQUIRED, deliberately: this repo had five
   * "issues → status" collapses and three different answers for an info-only
   * set, every one of which resolved the ambiguous case to the reassuring one.
   * Making the counts required means a new producer cannot omit the
   * distribution. Build it with `summarizeIssues(issues)`, which derives `status` beside it.
   *
   * The human sentence that used to share this name is {@link
   * ValidationResult.description}: two meanings of `summary` in one shape is
   * how a reader takes a count for a sentence.
   */
  summary: SeverityCounts;
  metadata?: {
    name?: string;
    description?: string;
    version?: string;
    lineCount?: number;
    referenceFiles?: number;
    /** Marketplace only: every entry the manifest's `plugins` list declares. */
    pluginEntries?: number;
    /**
     * Marketplace only: the entries whose `source` is a relative path — plugins
     * the marketplace ships itself, each as the manifest wrote it. Published so
     * a consumer can resolve each one against the marketplace root and validate
     * THAT directory: a count in its place let a walk of `plugins/*` satisfy the
     * denominator by number while the declared plugin went unlooked-at, and
     * refused the co-located `source: "./"` shape, which lives in no `plugins/`.
     */
    localPluginSources?: Array<{ name: string; source: string }>;
  };
  /** Raw evidence records collected during validation. Rendered in --verbose. */
  evidence?: EvidenceRecord[];
  /**
   * Every path this validation could not read or make use of, each with the finding that says so. REQUIRED: a reader that
   * joins several results tells by it which findings are about one unread file, which no finding's code says.
   */
  unread: UnreadPart[];
  /** Validation results for transitively linked markdown files */
  linkedFiles?: LinkedFileValidationResult[];
}

/** A path that was not read, or that was read and nothing could be made of. */
export interface UnreadPart {
  /** Absolute. */
  readonly path: string;
  /** `true`: the system, or VAT, refused it. `false`: it was looked at, and it is absent, malformed or not a file. */
  readonly refused: boolean;
  /** The finding that says so, as it was filed: its severity may be resolved to another one in the result. */
  readonly issue: ValidationIssue;
}

/**
 * Validation result for a single linked markdown file (not SKILL.md)
 */
export interface LinkedFileValidationResult {
  /** Absolute path to the linked file */
  path: string;
  /** Line count of the file */
  lineCount: number;
  /** Number of links found in this file */
  linksFound: number;
  /** Number of links successfully validated */
  linksValidated: number;
  /** Issues found in this file */
  issues: ValidationIssue[];
}

export interface ValidateOptions {
  /** Path to SKILL.md file */
  skillPath: string;

  /** Root directory (for resolving relative links) */
  rootDir?: string;

  /**
   * Root that every emitted `ValidationIssue.location` is expressed relative
   * to — the ANCHOR base, not a validation-policy boundary. A batching caller
   * (`vat audit`, which spans many governing configs in one run) MUST pass its
   * invocation scan root here: otherwise each skill answers "relative to what?"
   * with its own nearest-ancestor config root and one report mixes coordinate
   * systems, letting two distinct files carry an identical `location`.
   *
   * Defaults to the same `findProjectRoot(dirname(skillPath)) ?? skill dir`
   * fallback `validateSkillForPackaging` uses, so a single-skill caller — where
   * scan root and project root coincide — needs no ceremony.
   */
  locationRoot?: string;

  /** Check for files in skill directory that aren't referenced in markdown content */
  checkUnreferencedFiles?: boolean;

  /**
   * `severity` / `allow` applied to every registry-coded issue this lane emits.
   * REQUIRED so a caller holding a config cannot silently omit it; `{}` when
   * no config governs the skill or the caller resolves severity itself.
   */
  validation: ValidationConfig;

  /**
   * The project's `resources.validation`, as the VERB resolved it: the one config
   * that settles a file not admitted (`RESOURCE_UNREADABLE`,
   * `RESOURCE_PARSE_LIMIT_EXCEEDED`, `RESOURCE_PARSE_WORKER_DIED`) — never
   * `validation` above. REQUIRED: only the verb knows which config governs the
   * run; `{}` when none does, or when the caller resolves these codes itself
   * (`vat audit`).
   */
  resourcesValidation: ValidationConfig;

  /**
   * The side of the caller's verb the skill tree is on: `source` for an author's skill, `environment`
   * for one VAT extracted into its own staging (a ZIP under $TMPDIR). REQUIRED: a fault the validator's
   * own walk raises is classified there, and only the caller knows which tree it handed over.
   */
  side: FsSide;

  /**
   * What a directory of the skill that the system will not show does, when the check for bundled resources
   * nothing links to or for unreferenced files lists it: `refuse` throws the fault, `report` files `SCAN_PATH_UNREADABLE` and goes on. REQUIRED: a verb that ships or passes the skill
   * must refuse one it did not see whole, and one that reports on it must not lose what it did see.
   */
  unreadable: 'refuse' | 'report';

  /**
   * The run the validation reads through, when the caller holds one: the SKILL.md
   * and every linked markdown file are served from its store when it holds them,
   * and every parse runs on its dispatcher. `undefined` when the caller holds
   * none: the validation holds a dispatcher of its own for the one skill, asks no
   * store, and every file it scans is a counted `skillText.noStore`.
   */
  run: SkillTextRun | undefined;
}

/**
 * Discriminated union representing different resource formats that can be validated
 */
export type ResourceFormat =
  | { type: 'claude-plugin'; path: string }
  | { type: 'marketplace'; path: string }
  | { type: 'installed-plugins-registry'; path: string; filename: string }
  | { type: 'known-marketplaces-registry'; path: string; filename: string }
  | { type: 'unknown'; path: string; reason?: string };

/**
 * One recognized manifest surface at a directory's root layer.
 *
 * Unlike {@link ResourceFormat} — which is the single-answer API used by
 * `detectResourceFormat()` — `Surface` is emitted by `enumerateSurfaces()`
 * which returns *every* manifest found in the same directory. A directory can
 * contain multiple surfaces: e.g., a skill-claude-plugin has both `agent-skill`
 * (root SKILL.md) and `claude-plugin` (.claude-plugin/plugin.json) surfaces.
 *
 * The `path` field points to the file to hand the validator: the SKILL.md path
 * for skills, the directory path for plugin/marketplace (those validators resolve
 * `<dir>/.claude-plugin/<manifest>.json` themselves).
 */
export type Surface =
  | { type: 'agent-skill'; path: string }
  | { type: 'claude-plugin'; path: string }
  | { type: 'marketplace'; path: string };
