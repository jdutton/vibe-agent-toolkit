/**
 * Run one phase, or one resource load, inside a run of its own rooted at the
 * project, as the verb that owns it does: a verb opens ONE run per process
 * (`withRunContext`) and every phase reads through it.
 */

import type { PhaseOutcome } from '../../src/commands/phase-utils.js';
import { runResourcesValidatePhase, type ValidateOptions } from '../../src/commands/resources/validate.js';
import { runSkillsValidatePhase, type SkillsValidateCommandOptions } from '../../src/commands/skills/validate.js';
import type { Logger } from '../../src/utils/logger.js';
import { loadResourcesWithConfig, NO_HOME_SETTLED_LISTENER, type RunContext, withRunContext, type ResourceLoadResult, type VerbDataClaims } from '../../src/utils/resource-loader.js';

/**
 * `vat skills validate <root>` in a run rooted at `root`.
 *
 * @param root - The project directory, which is also the path argument
 * @param options - The command's options; none by default
 * @returns The phase's outcome
 */
export function skillsValidateInRun(root: string, options: SkillsValidateCommandOptions = {}): Promise<PhaseOutcome> {
  return withRunContext({ verb: 'skills validate', projectionStore: 'on-demand', root, tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, (run) => runSkillsValidatePhase(root, options, run));
}

/**
 * `vat resources validate <root>` in a run rooted at `root`.
 *
 * @param root - The project directory, which is also the path argument
 * @param options - The command's options; none by default
 * @returns The phase's outcome
 */
export function resourcesValidateInRun(
  root: string,
  options: ValidateOptions = {},
): Promise<PhaseOutcome> {
  return inResourcesValidateRun(root, (run) => runResourcesValidatePhase(root, options, run));
}

/**
 * Work inside a `vat resources validate` run rooted at `root`. Whatever reads the run's parse
 * dispatcher, a registry's `validate` included, has to run inside: the run shuts it down on exit.
 *
 * @param root - The run's root
 * @param work - The work, handed the run
 * @returns What the work returned
 */
export function inResourcesValidateRun<T>(root: string, work: (run: RunContext) => Promise<T>): Promise<T> {
  return withRunContext({ verb: 'resources validate', projectionStore: 'on-demand', root, tree: 'read-only', outputs: [], homeSettledListener: NO_HOME_SETTLED_LISTENER }, work);
}

/**
 * One resource load in a run rooted at `projectRoot`.
 *
 * @param pathArg - The path argument, if any
 * @param projectRoot - The run's root, which is the load's project root
 * @param dataClaims - Whether the load admits the files a collection's `dataSchema` claims, as the verb it stands for does
 * @param logger - The logger
 * @returns The load result
 */
export function loadResourcesInRun(pathArg: string | undefined, projectRoot: string, dataClaims: VerbDataClaims, logger: Logger): Promise<ResourceLoadResult> {
  return inResourcesValidateRun(projectRoot, (run) => loadResourcesWithConfig(pathArg, run, dataClaims, logger));
}
