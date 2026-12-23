/**
 * CLI watch command implementation
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { fsFaultOf, mapWithConcurrency, safePath } from '@vibe-agent-toolkit/utils';
import { type DirectoriesWatch, followedStat, isLinkChainRefusedError, isUnderRoot, watchDirectories } from '@vibe-agent-toolkit/utils/io';
import { handleTerminatingSignals } from '@vibe-agent-toolkit/utils/process';
import type { Command } from 'commander';

import { compileFiles, findMarkdownFiles } from '../compiler/markdown-compiler.js';
import type { CompileOptions } from '../compiler/types.js';

import { addCompileOptions, printCompilationSummary } from './compile-utils.js';

/** Register the watch command with Commander. */
export function registerWatchCommand(program: Command): void {
  addCompileOptions(
    program
      .command('watch')
      .description('Watch markdown files and recompile on changes'),
  ).action(async (input: string, output: string, options: { pattern: string; verbose: boolean }) => {
      console.log(`Watching ${input} for changes...`);
      console.log(`Pattern: ${options.pattern}`);
      console.log(`Output: ${output}`);
      console.log('');

      try {
        const watch = await compileOnChange({ inputDir: input, outputDir: output, pattern: options.pattern, verbose: options.verbose });

        // A terminating signal: close the watcher, then die of the signal (exit 0 where it cannot,
        // on Windows). A repeat with the first is swallowed; a later one ends the process at once.
        handleTerminatingSignals({
          fallbackExitCode: ExitCode.OK,
          cleanup: () => {
            console.log('');
            console.log('Stopping file watcher...');
            watch.close();
          },
        });

        await watch.ended;
      } catch (error) {
        console.error('Watcher error:', messageOf(error));
        process.exit(ExitCode.ERROR);
      }
    });
}

/**
 * Compile what the pattern matches, then again each file that changes, until the watch is closed.
 *
 * @param options - Compilation options, as `compile` takes them
 * @returns The running watch, once the first compilation is done
 */
export async function compileOnChange(options: CompileOptions): Promise<DirectoriesWatch> {
  const compiler = new ChangeCompiler(options);
  return await watchDirectories(options.inputDir, {
    onChange: () => compiler.look(),
    onUnwatched: (directory, error) => {
      console.error(`Watcher error: changes in ${directory} are not seen: ${messageOf(error)}`);
    },
  });
}

/** Compiles, at each look, the files that are not what they were at the last. */
class ChangeCompiler {
  /** Each file matched at the last look, and what it was; `undefined` before the first. */
  private last: ReadonlyMap<string, string> | undefined;
  /** The files whose last compilation failed: tried again beside the next change. */
  private failed: ReadonlySet<string> = new Set();
  /** Why the input could not be listed at the last look, already told. */
  private unlisted: string | undefined;

  private readonly directory: string;

  constructor(private readonly options: CompileOptions) {
    this.directory = safePath.resolve(options.inputDir);
  }

  async look(): Promise<void> {
    const now = await this.filesNow();
    if (now === undefined) return;
    const { last } = this;
    this.last = now;
    if (last === undefined) this.compileFirst(now);
    else this.compileChanged(last, now);
  }

  /** Each file matched, and what it is. `undefined`, said once, when the input cannot be listed. */
  private async filesNow(): Promise<ReadonlyMap<string, string> | undefined> {
    const first = this.last === undefined;
    try {
      const files = await findMarkdownFiles({ ...this.options, verbose: first && this.options.verbose === true });
      const now = new Map(await mapWithConcurrency(files, async (file) => [file, await stateOf(this.pathOf(file), this.directory)] as const));
      this.unlisted = undefined;
      return now;
    } catch (error) {
      const why = messageOf(error);
      if (why !== this.unlisted) console.error(first ? 'Initial compilation error:' : 'Recompilation error:', why);
      this.unlisted = why;
      return undefined;
    }
  }

  private compileFirst(now: ReadonlyMap<string, string>): void {
    for (const file of now.keys()) this.sayWhereUnseen(file);
    const results = this.compile([...now.keys()]);
    const failures = results.filter((result) => !result.success).length;
    console.log(`Initial compilation: ${results.length - failures} succeeded, ${failures} failed`);
    console.log('');
  }

  private compileChanged(last: ReadonlyMap<string, string>, now: ReadonlyMap<string, string>): void {
    const time = new Date().toLocaleTimeString();
    const changed = [...now].filter(([file, state]) => last.get(file) !== state).map(([file]) => file);
    const removed = [...last.keys()].filter((file) => !now.has(file));
    if (changed.length + removed.length === 0) return;

    for (const file of removed) console.log(`[${time}] File removed: ${file}`);
    for (const file of changed) {
      console.log(`[${time}] File ${last.has(file) ? 'changed' : 'added'}: ${file}`);
      if (!last.has(file)) this.sayWhereUnseen(file);
    }
    const again = [...this.failed].filter((file) => now.has(file) && !changed.includes(file));
    const results = this.compile([...changed, ...again]);
    if (results.length > 0) printCompilationSummary(results);
  }

  private compile(files: readonly string[]): ReturnType<typeof compileFiles> {
    const results = compileFiles(files, this.options);
    this.failed = new Set(files.filter((_, index) => results[index]?.success !== true));
    return results;
  }

  /** A match that leads out of the input directory: nothing there is watched, so say so. */
  private sayWhereUnseen(file: string): void {
    const { inputDir } = this.options;
    if (!leadsOutOf(this.directory, this.pathOf(file))) return;
    console.log(`Note: ${file} leads out of ${inputDir}: a change to it is seen only when something in ${inputDir} changes too`);
  }

  private pathOf(file: string): string {
    return safePath.join(this.directory, file);
  }
}

/** What tells one version of the file at `path` from another; a file that cannot be looked at has a state too. */
async function stateOf(path: string, inputDir: string): Promise<string> {
  try {
    const stats = await followedStat(path, inputDir);
    return stats === undefined ? 'absent' : [stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':');
  } catch (error) {
    return `refused: ${messageOf(error)}`;
  }
}

/** Whether `path` is really outside `directory`; one that cannot be followed is taken to be. */
function leadsOutOf(directory: string, path: string): boolean {
  try {
    return isUnderRoot(directory, path) === 'outside';
  } catch (error) {
    if (fsFaultOf(error) === undefined && !isLinkChainRefusedError(error)) throw error;
    return true;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
