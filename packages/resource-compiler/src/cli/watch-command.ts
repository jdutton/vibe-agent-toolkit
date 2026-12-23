/**
 * CLI watch command implementation
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { fsFaultOf, mapWithConcurrency, relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { type DirectoriesWatch, followedStat, isLinkChainRefusedError, realpathNativeSync, watchDirectories } from '@vibe-agent-toolkit/utils/io';
import { handleTerminatingSignals } from '@vibe-agent-toolkit/utils/process';
import type { Command } from 'commander';

import { compileFiles, findMarkdownFiles, markdownFilesReach } from '../compiler/markdown-compiler.js';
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
    concerns: compiler.concerns,
    onChange: () => compiler.look(),
    onUnwatched: (directory, error) => compiler.isNotWatched(directory, error),
  });
}

/** Compiles, at each look, the files that are not what they were at the last. */
class ChangeCompiler {
  /** Whether a path relative to the input directory, or anything beneath it, is what the pattern looks for. */
  readonly concerns: (path: string) => boolean;
  /** Each file matched at the last look, and what it was; `undefined` before the first. */
  private last: ReadonlyMap<string, string> | undefined;
  /** The files whose last compilation failed: tried again beside the next change. */
  private failed: ReadonlySet<string> = new Set();
  /** What could not be read at the last look, already told. */
  private unreadable: ReadonlySet<string> = new Set();
  /** What is not watched, and why: told after the listing, which may say more of the same directory. */
  private readonly notWatched = new Map<string, unknown>();

  /** Whether the input directory was there at the last look. */
  private there = true;

  private readonly directory: string;

  constructor(private readonly options: CompileOptions) {
    this.directory = safePath.resolve(options.inputDir);
    this.concerns = markdownFilesReach(options);
  }

  async look(): Promise<void> {
    const { last } = this;
    await this.sayWhenNotThere();
    const { files, unreadable } = await this.listed(last === undefined);
    this.sayWhatIsMissing(unreadable);
    const now = new Map(await mapWithConcurrency(files, async (file) => [file, await stateOf(this.pathOf(file), this.directory)] as const));
    // What cannot be read any more is not known to be gone.
    for (const [file, state] of last ?? []) {
      if (!now.has(file) && [...unreadable.keys()].some((path) => isAtOrBelow(file, path))) now.set(file, state);
    }
    this.last = now;
    if (last === undefined) this.compileFirst(now);
    else this.compileChanged(last, now);
  }

  /** `directory` is told of at the next look. */
  isNotWatched(directory: string, error: unknown): void {
    this.notWatched.set(this.inInput(directory), error);
  }

  /** The input may be a mistyped one, and nothing else would tell it from an empty one. Said again when it goes again. */
  private async sayWhenNotThere(): Promise<void> {
    const there = (await stateOf(this.directory, this.directory)) !== 'absent';
    if (!there && this.there) console.log(`Note: ${this.options.inputDir} is not there: waiting for it`);
    this.there = there;
  }

  /** The files matched, and each path the system would not show, with why: what is beneath it is left out. */
  private async listed(first: boolean): Promise<{ files: string[]; unreadable: ReadonlyMap<string, unknown> }> {
    const unreadable = new Map<string, unknown>();
    const files = await findMarkdownFiles(
      { ...this.options, verbose: first && this.options.verbose === true },
      { degrade: (error) => unreadable.set(this.inInput(fsFaultOf(error)?.path ?? this.directory), error) },
    );
    return { files, unreadable };
  }

  /**
   * Name, once while it lasts, each path that cannot be read, and each directory that is not watched. Past
   * the system's limit that is every directory left, so those are counted.
   */
  private sayWhatIsMissing(unreadable: ReadonlyMap<string, unknown>): void {
    for (const [path, error] of unreadable) {
      if (!this.unreadable.has(path)) console.error(`Watcher error: ${this.shown(path)} is left out until it can be read: ${messageOf(error)}`);
    }
    const pastLimit: [path: string, error: unknown][] = [];
    for (const [path, error] of this.notWatched) {
      if (unreadable.has(path)) continue;
      if (fsFaultOf(error)?.faultClass === 'exhausted') pastLimit.push([path, error]);
      else console.error(`Watcher error: changes in ${this.shown(path)} are not seen: ${messageOf(error)}`);
    }
    const [first] = pastLimit;
    if (first !== undefined) {
      const what = pastLimit.length === 1 ? '' : `${pastLimit.length} directories, the first of them `;
      const end = pastLimit.length === 1 ? '' : ',';
      console.error(`Watcher error: changes in ${what}${this.shown(first[0])}${end} are not seen: ${messageOf(first[1])}`);
    }
    this.unreadable = new Set(unreadable.keys());
    this.notWatched.clear();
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

  /** A match that is a link to what the watch does not cover: say so. */
  private sayWhereUnseen(file: string): void {
    if (this.isSeen(file)) return;
    console.log(`Note: ${file} leads to a file that is not watched: a change to it is seen only when something watched changes too`);
  }

  /** Whether the file `file` really is lies in the input directory, where the pattern looks. */
  private isSeen(file: string): boolean {
    try {
      const real = safePath.relative(this.realDirectory(), realpathNativeSync(this.pathOf(file), this.directory));
      return !relativeEscapesRoot(real) && this.concerns(real);
    } catch (error) {
      if (fsFaultOf(error) === undefined && !isLinkChainRefusedError(error)) throw error;
      return false;
    }
  }

  /** `path` relative to the input directory, whichever of the directory's two spellings it was named by. */
  private inInput(path: string): string {
    const named = safePath.relative(this.directory, path);
    return relativeEscapesRoot(named) ? safePath.relative(this.realDirectory(), path) : named;
  }

  private realDirectory(): string {
    return realpathNativeSync(this.directory, this.directory);
  }

  private pathOf(file: string): string {
    return safePath.join(this.directory, file);
  }

  /** `path` as the operator named the input. */
  private shown(path: string): string {
    return safePath.join(this.options.inputDir, path);
  }
}

/** Whether `file` is `path` or beneath it, both relative to one directory; `''` is that directory. */
function isAtOrBelow(file: string, path: string): boolean {
  return !relativeEscapesRoot(safePath.relative(path, file));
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

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
