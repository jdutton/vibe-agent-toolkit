/**
 * A command group whose verbs each load their module only when they run, so `vat <group> <verb>`
 * does not load what the group's other verbs use. Names, options and help stay in the group's module.
 *
 * What a verb's module throws, or the import of it, leaves through the action's promise, as a throw
 * of the action itself does.
 */

import type { Command } from 'commander';

/** Imports a verb's module and returns its action. */
type VerbLoader = () => Promise<(...args: never[]) => Promise<void>>;

const loadersByGroup = new WeakMap<object, readonly VerbLoader[]>();

/**
 * Give each verb of `group` an action that loads its module, then runs it.
 *
 * @param group - The group, its verbs already declared
 * @param loaders - Verb name to loader, one for every verb of the group
 * @throws When the loaders and the group's verbs are not the same names (a defect)
 */
export function bindVerbActions(group: Command, loaders: Readonly<Record<string, VerbLoader>>): void {
  const byName = new Map(Object.entries(loaders));
  for (const verb of group.commands) {
    const load = byName.get(verb.name());
    if (load === undefined) throw new Error(`no loader for '${group.name()} ${verb.name()}'`);
    byName.delete(verb.name());
    verb.action(async (...args: unknown[]) => {
      await (await load())(...(args as never[]));
    });
  }
  if (byName.size > 0) throw new Error(`${group.name()} declares no verb '${[...byName.keys()].join(', ')}'`);
  loadersByGroup.set(group, Object.values(loaders));
}

/**
 * Load every module {@link bindVerbActions} deferred for `group`: `vat doctor` asks whether an install is
 * whole, and a missing verb module no longer shows when the group loads.
 *
 * @param group - A loaded top-level command
 */
export async function loadDeferredVerbs(group: object): Promise<void> {
  await Promise.all((loadersByGroup.get(group) ?? []).map((load) => load()));
}
