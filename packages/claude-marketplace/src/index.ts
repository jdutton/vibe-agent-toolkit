/**
 * @vibe-agent-toolkit/claude-marketplace
 * Claude plugin marketplace tools: compatibility analysis, provenance tracking, enterprise config
 */

export type {
  CompatibilityResult,
  CompatibilityUnchecked,
  EvidenceSource,
  ScannerOutput,
  SettingsConflict,
  SettingsConflictType,
  Target,
} from './types.js';

export { analyzeCompatibility, classifyCompatibilityFailure } from './compatibility-analyzer.js';
export type { AnalyzeCompatibilityOptions } from './compatibility-analyzer.js';

// Marketplace defaults / target resolution
export {
  readMarketplaceDefaultTargets,
  resolveEffectiveTargets,
} from './marketplace-defaults.js';

// Verdict engine
export { computeVerdicts } from './verdict-engine.js';
export type { Verdict, VerdictCode, VerdictInput } from './verdict-engine.js';

// Paths
export type { ClaudeProjectPaths, ClaudeUserPaths } from './paths/claude-paths.js';
export {
  buildClaudeUserPaths,
  getClaudeProjectPaths,
  getClaudeUserPaths,
} from './paths/claude-paths.js';
export {
  getManagedSettingsCandidatePaths,
  WINDOWS_LEGACY_MANAGED_SETTINGS_PATH,
} from './paths/managed-settings-path.js';

// Schemas
export type {
  ClaudeAuthConfig,
  ClaudeModelConfig,
  HooksConfig,
  ManagedSettings,
  McpServerPolicy,
  PermissionsConfig,
  ProjectSettings,
  SandboxConfig,
  SandboxFilesystem,
  SandboxNetwork,
  UserSettings,
} from './schemas/index.js';
export {
  ClaudeAuthConfigSchema,
  ClaudeModelConfigSchema,
  HooksConfigSchema,
  ManagedSettingsSchema,
  MarketplaceSourceSchema,
  McpServerPolicySchema,
  PermissionsConfigSchema,
  ProjectSettingsSchema,
  SandboxConfigSchema,
  SandboxFilesystemSchema,
  SandboxNetworkSchema,
  UserSettingsSchema,
} from './schemas/index.js';

// Plugin registry
export type {
  InstalledPluginEntry,
  InstalledPlugins,
  InstallPluginOptions,
  InstallPluginSource,
  KnownMarketplaceEntry,
  KnownMarketplaces,
  MarketplaceSource,
} from './install/plugin-registry.js';
export {
  readInstalledPlugins,
  readKnownMarketplaces,
  requirePluginInstallNames,
  VAT_MARKETPLACE_MARKER,
  writeUserState,
} from './install/plugin-registry.js';
export type { RegistryEdit } from './install/registry-edit.js';
export { isLinkedStraightIn } from './install/linked-package.js';
export type { PluginStateLockWait } from './install/plugin-state-lock.js';
export { pluginStateLockPath, withPluginStateLock } from './install/plugin-state-lock.js';
export type { PackageInstallOptions, PackageInstallPlan, PackageMarketplaceInstall, PackagePluginInstall } from './install/package-install.js';
export { planPackageInstall } from './install/package-install.js';
export type { DevSkillLink } from './install/dev-skill-links.js';
export { linkDevSkills } from './install/dev-skill-links.js';

// Plugin uninstall
export type {
  PluginUninstallPlan,
  UninstallAuthority,
  UninstallPluginsOutcome,
  UninstallPluginOptions,
  UninstallPluginResult,
} from './install/plugin-uninstall.js';
export { findPluginsByPackage, parsePluginKey, planPluginUninstall, uninstallPlugins } from './install/plugin-uninstall.js';

// Plugin list
export type {
  ListedLegacySkill,
  ListedPlugin,
  PluginListResult,
} from './install/plugin-list.js';
export { listLocalPlugins } from './install/plugin-list.js';

// Org API client
export type { ApiOutcome, OrgApiClientOptions, PaginationParams, ReportPaginationParams, MultipartFile, MultipartResult } from './org/org-api-client.js';
export {
  // Every client method rejects with this when the API answered with a failure.
  // Unexported, a caller outside the package could not name it and had to match
  // on message TEXT to tell a 429 from a 400 — which is exactly the brittleness
  // the typed error was added to remove.
  ApiRequestError,
  // Its counterpart for a request whose answer could not be read. Both carry `outcome`,
  // the only fact a caller may build a claim about the request on.
  ApiTransportError,
  // Whether a failed write may have been carried out: the one rule, for every caller that reports one.
  attemptMayHaveActed,
  // The one way an id gets into a path of the API, for the paths a caller spells itself.
  apiIdSegment,
  buildMultipartFormData,
  createOrgApiClientFromEnv,
  OrgApiClient,
  // The one spelling of a skill's versions path, so the CLI's `versions list`
  // and `delete --all` address the same resource the client's POST and DELETE
  // do, with the same id encoding.
  skillVersionsPath,
} from './org/org-api-client.js';

// Settings
export type {
  BashRuleType,
  EffectivePermissions,
  EffectiveSettings,
  ParsedBashRule,
  PermissionLane,
  ProvenanceRule,
  ProvenanceValue,
  ReadSettingsOptions,
  RuleConflict,
  RuleConflictKind,
  SettingProvenance,
  SettingsAuditResult,
  SettingsFileField,
  SettingsFinding,
  SettingsLayer,
  SettingsLevel,
  SettingsPathCandidate,
  SettingsPathCandidatesResult,
  SettingsPathEntry,
  SettingsPathsResult,
  SettingsTypeConfidence,
  SettingsValidateResult,
  WildcardPattern,
} from './settings/index.js';
export {
  analyzeRuleConflicts,
  auditSettings,
  checkSettingsCompatibility,
  getSettingsPaths,
  isSubsumedBy,
  matchesAllowRule,
  matchesBashRule,
  matchesDenyRule,
  matchesPathRule,
  matchesPermissionRule,
  mergeSettingsLayers,
  probePathAccess,
  readEffectiveSettings,
  readSettingsLayers,
  resolveSettingsPaths,
  validateSettingsFile,
} from './settings/index.js';

// Claude plugin manifest schema (moved from agent-skills in Chunk 1)
export {
  ClaudePluginJsonSchema,
  ClaudePluginSchema,
  type ClaudePlugin,
} from './schemas/claude-plugin.js';

// Plugin validator (moved from agent-skills in Chunk 1)
export { validatePlugin } from './validators/plugin-validator.js';

// Inventory layer (added in Chunk 2 — vendor-specific concrete classes)
export {
  ClaudeInstallInventory,
  ClaudeMarketplaceInventory,
  ClaudePluginInventory,
  ClaudeSkillInventory,
} from './inventory/index.js';
export {
  crawlSkillLinkRegistry,
  extractClaudeSkillInventory,
  NO_GIT_TRACKER,
  type ClaudeSkillInventoryOptions,
} from './inventory/index.js';
export {
  INVENTORY_EXTENT_CONTRIBUTOR_ID_PREFIX,
  INVENTORY_EXTENT_KIND,
  INVENTORY_MAX_DEPTH,
  INVENTORY_REFUSED_AGENT_INSTRUCTION_FILE,
  INVENTORY_REFUSED_DIRECTORY_TARGET,
  INVENTORY_REFUSED_GITIGNORED,
  INVENTORY_REFUSED_NAVIGATION_FILE,
  InventorySkillExtentContributor,
  inventoryExtentContributorId,
  inventoryExtentDeclaration,
  inventoryExtentName,
} from './inventory/index.js';
export {
  INVENTORY_CRAWL_PROJECTION,
  INVENTORY_CRAWL_WALKER,
  buildInventoryPopulation,
  projectionCrawlSelected,
  type InventoryPopulation,
  type SharedPopulationSource,
} from './inventory/index.js';
export {
  SHIPPED_JSON_FILES,
  shippedJsonErrors,
  extractClaudePluginInventory,
  type ClaudePluginInventoryOptions,
  type GitTrackerSource,
  type SharedRegistrySource,
} from './inventory/index.js';
export {
  extractClaudeMarketplaceInventory,
  type ClaudeMarketplaceInventoryOptions,
} from './inventory/index.js';
export {
  extractClaudeInstallInventory,
  type ClaudeInstallInventoryOptions,
} from './inventory/index.js';
export { detectSkillClaudePluginNameMismatch } from './inventory/index.js';

// Resource-projection extent contributors (zones §7.1, closure stratum)
export {
  MANIFEST_UNREADABLE,
  MARKETPLACE_CONTRIBUTOR_ID,
  MARKETPLACE_KIND,
  MarketplaceExtentContributor,
  PLUGIN_CONTRIBUTOR_ID,
  PLUGIN_KIND,
  PLUGIN_NOT_INSTALLED,
  PluginExtentContributor,
} from './projection/plugin-extent.js';
