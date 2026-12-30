/** Runs a compiled module on a parse thread: once to read what it declares, then afresh for every file, or for every root's rows. */

import vm from 'node:vm';

import type { ColumnSpec, DataKind } from '@vibe-agent-toolkit/schema/module-types';

import { isStackOverflow, type OutputLimitName, overflowMessage, type ParseLimits } from '../parse-limits.js';
import type { UnreadData } from '../projection/data-extractor.js';
import { looksBinary } from '../projection/document-facts.js';
import { lineStarts, positionOf } from '../projection/line-index.js';
import { once } from '../projection/row-set-consumers.js';
import type { UnreadTs } from '../projection/ts-extractor.js';

import { type FencesOfFile, fencesOfFile } from './fences.js';
import { type ModuleContext, openModuleContext, settlePromises } from './frozen-context.js';
import type { InsideDeclared, InsideMapped, InsideProgram, InsideScript, InsideStop, ReturnCaps } from './inside-context.js';
import type { DescribeAnswer, DescribeJob, FileJob, MapAnswer, ModuleJobAnswer, ReduceAnswer, ReduceJob, Spoiled, Stopped } from './jobs.js';
import type { LateFailure } from './late-failures.js';
import type { ParsedMarkdown, TooDeep } from './markdown-tree.js';
import { DEFAULT_NAME, type ModulePlace, NAMED, PASS_ON, type PackedProgram, type Program, type ProgramFile, unpackProgram } from './program.js';
import type { ReadTree } from './read-tree.js';
import { checkReducedRows, checkRows, type OverLimit } from './rows.js';
import { type SortedRows, sortedRows } from './sorted-rows.js';
import { sourceLineOf } from './source-lines.js';
import { attempt } from './thrown.js';

/** The limits a job meets on its own thread; the pool holds it to the rest. */
type ModuleLimits = Pick<ParseLimits, OutputLimitName | 'stackMb'>;
type CodeFile = Extract<ProgramFile, { kind: 'code' }>;
type WhyStopped = Stopped | OverLimit;
/** Gives what the thread's promises failed with since it was last asked, once those due have failed. */
type TakeLate = () => Promise<readonly LateFailure[]>;

/** A file to map, with what every map of it would otherwise work out again. */
interface MappedFile {
  readonly text: string;
  readonly starts: () => readonly number[];
  /** Has an open program map it as its kind, and answer with an {@link InsideMapped}. */
  readonly ask: (given: ModuleContext['given'], caps: ReturnCaps) => string;
  /** What TypeScript threw in a map's question about a name, if it did. */
  readonly threw?: InsideScript['names']['threw'];
  readonly fences?: FencesOfFile;
}

/** A file that arrives as it is. */
export function mappedFile(text: string): MappedFile {
  const binary = looksBinary(text);
  return { text, starts: once(() => lineStarts(text)), ask: ({ raw }, caps) => raw(text, binary, caps) };
}
/** @param tree - What {@link ReadTree} made of `text` */
function mappedData(text: string, kind: DataKind, tree: string): MappedFile {
  return { text, starts: once(() => lineStarts(text)), ask: ({ data }, caps) => data(kind, text, tree, caps) };
}
function mappedScript(text: string, parsed: InsideScript): MappedFile {
  return { text, starts: once(() => lineStarts(text)), ask: ({ script }, caps) => script(parsed, text, caps), threw: parsed.names.threw };
}

function mappedMarkdown(text: string, { packed, fences: found }: ParsedMarkdown, readTree: ReadTree): MappedFile {
  const starts = once(() => lineStarts(text));
  const fences = fencesOfFile(found, starts, readTree);
  return { text, starts, ask: ({ markdown }, caps) => markdown(text, packed, caps), threw: fences.threw, fences };
}

/** The file of a job, ready to be mapped, or why it cannot be read. */
function fileOf(job: FileJob, readTree: ReadTree): MappedFile | UnreadData | UnreadTs | TooDeep {
  if (job.task === 'raw') return mappedFile(job.content);
  const read = readTree(job);
  switch (read.outcome) {
    case 'script': return mappedScript(job.content, read.script);
    case 'markdown': return mappedMarkdown(job.content, read, readTree);
    case 'tree': return mappedData(job.content, (job as { readonly kind: DataKind }).kind, read.packed);
    case 'defect':
    case 'breach': return read;
  }
}
/** A file of no text, which a program holds while it maps none. */
const NO_FILE = mappedFile('');
/** What the host of a file without fences is never asked. */
const noFences = (): never => { throw new Error('The file has no fences'); };

const stoppedBy = (problem: string, at: ModulePlace | null, words: string | null = null): Stopped => ({ outcome: 'stopped', problem, at, words });
const past = (limit: OverLimit['limit'], value: number, found?: number): OverLimit => ({ outcome: 'over-limit', limit, value, ...found === undefined ? {} : { found } });

/** The longest text a column can hold. */
function longestOf(spec: ColumnSpec): number {
  if (spec.type !== 'text') return 0;
  return 'oneOf' in spec ? Math.max(...spec.oneOf.map((text) => text.length)) : spec.max;
}

/**
 * An error of the engine's from compiling a file, made before any module has run: its words, and its line. The engine's
 * only word on the line is a stack that begins with `path:line`, that line, and a caret under the place.
 */
function syntaxErrorOf(thrown: unknown, { path, mappings }: CodeFile): Stopped {
  const { name, message, stack = '' } = thrown as Error;
  const [first = '', , caret = ''] = stack.split('\n');
  const line = /:(\d+)$/.exec(first)?.[1];
  return stoppedBy('It does not parse', { path, line: line === undefined || !caret.includes('^') ? null : sourceLineOf(mappings, Number(line), caret.indexOf('^') + 1) }, `${name}: ${message}`);
}

export class OpenProgram {
  readonly #program: Program;
  readonly #code: ReadonlyMap<string, CodeFile>;
  readonly #context: ModuleContext;
  /** The files the engine has yet to compile. */
  readonly #waiting: CodeFile[];
  #file: Pick<MappedFile, 'starts' | 'fences'> = NO_FILE;
  /** Whether a promise of its own may fail: nothing listed makes one, so only the keyword `async` does, which no escape can spell. */
  readonly #makesPromises: boolean;

  /** The prototype of the promises its modules make. */
  readonly promises: object;

  constructor(packed: PackedProgram) {
    this.#program = unpackProgram(packed);
    const { entry, files, tables, parameters } = this.#program;
    this.#waiting = files.filter((file) => file.kind === 'code');
    this.#makesPromises = this.#waiting.some(({ code }) => code.includes('async'));
    this.#code = new Map(this.#waiting.map((file) => [file.path, file]));
    this.#context = openModuleContext({
      locate: (offset) => {
        const { line, column } = positionOf(offset, this.#file.starts());
        return [line, column];
      },
      locateInFence: (fence, offset) => (this.#file.fences?.host.locateInFence ?? noFences)(fence, offset),
      parseFence: (fence, kind) => (this.#file.fences?.host.parseFence ?? noFences)(fence, kind),
    }, overflowMessage());
    this.promises = this.#context.promises;
    owners.set(this.promises, this);
    this.#context.given.open(JSON.stringify({
      entry, parameters,
      files: files.map((file) => (file.kind === 'json' ? file : { kind: file.kind, path: file.path, dependencies: file.dependencies, exports: file.exports })),
      textMax: Math.max(0, ...Object.values(tables).flatMap((columns) => Object.values(columns).map(longestOf))),
      tables: Object.fromEntries(Object.entries(tables).map(([table, columns]) => [table, Object.keys(columns)])),
    } satisfies InsideProgram));
  }

  /** Runs the module's top level and returns what it declares, still to be checked. */
  describe(limits: ModuleLimits): DescribeAnswer {
    const { said, printed } = this.#ask<InsideDeclared>(limits, ({ describe }) => describe());
    return { ...said.outcome === 'declared' ? said : this.#whyStopped(said, limits), printed };
  }

  /** Maps one file in modules run afresh. */
  map(file: MappedFile, limits: ModuleLimits, keepPrinted: boolean): MapAnswer {
    this.#file = file;
    const { text, ask } = file;
    const { said, printed } = this.#ask<InsideMapped>(limits, (given) => ask(given, limits));
    const answer = said.outcome === 'returned' ? checkRows(this.#program.tables, said.returned, text, limits) : this.#whyStopped(said, limits);
    return { ...answer, printed: keepPrinted ? printed : [] };
  }

  /** Reduces the rows of one root in modules run afresh. */
  reduce(rows: SortedRows, limits: ModuleLimits, keepPrinted: boolean): ReduceAnswer {
    const { said, printed } = this.#ask<InsideMapped>(limits, ({ reduce }) => reduce(rows, limits));
    const answer = said.outcome === 'returned' ? checkReducedRows(this.#program.tables, said.returned, limits) : this.#whyStopped(said, limits);
    return { ...answer, printed: keepPrinted ? printed : [] };
  }

  /**
   * `answer`, or a failure in its place when a promise of its modules' failed after they had returned. Once it is done,
   * nothing they left behind can still run, print or fail.
   */
  async settled<Answer extends DescribeAnswer | MapAnswer | ReduceAnswer>(answer: Answer, late: TakeLate, limits: ModuleLimits): Promise<Answer | (WhyStopped & Pick<Answer, 'printed'>)> {
    if (!this.#makesPromises) return answer;
    // A module may give its promise any prototype. One that is nobody's is its own: nothing else has run.
    const failure = (await late()).find(({ of }) => ((of === null ? undefined : owners.get(of)) ?? this) === this);
    if (failure === undefined || (answer.outcome !== 'rows' && answer.outcome !== 'declared')) return answer;
    const stopped = this.inPlaceOf(failure.reason, answer, limits);
    // That may have run the module's code once more.
    settlePromises(this.#context);
    await late();
    this.#context.given.printed();
    return stopped;
  }

  /** Lets go of the file it mapped, with what was parsed of it. */
  release(): void {
    this.#file = NO_FILE;
  }

  /** What stands in place of `answer` for a module that `reason` stopped. */
  inPlaceOf<Answer extends DescribeAnswer | MapAnswer | ReduceAnswer>(reason: unknown, { printed }: Answer, limits: ModuleLimits): WhyStopped & Pick<Answer, 'printed'> {
    return { ...this.#whyStopped(JSON.parse(this.#context.given.late(reason)) as InsideStop, limits), printed };
  }

  /** Asks the context for an answer once every file is compiled. */
  #ask<Said>(limits: ModuleLimits, ask: (given: ModuleContext['given']) => string): { readonly said: Said | WhyStopped; readonly printed: readonly string[] } {
    const { given } = this.#context;
    const said = this.#compile(limits) ?? JSON.parse(ask(given)) as Said;
    settlePromises(this.#context);
    return { said, printed: JSON.parse(given.printed()) as string[] };
  }

  /** Has the engine compile what is waiting. TypeScript parsed it, so it finds one of the few errors that only an engine looks for. */
  #compile(limits: ModuleLimits): WhyStopped | undefined {
    for (let file = this.#waiting[0]; file !== undefined; file = this.#waiting[0]) {
      const { path, code } = file;
      const compiled = attempt(() => vm.compileFunction(code, [PASS_ON, NAMED], { parsingContext: this.#context.global, filename: path }));
      if (!compiled.ok) return (compiled.thrown as Error).message === overflowMessage() ? past('stackMb', limits.stackMb) : syntaxErrorOf(compiled.thrown, file);
      this.#context.given.take(path, compiled.value);
      this.#waiting.shift();
    }
    return undefined;
  }

  #whyStopped(stop: InsideStop | Extract<InsideMapped, { outcome: 'over-rows' | 'over-bytes' }> | WhyStopped, limits: ModuleLimits): WhyStopped {
    switch (stop.outcome) {
      case 'stopped':
      case 'over-limit': return stop;
      case 'over-rows': return past('outputRows', limits.outputRows, stop.found);
      case 'over-bytes': return past('outputBytes', limits.outputBytes);
      case 'over-stack': return past('stackMb', limits.stackMb);
      case 'problem': return stoppedBy(stop.problem, stop.path === null ? null : { path: stop.path, line: null });
      case 'threw': return stoppedBy(
        stop.isError ? 'It threw an error' : 'It threw a value that is no `Error`, so VAT cannot tell its line',
        this.#placeOf(stop.frames),
        stop.words?.replaceAll(DEFAULT_NAME, 'default') ?? null,
      );
    }
  }

  /** The first place in the author's code that a throw passed, or null when it names none. */
  #placeOf(frames: Extract<InsideStop, { outcome: 'threw' }>['frames']): ModulePlace | null {
    for (const [path, line, column] of frames) {
      const file = this.#code.get(path);
      const own = file === undefined ? null : sourceLineOf(file.mappings, line, column);
      if (own !== null) return { path, line: own };
    }
    return null;
  }
}

/** Each open program, by {@link OpenProgram.promises}. */
const owners = new WeakMap<object, OpenProgram>();

/** Every program this thread maps by, open. What they hold counts against the thread's memory limit, which ends the thread. */
const openPrograms = new Map<string, OpenProgram>();

function opened(packed: PackedProgram): OpenProgram {
  const program = openPrograms.get(packed.id) ?? new OpenProgram(packed);
  openPrograms.set(packed.id, program);
  return program;
}

/**
 * What a parser threw in what the map just answered for asked of it, or nothing.
 *
 * @throws What a parser threw on a fence for any cause but a full stack: that is VAT's fault or its install's, and no map's
 */
function spoiledBy({ threw, fences }: MappedFile, program: OpenProgram, answer: MapAnswer, limits: ModuleLimits): Spoiled | undefined {
  const failed = fences?.failed();
  if (failed !== undefined) {
    if (!isStackOverflow(failed.error)) throw failed.error;
    return { outcome: 'spoiled', asked: 'fence', answer: { ...past('stackMb', limits.stackMb), printed: answer.printed } };
  }
  const thrown = threw?.();
  return thrown === undefined ? undefined : { outcome: 'spoiled', asked: 'name', answer: program.inPlaceOf(thrown.error, answer, limits) };
}

/** Runs a job of a compiled program's, on the thread that calls it. */
export async function runProgramJob(job: DescribeJob | FileJob | ReduceJob, limits: ModuleLimits, late: TakeLate, readTree: ReadTree): Promise<ModuleJobAnswer<typeof job>> {
  if (job.task === 'describe') {
    const program = new OpenProgram(job.program);
    return program.settled(program.describe(limits), late, limits);
  }
  if (job.task === 'reduce') {
    const [program, held] = [opened(job.program), { ...limits, ...job.caps }];
    return program.settled(program.reduce(sortedRows(job.rows), held, job.keepPrinted), late, held);
  }
  const file = fileOf(job, readTree);
  if ('outcome' in file) return file;
  // One after the other: each is settled before the next runs.
  return await job.programs.reduce<Promise<MapAnswer[] | Spoiled>>(async (before, packed) => {
    const answers = await before;
    if ('outcome' in answers) return answers;
    const program = opened(packed);
    const answer = await program.settled(program.map(file, limits, job.keepPrinted), late, limits);
    const spoiled = spoiledBy(file, program, answer, limits);
    program.release();
    if (spoiled !== undefined) return spoiled;
    answers.push(answer);
    return answers;
  }, Promise.resolve([]));
}
