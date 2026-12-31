/** The whole `vat` command tree, built the way `bin.ts` builds it, so a suite over every command covers one added later. */

import { Command } from 'commander';

import { COMMAND_LOADERS } from '../../src/command-loaders.js';
import { doctorCommand } from '../../src/commands/doctor.js';

export interface CommandNode {
  readonly path: readonly string[];
  readonly command: Command;
}

/** The root with every command registered and no policy applied. */
export async function registeredRoot(): Promise<Command> {
  const root = new Command('vat');
  for (const command of await Promise.all(Object.values(COMMAND_LOADERS).map((load) => load()))) root.addCommand(command);
  doctorCommand(root);
  return root;
}

/** Every command beneath `command`, groups included. */
export function commandNodes(command: Command, path: readonly string[] = []): CommandNode[] {
  return command.commands.flatMap((sub) => {
    const subPath = [...path, sub.name()];
    return [{ path: subPath, command: sub }, ...commandNodes(sub, subPath)];
  });
}
