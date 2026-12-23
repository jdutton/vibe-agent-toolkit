/**
 * @vibe-agent-toolkit/agent-skills
 * Build, validate, and package agent skills in the Agent Skills format
 */

export {
  extractH1Title,
  packageSkill,
  packageSkillInto,
  packageSkills,
  packagingConfigToPackageOptions,
  reanchorStagedResult,
  stagedPathMapper,
  ZipSizeLimitError,
  type PackageSkillOptions,
  type PackageSkillResult,
  type SkillBuildSpec,
  type SkillMetadata,
  type SkillPackageOutcome,
} from './skill-packager.js';

export {
  walkLinkGraph,
  type ExcludeRule,
  type LinkGraphResult,
  type LinkResolution,
  type WalkableRegistry,
  type WalkLinkGraphOptions,
} from './walk-link-graph.js';

// A document the crawl refused to parse, named the same way in every skill lane.
export { refusedAmong, SKILL_REACHED_REFUSAL_CONSEQUENCE } from './parse-refusal-issues.js';

// The skill extent (zones §7.3): the closure primitive under a skill's name,
// plus the translation of `SkillPackagingConfig` into the declaration that
// shapes it. Deliberately NOT a second walker — see the module note for the
// measured boundary between what the declaration expresses and what only
// `walkLinkGraph`'s ordered cascade can.
export {
  SKILL_EXTENT_CONTRIBUTOR_ID_PREFIX,
  skillExtentContributorId,
  SKILL_EXTENT_KIND,
  SKILL_REFUSED_AGENT_INSTRUCTION_FILE,
  SKILL_REFUSED_DIRECTORY_TARGET,
  SKILL_REFUSED_GITIGNORED,
  SKILL_REFUSED_NAVIGATION_FILE,
  SKILL_REFUSED_PATTERN_MATCHED,
  SKILL_REFUSED_SKILL_DEFINITION,
  SkillExtentContributor,
  skillExtentDeclaration,
} from './projection/skill-extent.js';

export {
  getResourceSubdirForFile,
  getTargetSubdir,
  CONTENT_TYPE_ROUTING_MAP,
  type PackagingTarget,
  type TargetSubdirCategory,
} from './content-type-routing.js';

export {
  applyFilesConfig,
  collectPreBuildGlobFindings,
  droppedGlobMatchesToIssues,
  explicitFilesConfigDests,
  mergeFilesConfig,
  preBuildGlobFindingsToIssues,
  skippedGlobMatchesToIssues,
  type AllRefusedGlobEntry,
  type AppliedFilesConfig,
  type ApplyFilesConfigOptions,
  type DroppedGlobMatch,
  type PreBuildGlobFindings,
  type UnmatchedGlobEntry,
  type UnreadableGlobPath,
} from './files-config.js';

export {
  AgentSkillFrontmatterJsonSchema,
  AgentSkillFrontmatterSchema,
  VATAgentSkillFrontmatterSchema,
  type AgentSkillFrontmatter,
  type VATAgentSkillFrontmatter,
} from './schemas/agent-skill-frontmatter.js';

// The one reader of an `allowed-tools:` value. The settings-compat checker in
// claude-marketplace imports it from here so it cannot drift from the compat
// detectors' reading of the same field.
export { allowedToolsOf, splitAllowedToolsList } from './schemas/allowed-tools.js';

export { MarketplaceManifestJsonSchema, MarketplaceManifestSchema, type MarketplaceManifest } from './schemas/marketplace-manifest.js';

export {
  parseFrontmatter,
  type FrontmatterResult,
} from './parsers/frontmatter-parser.js';

export { declaredSkillNameIn, readDeclaredSkillName } from './skill-identity.js';
export { hostAddedToSkillZip, skillZipLayout, type SkillZipEntry, type SkillZipLayout } from './skill-zip-layout.js';

export { type AnchorRootOptions, resolveAnchorRoot } from './validators/anchor-root.js';
export { generateFixSuggestion } from './validators/validation-utils.js';
export { detectKebabCaseViolation, type KebabCaseSurface } from './validators/kebab-case-detection.js';
export { detectMissingRecommendedFields } from './validators/plugin-recommended-fields.js';
export { detectPackagedAgentInstructionFiles } from './validators/agent-instruction-presence.js';
export {
  API_SKILL_MAX_UPLOAD_BYTES,
  describeOversizeBundle,
  formatBytes,
  // The uploader applies this same set, so both lanes weigh and send the same
  // file set. It lived here and as a matching literal in the CLI's uploader,
  // agreeing only by coincidence — which is the drift the constant's own doc
  // comment exists to prevent.
  NEVER_UPLOADED_DIR_NAMES,
  type SizedFile,
} from './validators/packaged-size-limit.js';
// The single construction site for a coded finding. Exported so a CLI lane that
// discovers a finding of its own builds it from CODE_REGISTRY like every other
// producer — a hand-rolled `{severity, code, message, fix, reference}` literal is
// how docs, runtime, and tests come to disagree.
export { materializeIssue, type MaterializeOpts } from './validators/rule-engine/index.js';
export { detectHostedIncompatibleShape } from './validators/plugin-hosted-shape.js';
export {
  deriveObservations,
  detectorFrontmatter,
  observationToIssue,
  runCompatDetectors,
  type DetectorOutput,
} from './validators/compat-detectors.js';
export { describeIssues } from './validators/describe-issues.js';
export { manifestReadFailure, type MissingManifestFinding, validateMarketplace } from './validators/marketplace-validator.js';
export { validateSkill } from './validators/skill-validator.js';
export { validate, type UnifiedValidateOptions } from './validators/unified-validator.js';
export { detectResourceFormat, enumerateSurfaces } from './validators/format-detection.js';
export {
  projectConfigOrNone,
  REGISTRY_INCLUDE,
  RunSkillRegistries,
  withSkillRegistries,
  type RunSkillRegistriesOptions,
  type SkillRegistryRuling,
} from './validators/run-skill-registries.js';
export {
  activeErrorsOf,
  activeWarningsOf,
  validateSkillForPackaging,
  type ExcludedReferenceDetail,
  type PackagingValidationResult,
  type SkillPackagingConfig,
  type SkillValidationSharedContext,
} from './validators/packaging-validator.js';
export { collectNonPortableAssetReferenceIssues, collectNonPortableCommandIssues } from './validators/portability-issues.js';
export { collectUnqualifiedMcpToolIssues } from './validators/mcp-tool-qualification.js';
export {
  readSkillDocument,
  skillNameOf,
  withSkillTextRun,
  type SkillTextRun,
} from './skill-text-lane.js';
export {
  AGENT_INSTRUCTION_FILE_PATTERNS,
  createIssue,
  isAgentInstructionBasename,
  isNavigationBasename,
  isNeverPackagedBasename,
  NAVIGATION_FILE_PATTERNS,
  NEVER_PACKAGE_IN_SKILL_BUNDLE,
  toAnyDepthGlobs,
  VALIDATION_RULES,
  VALIDATION_THRESHOLDS,
  type RuleCategory,
  type ValidationRule,
  type ValidationRuleCode,
} from './validators/validation-rules.js';
export type {
  ValidationResult,
  ValidateOptions,
  ResourceFormat,
  Surface,
} from './validators/types.js';

// Packaging refusals of a skill's own content, told apart from defects by code
export { asPackagerRefusal, isSkillPackagingInputError, SKILL_PACKAGE_CHECKS_FAILED_CODE, SKILL_PACKAGING_INPUT_INVALID_CODE, SkillPackageChecksFailedError } from './packaging-errors.js';

// Skill source primitives
export { cloneGitSource, GIT_SUBPATH_INVALID_CODE, type GitCloneResult } from './skill-source/git-clone.js';

// Unified skill-source resolution (spec §11c)
export { locateSkillSource, resolveSkillSource, type ResolveSkillSourceOptions } from './skill-source/resolve-skill-source.js';
// What `locateSkillSource` throws for an npm source spec with no version pin.
export { SKILL_SOURCE_SPEC_INVALID_CODE } from './skill-source/sources/npm-source.js';
// What `resolveSkillSource` throws for a source tree that holds a symlink (one the OS will not read is an `FsFaultError`).
export { SKILL_SOURCE_UNREADABLE_CODE, SkillSourceUnreadableError } from './skill-source/stage.js';
export type {
  SkillSource,
  ResolvedSkillSource,
  ResolveSkillSourceContext,
} from './skill-source/types.js';

// Evidence substrate
export type {
  EvidenceRecord,
  EvidenceSource,
  EvidenceConfidence,
  EvidenceLocation,
  PatternDefinition,
  Observation,
} from './evidence/index.js';
export {
  PATTERN_REGISTRY,
  anchorEvidencePath,
  buildEvidence,
  getPatternDefinition,
  assertPatternRegistered,
  deriveObservationsFromEvidence,
} from './evidence/index.js';
export type { DeriveObservationsOptions, DerivationSubject } from './evidence/index.js';

// Inventory
export type {
  AnyInventory,
  BaseInventory,
  ComponentRef,
  DeclaredList,
  HookRef,
  InstallInventory,
  InventoryProjection,
  InventorySerialized,
  LspRef,
  MarketplaceInventory,
  McpRef,
  ParseError as InventoryParseError,
  PluginInventory,
  PluginRef,
  ResolvedReference,
  SkillInventory,
} from './inventory/index.js';
export {
  isInstallInventory,
  isMarketplaceInventory,
  isPluginInventory,
  isSkillInventory,
  countInventories,
  InventorySerializedSchema,
  serializedInventory,
  unreadableParseErrors,
  detectDeclaredButMissing,
  detectMarketplacePluginSourceMissing,
  detectPresentButUndeclared,
  detectReferenceTargetMissing,
} from './inventory/index.js';

export * from './skill-test/index.js';

export { checkBrokenPackagedLinks } from './post-build-checks.js';
export {
  checkPackagedTestInput,
  conventionalSuiteProbe,
  packagedFileEntries,
  resolveTestInputDirs,
  testInputExcludeRules,
  type CheckPackagedTestInputInput,
  type ConventionalSuiteProbe,
  type DeclaredEvalSuite,
} from './test-input.js';

export {
  computeTreeCopiedSkillLocations,
  getMarketplaceOutputDir,
  getPluginOutputDir,
  pluginDirInMarketplace,
  getPluginSourceDir,
  indexPluginLocalSkills,
  listPluginSourceSkillDirs,
  listUntrackedPluginSkillDirs,
  skillNameToFsPath,
  type DistributedSkillLocation,
  type PluginLocalSkillIndex,
  type PluginSkillExclusion,
} from './plugin-distribution-layout.js';
export { LINK_GRAPH_MEMBER_GLOBS } from './link-graph-members.js';
