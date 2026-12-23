/**
 * CLI watch command implementation: look at the input about once a second, and compile what differs from the
 * last look. The system's own file watching is not used: what it tells of a link, a directory that comes
 * and goes, or a network drive differs by system, and a look sees them all the same way.
 *
 * Not promised: a change made and undone between two looks, or one that leaves a file's size, times and
 * identity as they were, is not seen. A change is seen within about a second, later on a very large tree.
 */

import { ExitCode } from '@vibe-agent-toolkit/schema';
import { fsFaultOf, mapWithConcurrency, relativeEscapesRoot, safePath } from '@vibe-agent-toolkit/utils';
import { followedStat } from '@vibe-agent-toolkit/utils/io';
import { handleTerminatingSignals } from '@vibe-agent-toolkit/utils/process';
import type { Command } from 'commander';

import { compileFiles, findMarkdownFiles, inputFile } from '../compiler/markdown-compiler.js';
import type { CompileOptions } from '../compiler/types.js';

import { addCompileOptions, printCompilationSummary } from './compile-utils.js';

/** The least time between two looks. */
const PAUSE_MS = 1000;
/** A pause is at least this many times the look before it, so looking takes a twentieth of the time at most. */
const PAUSE_PER_LOOK = 20;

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

      // A terminating signal ends the process, between two looks or in one (exit 0 where the signal
      // cannot, on Windows). A repeat with the first is swallowed; a later one ends it at once.
      const guard = handleTerminatingSignals({
        fallbackExitCode: ExitCode.OK,
        cleanup: () => {
          console.log('');
          console.log('Stopping file watcher...');
        },
      });
      try {
        await compileOnChange({ inputDir: input, outputDir: output, pattern: options.pattern, verbose: options.verbose }, async (ms) => {
          await new Promise((resolve) => { setTimeout(resolve, ms); });
        });
      } catch (error) {
        guard.release();
        console.error('Watcher error:', messageOf(error));
        process.exit(ExitCode.ERROR);
      }
    });
}

/**
 * Compile what the pattern matches, then again each file that changes, for ever. Two looks never overlap.
 *
 * @param options - Compilation options, as `compile` takes them
 * @param pause - Waits this many milliseconds before the next look
 * @throws What `pause` threw, or a defect
 */
export async function compileOnChange(options: CompileOptions, pause: (ms: number) => Promise<void>): Promise<void> {
  const compiler = new ChangeCompiler(options);
  for await (const looked of looks(compiler)) await pause(pauseAfter(looked));
}

/** One look each time the next is asked for, for ever. */
async function* looks(compiler: ChangeCompiler): AsyncGenerator<number> {
  for (;;) yield compiler.look();
}

/** How long to wait after a look that took `lookedMs`. */
export function pauseAfter(lookedMs: number): number {
  return Math.max(PAUSE_MS, lookedMs * PAUSE_PER_LOOK);
}

/** Compiles, at each look, the files that are not what they were at the last. */
class ChangeCompiler {
  /** Each file matched at the last look, and what it was; `undefined` before the first. */
  private last: ReadonlyMap<string, string> | undefined;
  /** The files whose last compilation failed: tried again beside the next change. */
  private failed: ReadonlySet<string> = new Set();
  /** What could not be read at the last look, already told. */
  private unreadable: ReadonlySet<string> = new Set();
  /** Whether the input directory was there at the last look. */
  private there = true;

  private readonly directory: string;

  constructor(private readonly options: CompileOptions) {
    this.directory = safePath.resolve(options.inputDir);
  }

  /** Look, and compile what differs: how long the look alone took. */
  async look(): Promise<number> {
    const { last } = this;
    const from = performance.now();
    await this.sayWhenNotThere();
    const { files, unreadable } = await this.listed(last === undefined);
    const now = new Map(await mapWithConcurrency(files, async (file) => [file, await stateOf(this.pathOf(file))] as const));
    const took = performance.now() - from;

    this.sayWhatIsUnreadable(unreadable);
    // What cannot be read any more is not known to be gone.
    for (const [file, state] of last ?? []) {
      if (!now.has(file) && [...unreadable.keys()].some((path) => isAtOrBelow(this.pathOf(file), path))) now.set(file, state);
    }
    this.last = now;
    if (last === undefined) this.compileFirst(now);
    else this.compileChanged(last, now);
    return took;
  }

  /** The input may be a mistyped one, and nothing else would tell it from an empty one. Said again when it goes again. */
  private async sayWhenNotThere(): Promise<void> {
    const there = (await stateOf(this.directory)) !== 'absent';
    if (!there && this.there) console.log(`Note: ${this.options.inputDir} is not there: waiting for it`);
    this.there = there;
  }

  /** The files matched, and each path the system would not show, with why: what is beneath it is left out. */
  private async listed(first: boolean): Promise<{ files: string[]; unreadable: ReadonlyMap<string, unknown> }> {
    const unreadable = new Map<string, unknown>();
    const files = await findMarkdownFiles(
      { ...this.options, verbose: first && this.options.verbose === true },
      { degrade: (error) => unreadable.set(safePath.resolve(fsFaultOf(error)?.path ?? this.directory), error) },
    );
    return { files, unreadable };
  }

  /** Name, once while it lasts, each path that cannot be read. */
  private sayWhatIsUnreadable(unreadable: ReadonlyMap<string, unknown>): void {
    for (const [path, error] of unreadable) {
      const shown = inputFile(this.options.inputDir, safePath.relative(this.directory, path));
      if (!this.unreadable.has(path)) console.error(`Watcher error: ${shown} is left out until it can be read: ${messageOf(error)}`);
    }
    this.unreadable = new Set(unreadable.keys());
  }

  private compileFirst(now: ReadonlyMap<string, string>): void {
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
    for (const file of changed) console.log(`[${time}] File ${last.has(file) ? 'changed' : 'added'}: ${file}`);
    const again = [...this.failed].filter((file) => now.has(file) && !changed.includes(file));
    const results = this.compile([...changed, ...again]);
    if (results.length > 0) printCompilationSummary(results);
  }

  private compile(files: readonly string[]): ReturnType<typeof compileFiles> {
    const results = compileFiles(files, this.options);
    this.failed = new Set(files.filter((_, index) => results[index]?.success !== true));
    return results;
  }

  private pathOf(file: string): string {
    return inputFile(this.directory, file);
  }
}

/** Whether `file` is `path` or beneath it, both absolute. */
function isAtOrBelow(file: string, path: string): boolean {
  return !relativeEscapesRoot(safePath.relative(path, file));
}

/** What tells one version of the file at `path`, its links followed, from another; one that cannot be looked at has a state too. */
async function stateOf(path: string): Promise<string> {
  try {
    // Its own root: the real path of any other is kept for the process, and a link may be pointed elsewhere.
    const stats = await followedStat(path, path);
    return stats === undefined ? 'absent' : [stats.ino, stats.size, stats.mtimeMs, stats.ctimeMs].join(':');
  } catch (error) {
    return `refused: ${messageOf(error)}`;
  }
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
