/**
 * Every top-level command except `doctor`, behind a loader.
 *
 * ## Why the factories are not called at module scope
 *
 * Each one transitively pulls `@vibe-agent-toolkit/resources` (~1.6s of module
 * load on Windows, dominated by the markdown toolchain), so importing all
 * sixteen made every invocation — `vat --version` included — pay for the whole
 * CLI surface. Only the command named on the command line is loaded.
 *
 * ## Why `doctor` is not in the table
 *
 * It is the seventeenth top-level command and the only one outside this table, on
 * purpose. `doctorCommand(program)` registers itself ONTO the program instead of
 * returning a `Command`, so it does not fit the `() => Promise<Command>` shape —
 * `bin.ts` special-cases it — and it is the command that READS this table, in
 * `checkCommandModules`. Adding it here would have `doctor` check the one module
 * that must already have loaded for the check to run at all.
 *
 * ## Why this is its own module and not part of `bin.ts`
 *
 * `bin.ts` is the executable: importing it PARSES ARGV AND RUNS A COMMAND. So
 * nothing can read the loader table from there. `vat doctor` needs to, in order
 * to answer "is this install complete?" — see `checkCommandModules`. Keep this
 * module's own imports to `commander` and dynamic `import()` only; a static
 * import added here is paid by every `vat` invocation again.
 */

import type { Command } from 'commander';

/**
 * Command name → a loader that imports its module and builds the command.
 *
 * Insertion order is the order commands appear in `--help`; audit is common, so
 * it is first.
 *
 * ⚠️ Look membership up with `Object.hasOwn`, never `in` and never a bare
 * index. This is an object literal, so its prototype is `Object.prototype` and
 * both of those see through to it: `vat toString` resolved to
 * `Object.prototype.toString` — truthy, and callable — which got invoked and
 * handed to `addCommand()`, crashing with an internal commander error where
 * every other unrecognised verb prints "unknown command". Pinned by
 * `test/integration/cli-basics.integration.test.ts`.
 */
export const COMMAND_LOADERS: Record<string, () => Promise<Command>> = {
  audit: async () => (await import('./commands/audit.js')).createAuditCommand(),
  corpus: async () => (await import('./commands/corpus/index.js')).createCorpusCommand(),
  inventory: async () => (await import('./commands/inventory.js')).createInventoryCommand(),
  resources: async () => (await import('./commands/resources/index.js')).createResourcesCommand(),
  rag: async () => (await import('./commands/rag/index.js')).createRagCommand(),
  skills: async () => (await import('./commands/skills/index.js')).createSkillsCommand(),
  skill: async () => (await import('./commands/skill/index.js')).createSkillCommand(),
  claude: async () => (await import('./commands/claude/index.js')).createClaudeCommand(),
  cache: async () => (await import('./commands/cache/index.js')).createCacheCommand(),
  build: async () => (await import('./commands/build.js')).createBuildTopLevelCommand(),
  validate: async () => (await import('./commands/validate.js')).createValidateTopLevelCommand(),
  verify: async () => (await import('./commands/verify.js')).createVerifyTopLevelCommand(),
  okf: async () => (await import('./commands/okf/index.js')).createOkfCommand(),
  ard: async () => (await import('./commands/ard/index.js')).createArdCommand(),
};

/**
 * The verbs whose module loads only when they run, because it loads what its group's other verbs do
 * not use, by group. The group binds its verb through this table (`lazyAction`) and `vat doctor` loads
 * every entry with the group's own module, so a verb loaded late is still one a broken install names.
 */
export const LAZY_VERB_LOADERS = {
  resources: {
    validate: async () => {
      const { validateCommand } = await import('./commands/resources/validate.js');
      return provided(validateCommand, 'validateCommand', './commands/resources/validate.js');
    },
  },
} as const;

/** `action`, or the error a static import of a missing export is: a dynamic one answers `undefined`. */
function provided<T>(action: T, name: string, file: string): T {
  if (action === undefined) throw new SyntaxError(`The module '${file}' does not provide an export named '${name}'`);
  return action;
}
