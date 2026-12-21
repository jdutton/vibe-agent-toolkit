/**
 * Consistency check module — cross-references discovered skills against
 * package.json vat.skills and plugin assignments.
 *
 * Config.yaml discovery is the SOURCE OF TRUTH for what skills exist.
 * package.json is a SUSPECT being validated, never an input for truth.
 */

import { basename, dirname } from 'node:path';

import type { PluginLocalSkillIndex, PluginSkillExclusion, SkillPackagingConfig } from '@vibe-agent-toolkit/agent-skills';
import type { ProjectConfig } from '@vibe-agent-toolkit/resources';
import type { Severity } from '@vibe-agent-toolkit/schema';
import { everywhere, safePath, appendAll } from '@vibe-agent-toolkit/utils';
import { runGit } from '@vibe-agent-toolkit/utils/git';
import { pathPresent } from '@vibe-agent-toolkit/utils/io';

import { readPackageJsonOrAbsent } from '../utils/package-json.js';
import { isSkillPublished, mergeSkillPackagingConfig, publishScope } from '../utils/skill-packaging-config.js';

import type { DiscoveredSkill } from './skills/command-helpers.js';

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

interface ConsistencyIssue {
  severity: Severity;
  code: string;
  message: string;
  fix: string;
}

export interface ConsistencyCheckResult {
  issues: ConsistencyIssue[];
  summary: {
    discoveredSkills: number;
    publishedSkills: number;
    unpublishedSkills: number;
    errors: number;
    warnings: number;
    infos: number;
  };
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/**
 * A skill's MERGED packaging config — `skills.defaults` under `skills.config.<name>` —
 * so `skills.defaults.publish` counts here exactly as it does in `vat build` and
 * `vat verify`. The per-name reader this replaces looked at `skills.config.<name>` alone.
 */
function packagingOf(skillName: string, config: ProjectConfig): SkillPackagingConfig {
  return mergeSkillPackagingConfig(
    config.skills?.defaults as Record<string, unknown> | undefined,
    config.skills?.config?.[skillName] as Record<string, unknown> | undefined,
  );
}

/**
 * Read the `vat.skills` array from `package.json` at the given project root.
 * Returns `undefined` when no `package.json` or no `vat.skills` field exists.
 */
export function readVatSkillsFromPackageJson(
  projectRoot: string
): string[] | undefined {
  // Absent manifest, or one with no `vat.skills`: nothing declared. A manifest
  // that is there and cannot be read is NOT "nothing declared" — it used to be,
  // and the cross-check then verified nothing and said so nowhere.
  const pkg = readPackageJsonOrAbsent(safePath.join(projectRoot, 'package.json'));
  const vat = pkg?.['vat'] as Record<string, unknown> | undefined;

  if (!vat || !Array.isArray(vat['skills'])) {
    return undefined;
  }

  return vat['skills'] as string[];
}

/**
 * Match a skill name against a simple glob selector.
 *
 * Supported forms:
 * - exact match: `"my-skill"`
 * - prefix wildcard: `"prefix*"`
 * - suffix wildcard: `"*suffix"`
 * - contains wildcard: `"*fragment*"`
 */
export function matchesSimpleGlob(
  skillName: string,
  selector: string
): boolean {
  if (selector === '*') {
    return true;
  }

  const startsWithStar = selector.startsWith('*');
  const endsWithStar = selector.endsWith('*');

  if (startsWithStar && endsWithStar) {
    // *contains*
    const fragment = selector.slice(1, -1);
    return fragment.length > 0 && skillName.includes(fragment);
  }

  if (endsWithStar) {
    // prefix*
    const prefix = selector.slice(0, -1);
    return skillName.startsWith(prefix);
  }

  if (startsWithStar) {
    // *suffix
    const suffix = selector.slice(1);
    return skillName.endsWith(suffix);
  }

  // exact match
  return skillName === selector;
}

/**
 * Add published skills matching a plugin's skill selector to the assigned set.
 */
function addMatchingSkills(
  assigned: Set<string>,
  pluginSkills: '*' | string[],
  publishedSkillNames: string[]
): void {
  if (pluginSkills === '*') {
    for (const name of publishedSkillNames) {
      assigned.add(name);
    }
    return;
  }
  for (const selector of pluginSkills) {
    for (const name of publishedSkillNames) {
      if (matchesSimpleGlob(name, selector)) {
        assigned.add(name);
      }
    }
  }
}

/**
 * Resolve which skills are assigned to at least one plugin.
 *
 * Assignment is additive per plugin:
 * - **Pool path**: `plugin.skills` glob selectors matched against PUBLISHED skill
 *   names — a `publish: false` skill is not in the pool, so no selector reaches it.
 * - **Plugin-local path**: any discovered skill the plugin build packages — its
 *   `SKILL.md` directory is a location in `pluginLocal` (`indexPluginLocalSkills`:
 *   git-tracked skill dirs under a plugin's `skills/`) — is assigned by location,
 *   INDEPENDENT of `publish`: it ships with its plugin either way. A skill merely
 *   sitting there untracked is not: the plugin build does not ship it.
 *
 * Returns the set of skill names assigned to at least one plugin.
 */
export function resolveAssignedSkills(
  config: ProjectConfig,
  discoveredSkills: DiscoveredSkill[],
  pluginLocal: PluginLocalSkillIndex,
): Set<string> {
  const assigned = new Set(
    discoveredSkills.filter((s) => pluginLocal.locationOf(s.sourcePath) !== undefined).map((s) => s.name),
  );
  const marketplaces = config.claude?.marketplaces;

  if (!marketplaces) {
    return assigned;
  }

  // Compute published names once for pool-selector matching
  const publishedNames = discoveredSkills
    .filter((s) => isSkillPublished(packagingOf(s.name, config)))
    .map((s) => s.name);

  for (const marketplace of Object.values(marketplaces)) {
    for (const plugin of marketplace.plugins) {
      addMatchingSkills(assigned, plugin.skills, publishedNames);
    }
  }

  return assigned;
}

// ---------------------------------------------------------------------------
// Individual checks
// ---------------------------------------------------------------------------

function checkConfigReferencesUnknownSkill(
  discoveredNames: Set<string>,
  config: ProjectConfig
): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];
  const configuredSkills = config.skills?.config;

  if (!configuredSkills) {
    return issues;
  }

  for (const name of Object.keys(configuredSkills)) {
    if (!discoveredNames.has(name)) {
      issues.push({
        severity: 'error',
        code: 'CONFIG_REFERENCES_UNKNOWN_SKILL',
        message: `skills.config references skill "${name}" but no SKILL.md with that name was discovered by config globs.`,
        fix: `Check for typos in vibe-agent-toolkit.config.yaml: skills.config.${name}. The skill name must match the "name" field in a discovered SKILL.md frontmatter.`,
      });
    }
  }

  return issues;
}

function checkPublishedSkillNotInPackageJson(
  publishedNames: string[],
  vatSkills: string[] | undefined
): ConsistencyIssue[] {
  if (vatSkills === undefined) {
    // No package.json or no vat.skills — nothing to validate against
    return [];
  }

  const issues: ConsistencyIssue[] = [];
  const vatSkillsSet = new Set(vatSkills);

  for (const name of publishedNames) {
    if (!vatSkillsSet.has(name)) {
      issues.push({
        severity: 'error',
        code: 'PUBLISHED_SKILL_NOT_IN_PACKAGE_JSON',
        message: `Skill "${name}" is published (skills.config.${name}.publish is true by default) but not listed in package.json vat.skills.`,
        fix: `Either add "${name}" to the vat.skills array in package.json, or opt out of publishing by setting publish: false in vibe-agent-toolkit.config.yaml: skills.config.${name}.publish: false`,
      });
    }
  }

  return issues;
}

function checkPackageJsonListsUnknownSkill(
  discoveredNames: Set<string>,
  vatSkills: string[] | undefined
): ConsistencyIssue[] {
  if (vatSkills === undefined) {
    return [];
  }

  const issues: ConsistencyIssue[] = [];

  for (const name of vatSkills) {
    if (!discoveredNames.has(name)) {
      issues.push({
        severity: 'error',
        code: 'PACKAGE_JSON_LISTS_UNKNOWN_SKILL',
        message: `package.json vat.skills lists "${name}" but no SKILL.md with that name was discovered by config globs.`,
        fix: `Remove "${name}" from the vat.skills array in package.json, or ensure a SKILL.md with name "${name}" exists and is matched by the include patterns in vibe-agent-toolkit.config.yaml: skills.include.`,
      });
    }
  }

  return issues;
}

function checkUnpublishedSkillInPackageJson(
  unpublishedNames: string[],
  vatSkills: string[] | undefined
): ConsistencyIssue[] {
  if (vatSkills === undefined) {
    return [];
  }

  const issues: ConsistencyIssue[] = [];
  const vatSkillsSet = new Set(vatSkills);

  for (const name of unpublishedNames) {
    if (vatSkillsSet.has(name)) {
      issues.push({
        severity: 'warning',
        code: 'UNPUBLISHED_SKILL_IN_PACKAGE_JSON',
        message: `Skill "${name}" is marked publish: false but is still listed in package.json vat.skills. This is contradictory.`,
        fix: `Either remove "${name}" from the vat.skills array in package.json, or remove the publish: false setting in vibe-agent-toolkit.config.yaml: skills.config.${name}.publish.`,
      });
    }
  }

  return issues;
}

/**
 * The fix for a published skill no plugin ships — saying what is TRUE of this skill.
 * A skill under a plugin's `skills/` that the plugin build does not package gets the
 * reason ({@link PluginSkillExclusion}): untracked (`git add` it) or nested inside
 * another skill's directory (where `git add` changes nothing). Any other skill gets the
 * two config remedies alone — a "git add" hint on a skill nowhere near a plugin is noise.
 */
function notInPluginFix(
  skill: DiscoveredSkill,
  exclusion: PluginSkillExclusion | undefined,
  context: { projectRoot: string; discovered: readonly DiscoveredSkill[]; pluginLocal: PluginLocalSkillIndex },
): string {
  const { name } = skill;
  const configRemedies = `add "${name}" to a plugin's skills array in vibe-agent-toolkit.config.yaml: claude.marketplaces.<marketplace>.plugins[].skills, or opt out of publishing by setting publish: false in vibe-agent-toolkit.config.yaml: skills.config.${name}.publish: false`;
  const rel = (dir: string): string => safePath.relative(context.projectRoot, dir);
  if (exclusion?.kind === 'untracked') {
    return `"${name}" sits under plugin "${exclusion.pluginName}"'s skills/ directory, but git does not track it, so that plugin's build does not ship it: git add ${rel(exclusion.skillSourceDir)}. Otherwise, ${configRemedies}.`;
  }
  if (exclusion?.kind === 'nested') {
    const { outer } = exclusion;
    const outerName = context.discovered.find(
      (candidate) => safePath.resolve(dirname(candidate.sourcePath)) === safePath.resolve(outer.skillSourceDir),
    )?.name ?? basename(outer.skillSourceDir);
    return `"${name}" is nested inside skill "${outerName}" (${rel(outer.skillSourceDir)}) under plugin "${outer.pluginName}"'s skills/ directory, and the plugin build ships only the outermost skill directory, so "${name}" is never packaged as a skill of its own. Move it to its own directory under skills/, or ${configRemedies}.`;
  }
  return `Either ${configRemedies}`;
}

function checkPublishedSkillNotInPlugin(
  publishedSkills: readonly DiscoveredSkill[],
  config: ProjectConfig,
  assignedSkills: Set<string>,
  context: Parameters<typeof notInPluginFix>[2],
): ConsistencyIssue[] {
  if (!config.claude?.marketplaces) {
    return [];
  }

  return publishedSkills.filter((skill) => !assignedSkills.has(skill.name)).map((skill) => ({
    severity: 'error' as const,
    code: 'PUBLISHED_SKILL_NOT_IN_PLUGIN',
    message: `Skill "${skill.name}" is published but not assigned to any plugin in claude.marketplaces.`,
    fix: notInPluginFix(skill, context.pluginLocal.exclusionOf(skill.sourcePath), context),
  }));
}

/**
 * What a plugin's `skills:` selectors are checked against: every discovered name, the
 * PUBLISHED ones (in `dist/skills`, selectable by any plugin), and the plugin-local names
 * of each plugin by {@link pluginKey} — a `publish: false` plugin-local skill ships with
 * ITS plugin only, so it counts as shipping for a selector in that plugin and no other.
 */
interface SelectorNames {
  discovered: Set<string>;
  published: Set<string>;
  pluginLocalByPlugin: ReadonlyMap<string, ReadonlySet<string>>;
}

/** The key of a plugin as listed in one marketplace. */
function pluginKey(marketplaceName: string, pluginName: string): string {
  return `${marketplaceName}\0${pluginName}`;
}

/** Every discovered skill's name, under each plugin (per marketplace listing) whose build ships it. */
function pluginLocalNamesByPlugin(
  discoveredSkills: readonly DiscoveredSkill[],
  pluginLocal: PluginLocalSkillIndex,
): Map<string, Set<string>> {
  const byPlugin = new Map<string, Set<string>>();
  for (const skill of discoveredSkills) {
    for (const loc of pluginLocal.locationsOf(skill.sourcePath)) {
      const key = pluginKey(loc.marketplaceName, loc.pluginName);
      byPlugin.set(key, (byPlugin.get(key) ?? new Set()).add(skill.name));
    }
  }
  return byPlugin;
}

/**
 * A selector matching no skill that ships FOR THIS PLUGIN selects nothing: the claude
 * phase picks from `dist/skills`, which carries only published skills, so the plugin
 * would silently ship without them. Such a match is either in-place (used from the repo)
 * or `publish: false` and plugin-local to ANOTHER plugin — which ships it, and only it.
 */
function checkPluginSelectors(
  pluginSkills: string[],
  pluginName: string,
  marketplaceName: string,
  names: SelectorNames,
): ConsistencyIssue[] {
  const issues: ConsistencyIssue[] = [];
  const where = `vibe-agent-toolkit.config.yaml: claude.marketplaces.${marketplaceName}.plugins (plugin "${pluginName}")`;
  const localHere = names.pluginLocalByPlugin.get(pluginKey(marketplaceName, pluginName)) ?? new Set<string>();
  const code = 'PLUGIN_REFERENCES_UNKNOWN_SKILL';
  const subject = (selector: string): string =>
    `Plugin "${pluginName}" in marketplace "${marketplaceName}" references skill selector "${selector}"`;

  for (const selector of pluginSkills) {
    const matching = [...names.discovered].filter((name) => matchesSimpleGlob(name, selector));
    if (matching.length === 0) {
      issues.push({
        severity: 'error',
        code,
        message: `${subject(selector)} which matches no discovered skill.`,
        fix: `Check for typos in ${where}. The selector must match at least one discovered SKILL.md name.`,
      });
    } else if (!matching.some((name) => names.published.has(name) || localHere.has(name))) {
      const owners = otherOwners(matching, names.pluginLocalByPlugin).map((owner) => JSON.stringify(owner)).join(', ');
      const matches = owners === ''
        ? 'which matches only in-place skills (publish: false) — never built into dist/skills'
        : `which matches only publish: false skills plugin-local to ${owners} — shipped by that plugin alone, never built into dist/skills`;
      issues.push({
        severity: 'error',
        code,
        message: `${subject(selector)}, ${matches}, so the plugin would ship without them.`,
        fix: `Set skills.config.<name>.publish: true for the skill(s) this plugin ships, or remove the selector from ${where}.`,
      });
    }
  }

  return issues;
}

/** The plugins (by name, sorted, unique) whose build ships any of `names`. */
function otherOwners(names: readonly string[], pluginLocalByPlugin: SelectorNames['pluginLocalByPlugin']): string[] {
  const owners = new Set<string>();
  for (const [key, local] of pluginLocalByPlugin) {
    if (names.some((name) => local.has(name))) owners.add(key.slice(key.indexOf('\0') + 1));
  }
  return [...owners].sort((a, b) => a.localeCompare(b));
}

function checkPluginReferencesUnknownSkill(
  names: SelectorNames,
  config: ProjectConfig
): ConsistencyIssue[] {
  const marketplaces = config.claude?.marketplaces;

  if (!marketplaces) {
    return [];
  }

  const issues: ConsistencyIssue[] = [];

  for (const [marketplaceName, marketplace] of Object.entries(marketplaces)) {
    for (const plugin of marketplace.plugins) {
      if (plugin.skills === '*') {
        continue;
      }
      appendAll(issues, checkPluginSelectors(plugin.skills, plugin.name, marketplaceName, names));
    }
  }

  return issues;
}

/**
 * One info per IN-PLACE skill (`publishScope` says `in-place`). A plugin-only skill is
 * not passed here: it still ships with its plugin, so "in-place" would be a false
 * statement about it.
 */
function checkSkillUnpublished(inPlaceNames: string[]): ConsistencyIssue[] {
  return inPlaceNames.map((name) => ({
    severity: 'info' as const,
    code: 'SKILL_UNPUBLISHED',
    message: `Skill "${name}" is publish: false — an in-place skill: validated at source, never bundled into dist/skills, never expected by vat verify.`,
    fix: `To distribute this skill through the pool, set publish: true in vibe-agent-toolkit.config.yaml: skills.config.${name}.publish (or drop the false under skills.defaults).`,
  }));
}

/**
 * Read the `files` array from a package's `package.json`.
 * Returns an empty array when the file is absent or has no `files` field. A
 * manifest that is there and cannot be read throws — an empty allowlist is a
 * finding ("vendor/ is not shipped"), and it must not be minted by a parse error.
 */
function readPackageJsonFilesAllowlist(packageDir: string): string[] {
  const pkg = readPackageJsonOrAbsent(safePath.join(packageDir, 'package.json'));
  const files = pkg?.['files'];
  return Array.isArray(files) ? (files as string[]) : [];
}

/**
 * One Apache-2.0 copy VAT vendors into a package it publishes: where it lives, which committed
 * files carry its licensing, and which `files` entries put those in the npm tarball.
 */
interface VendoredCopy {
  /** The upstream's name, for messages. */
  readonly name: string;
  /** The vendoring package, relative to the project root. */
  readonly packagePath: string;
  /** The vendored directory, relative to the package. */
  readonly vendorDir: string;
  /** Committed licensing files in `vendorDir`: each must be present and not gitignored. */
  readonly committed: ReadonlyArray<{ readonly file: string; readonly why: string }>;
  /** `files` entries any one of which ships the licensing. */
  readonly shippedBy: readonly string[];
  /** The remedy, naming this copy's paths. */
  readonly fix: string;
}

/**
 * The vendored copies in VAT's own repository.
 *
 * TypeScript's `LICENSE.txt` and `ThirdPartyNoticeText.txt` are not listed: its build
 * (`packages/dev-tools/src/vendor-typescript.ts`) copies them from the pinned package into
 * `src/vendor/` (gitignored by design) and `dist/vendor/`, and they ship from `dist`. This check
 * deliberately does NOT look for `dist/vendor/LICENSE.txt`: it runs in `vat verify`, which follows
 * `vat build`, and `vat build` never builds the npm packages, so a missing file there would say
 * "the package was not built" rather than "the licensing is not shipped". What the tarball holds
 * is asserted by `packages/resources/test/integration/vendored-typescript-pack.integration.test.ts`,
 * which packs the built package; here only the committed attribution and the `dist` entry are checked.
 */
const VENDORED_COPIES: readonly VendoredCopy[] = [
  {
    name: 'skill-creator',
    packagePath: 'packages/agent-skills',
    vendorDir: 'vendor/skill-creator',
    committed: [
      { file: 'LICENSE.txt', why: 'Apache-2.0 requires distributing the license with the code. Add the LICENSE.txt from the upstream skill-creator repository.' },
      { file: 'ATTRIBUTION.md', why: 'attribution file must document the upstream source, pinned commit, and Apache-2.0 §4(b) modifications list.' },
    ],
    shippedBy: ['vendor/', 'vendor/skill-creator/', 'vendor'],
    fix: 'Ensure vendor/skill-creator/ contains LICENSE.txt and ATTRIBUTION.md, and that "vendor/" is listed in packages/agent-skills/package.json files array.',
  },
  {
    name: 'TypeScript',
    packagePath: 'packages/resources',
    vendorDir: 'src/vendor',
    committed: [
      { file: 'ATTRIBUTION.md', why: 'attribution file must document the upstream source, the pinned version, and the Apache-2.0 Section 4(b) modifications list.' },
    ],
    shippedBy: ['dist', 'dist/'],
    fix: 'Ensure packages/resources/src/vendor/ contains the committed ATTRIBUTION.md, and that "dist" is listed in packages/resources/package.json files array (its build writes the vendored LICENSE.txt and ThirdPartyNoticeText.txt to dist/vendor/).',
  },
];

/** The problems with one vendored copy whose package is present at `packageDir`. */
function vendoredCopyProblems(copy: VendoredCopy, packageDir: string): string[] {
  const problems: string[] = [];
  // Beneath the package being checked: a probe the OS refuses is its source fault, never "missing".
  const present = (path: string): boolean => pathPresent(path, { follow: packageDir }, everywhere('source'), 'probe');

  for (const { file, why } of copy.committed) {
    const shown = `${copy.packagePath}/${copy.vendorDir}/${file}`;
    const path = safePath.join(packageDir, copy.vendorDir, file);
    if (!present(path)) {
      problems.push(`${shown} is missing — ${why}`);
      continue;
    }
    // git check-ignore exits 0 if the path IS ignored, 1 if not ignored, error if git is unavailable (skipped)
    if (runGit(['check-ignore', '--quiet', path], { cwd: packageDir }).ok) {
      problems.push(`${shown} is gitignored — it must be committed so it ships with the package. Remove the gitignore rule covering this path.`);
    }
  }

  const filesAllowlist = readPackageJsonFilesAllowlist(packageDir);
  if (!filesAllowlist.some((entry) => copy.shippedBy.includes(entry))) {
    problems.push(
      `"${copy.shippedBy[0] ?? ''}" is not listed in the ${copy.packagePath}/package.json files allowlist — the vendored ${copy.name} licensing will not ship in the npm tarball. Add it to the files array.`,
    );
  }
  return problems;
}

/**
 * Check that every vendored Apache-2.0 copy in VAT's own repository carries its licensing and
 * ships it. A copy whose package is absent from `projectRoot` is skipped, so any other project
 * reports nothing.
 *
 * @param projectRoot - The project root `vat verify` runs against
 * @returns One error-severity issue per problem found
 */
export function assertVendoredLicensingShipped(projectRoot: string): ConsistencyIssue[] {
  return VENDORED_COPIES.flatMap((copy) => {
    const packageDir = safePath.join(projectRoot, copy.packagePath);
    if (!pathPresent(packageDir, { follow: projectRoot }, everywhere('source'), 'probe')) return [];
    return vendoredCopyProblems(copy, packageDir).map((problem) => ({
      severity: 'error' as const,
      code: 'VENDORED_LICENSING_MISSING',
      message: problem,
      fix: copy.fix,
    }));
  });
}

// ---------------------------------------------------------------------------
// Main entry point
// ---------------------------------------------------------------------------

/**
 * Run all consistency checks.
 *
 * @param discoveredSkills - Skills found via config.yaml glob discovery (source of truth)
 * @param config - Parsed project configuration
 * @param projectRoot - Project root directory (for reading package.json)
 * @param pluginLocal - The run's plugin-local index (`indexPluginLocalSkills(config, projectRoot)`).
 *   Required, so the one index `vat verify` builds per run serves every phase: an optional
 *   parameter would let a call site quietly crawl every plugin again.
 * @returns Consistency check result with issues and summary
 */
export function runConsistencyChecks(
  discoveredSkills: DiscoveredSkill[],
  config: ProjectConfig,
  projectRoot: string,
  pluginLocal: PluginLocalSkillIndex,
): ConsistencyCheckResult {
  const discoveredNames = new Set(discoveredSkills.map((s) => s.name));

  // Classified per discovered SKILL (by its source directory), not per name: a
  // repo-only skill may share its declared name with a plugin-local one.
  const publishedSkills: DiscoveredSkill[] = [];
  const unpublishedNames: string[] = [];
  const inPlaceNames: string[] = [];
  for (const s of discoveredSkills) {
    const scope = publishScope(s, packagingOf(s.name, config), pluginLocal);
    if (scope === 'pool') publishedSkills.push(s);
    else unpublishedNames.push(s.name);
    if (scope === 'in-place') inPlaceNames.push(s.name);
  }
  const publishedNames = publishedSkills.map((s) => s.name);

  const vatSkills = readVatSkillsFromPackageJson(projectRoot);
  const assignedSkills = resolveAssignedSkills(config, discoveredSkills, pluginLocal);
  const selectorNames: SelectorNames = {
    discovered: discoveredNames,
    published: new Set(publishedNames),
    pluginLocalByPlugin: pluginLocalNamesByPlugin(discoveredSkills, pluginLocal),
  };
  const fixContext = { projectRoot, discovered: discoveredSkills, pluginLocal };

  // Run checks in specified order
  const issues: ConsistencyIssue[] = [
    ...checkConfigReferencesUnknownSkill(discoveredNames, config),
    ...checkPublishedSkillNotInPackageJson(publishedNames, vatSkills),
    ...checkPackageJsonListsUnknownSkill(discoveredNames, vatSkills),
    ...checkUnpublishedSkillInPackageJson(unpublishedNames, vatSkills),
    ...checkPublishedSkillNotInPlugin(publishedSkills, config, assignedSkills, fixContext),
    ...checkPluginReferencesUnknownSkill(selectorNames, config),
    ...checkSkillUnpublished(inPlaceNames),
    ...assertVendoredLicensingShipped(projectRoot),
  ];

  return {
    issues,
    summary: {
      discoveredSkills: discoveredSkills.length,
      publishedSkills: publishedNames.length,
      unpublishedSkills: unpublishedNames.length,
      errors: issues.filter((i) => i.severity === 'error').length,
      warnings: issues.filter((i) => i.severity === 'warning').length,
      infos: issues.filter((i) => i.severity === 'info').length,
    },
  };
}
