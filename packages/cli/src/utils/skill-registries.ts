/**
 * The run's skill registries. Apart from `resource-loader.ts`, which every resources verb loads,
 * because only a verb that reads skills needs the skill package.
 */

import { projectConfigOrNone, REGISTRY_INCLUDE, RunSkillRegistries } from '@vibe-agent-toolkit/agent-skills';

import type { RunContext } from './resource-loader.js';

/**
 * The run's skill registries for every verb that packages or validates skills
 * outside `vat skills validate` (which narrows its shared root to markdown, see
 * `skillsValidateRegistries`): every root's view crawls {@link REGISTRY_INCLUDE}
 * under that root's own config, and packaging uses
 * `RunSkillRegistries.packagingRegistry`. One per run, built over the run's
 * registry and population, so every skill of the run shares one crawl per root.
 *
 * @param run - The run
 * @returns The run's skill registries
 */
export function runSkillRegistries(run: RunContext): RunSkillRegistries {
  return new RunSkillRegistries({
    registry: run.registry,
    source: run.population.source,
    dispatcher: run.dispatcher,
    includeFor: () => REGISTRY_INCLUDE,
    configFor: projectConfigOrNone,
    crawlOnce: (key, crawl) => run.population.crawlOnce(key, crawl),
  });
}
