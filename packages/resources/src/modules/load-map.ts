/** Loads an adopter's map or reduce: reads and compiles its modules, runs them once, and checks what it declares. */

import { type ParameterValue, readParameters } from '@vibe-agent-toolkit/schema/module-parameters';
import type { MapKind, ParameterSpecs, RowSpecs, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { VatError, visibleText } from '@vibe-agent-toolkit/utils';

import { isParseLimitError, isParseWorkerDiedError } from '../parse-limits.js';

import { type DeclaredByModule, type MapKinds, type ReadDeclaration, readMapDeclaration, readReduceDeclaration } from './declaration.js';
import type { ModuleFiles } from './files.js';
import type { MadeBy, ModuleJob, ModuleJobAnswer, RunModuleJob } from './jobs.js';
import { type PastLimit, pastLimitWords } from './limit-words.js';
import { Linker, type ModuleFile, pathOf } from './link.js';
import { type CompiledModule, type ModulePlace, packProgram, type PackedProgram, spelledPlace } from './program.js';

/** Why a module cannot be used. */
export interface ModuleRefusal {
  readonly code: 'CONFIG_INVALID';
  readonly at: ModulePlace;
  /** VAT's own words, which begin with the place and quote no value. */
  readonly message: string;
  /** What the module's own error said if it threw, or the engine's if it does not parse. It may quote the module. */
  readonly thrown: string | null;
  /** What the module printed as it loaded. */
  readonly printed: readonly string[];
}

/** A module that has been compiled, run once and checked. */
interface LoadedModule {
  readonly tables: TableSpecs;
  /** The parameters it declares, and what it is given for them. */
  readonly takes: ParameterSpecs;
  readonly parameters: Readonly<Record<string, ParameterValue>>;
  /** Everything its answer depends on but what it is given, a file or rows, and the runtime; `id` is a digest of it. */
  readonly program: PackedProgram;
}
/** A map, ready for files. */
export interface LoadedMap<Kind extends MapKind = never> extends LoadedModule {
  /** The kinds it lists: those of `Kind` for certain. {@link reads} tells the others. */
  readonly kinds: MapKinds & Readonly<Record<Kind, true>>;
}
/** A reduce, ready for the rows it asks for. */
export interface LoadedReduce extends LoadedModule { readonly rows: RowSpecs }
interface NotLoaded { readonly ok: false; readonly refusal: ModuleRefusal }
export type MapLoad = { readonly ok: true; readonly map: LoadedMap } | NotLoaded;
export type ReduceLoad = { readonly ok: true; readonly reduce: LoadedReduce } | NotLoaded;

/** Whether a map lists a kind, and so may be given files as it. */
export function reads<Kind extends MapKind>(map: LoadedMap, kind: Kind): map is LoadedMap<Kind> {
  return map.kinds[kind] === true;
}

interface ModuleToLoad {
  /** The module's file, relative to the repository, with `/`. */
  readonly module: string;
  /** What config gives; `{}` when it gives none. */
  readonly parameters: Readonly<Record<string, unknown>>;
}
interface LoadsFrom {
  readonly files: ModuleFiles;
  readonly runJob: RunModuleJob;
}

/** A module that cannot be used, on its way out of the load. */
class Refused extends VatError {
  constructor(readonly at: ModulePlace, problem: string, readonly thrown: string | null = null, readonly printed: readonly string[] = []) {
    super('CONFIG_INVALID', `${spelledPlace(at)}: ${problem}`);
  }
}

const pastLimit = (path: string, past: PastLimit, printed: readonly string[] = []): Refused => new Refused({ path, line: null }, `It could not be loaded: it ${pastLimitWords(past)}`, null, printed);

const isDeclarationFile = (path: string): boolean => /\.d\.m?ts$/.test(path) || /\.d\.[^/]*\.ts$/.test(path);

/** What a file's name alone says against it as a module, whoever names it. TypeScript compiles no declaration file. */
function nameProblem(path: string): string | undefined {
  if (isDeclarationFile(path)) return 'It is a declaration file, which has only types: take them with `import type`';
  return /\.(?:m?ts|m?js|json)$/.test(path) ? undefined : 'A module is a .ts, .mts, .js, .mjs or .json file';
}

/** A file to read, and who imports it: null for the module config names. */
interface Wanted {
  readonly path: string;
  /** As its importer writes it. */
  readonly specifier: string;
  readonly importer: ModulePlace | null;
}
const importsOf = (path: string, { imports }: CompiledModule): Wanted[] => imports.map(({ specifier, line }) => ({ path: pathOf(path, specifier), specifier, importer: { path, line } }));

/**
 * Loads one map. What is wrong with the module or its parameters is an answer; only a fault of VAT's own throws.
 */
export async function loadMap(from: LoadsFrom, wanted: ModuleToLoad): Promise<MapLoad> {
  const load = await loadModule(from, wanted, 'map', readMapDeclaration);
  return load.ok ? { ok: true, map: { ...load.module, kinds: load.declared.kinds } } : load;
}

/** Loads one reduce, as {@link loadMap} does a map. */
export async function loadReduce(from: LoadsFrom, wanted: ModuleToLoad): Promise<ReduceLoad> {
  const load = await loadModule(from, wanted, 'reduce', readReduceDeclaration);
  return load.ok ? { ok: true, reduce: { ...load.module, rows: load.declared.rows } } : load;
}

interface Loaded<Declared> { readonly declared: Declared; readonly module: LoadedModule }

/** @param read - Checks what a module of this kind declares */
async function loadModule<Declared extends DeclaredByModule>(from: LoadsFrom, wanted: ModuleToLoad, kind: MadeBy, read: (given: unknown) => ReadDeclaration<Declared>): Promise<{ readonly ok: true } & Loaded<Declared> | NotLoaded> {
  try {
    return { ok: true, ...await new ModuleLoader(from, wanted.module).load(wanted.parameters, kind, read) };
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    const { at, message, thrown, printed } = error;
    // The words may be the module's, so they are made safe to print here, before any caller has them.
    return { ok: false, refusal: { code: 'CONFIG_INVALID', at, message: visibleText(message), thrown: thrown === null ? null : visibleText(thrown), printed } };
  }
}

class ModuleLoader {
  readonly #from: LoadsFrom;
  readonly #entry: string;
  readonly #loaded = new Map<string, ModuleFile>();

  constructor(from: LoadsFrom, entry: string) {
    this.#from = from;
    this.#entry = entry;
  }

  async load<Declared extends DeclaredByModule>(given: Readonly<Record<string, unknown>>, kind: MadeBy, readDeclaration: (given: unknown) => ReadDeclaration<Declared>): Promise<Loaded<Declared>> {
    await this.#read([{ path: this.#entry, specifier: this.#entry, importer: null }]);
    const linker = new Linker(this.#loaded);
    const missing = linker.missing();
    if (missing !== undefined) {
      const { path, wanted: { specifier, line }, name, twice } = missing;
      throw new Refused({ path, line }, twice ? `\`${specifier}\` gives \`${name}\` from two files` : `\`${specifier}\` exports no \`${name}\`. If it is a type, mark it with \`import type\``);
    }
    const files = linker.program(this.#entry);
    // Before the declaration is read there are no tables to hold rows to, and none are made.
    const answer = await this.#run({ task: 'describe', program: packProgram({ entry: this.#entry, files, tables: {}, parameters: {} }) }, 0, this.#entry);
    const { printed } = answer;
    if (answer.outcome === 'over-limit') throw pastLimit(this.#entry, answer, printed);
    if (answer.outcome === 'stopped') throw new Refused(answer.at ?? this.#whole(), answer.problem, answer.words, printed);
    if (answer.made !== kind) throw new Refused(this.#whole(), `It is a ${answer.made}, and config names it as a ${kind}`, null, printed);
    const declares = readDeclaration(answer.declaration);
    if (!declares.ok) throw new Refused(this.#whole(), declares.problem, null, printed);
    const { declared } = declares;
    const read = readParameters(declared.parameters, given);
    if (!read.ok) throw new Refused(this.#whole(), `Config gives parameters that do not fit it: ${read.problem}`, null, printed);
    const { tables } = declared;
    return { declared, module: { tables, takes: declared.parameters, parameters: read.parameters, program: packProgram({ entry: this.#entry, files, tables, parameters: read.parameters }) } };
  }

  #whole(): ModulePlace {
    return { path: this.#entry, line: null };
  }

  /**
   * Reads these files, then all they import, each once. A wave is read at once and kept in its own order, so the
   * program's digest and the refusal a module gets never depend on which job ended first.
   */
  async #read(wave: readonly Wanted[]): Promise<void> {
    if (wave.length === 0) return;
    const read = await Promise.all(wave.map((wanted) => this.#readOne(wanted).catch((error: unknown) => ({ error }))));
    for (const each of read) {
      if ('error' in each) throw each.error;
      this.#loaded.set(each.path, each);
    }
    const next = new Map<string, Wanted>();
    for (const wanted of read.flatMap((each) => ('compiled' in each ? importsOf(each.path, each.compiled) : []))) {
      if (!this.#loaded.has(wanted.path) && !next.has(wanted.path)) next.set(wanted.path, wanted);
    }
    await this.#read([...next.values()]);
  }

  /** What to write for the `.js` that TypeScript has an import of a `.ts` file end in, when a module may be read from that file. */
  #spelledFor({ path, specifier }: Wanted): string {
    const asTypeScript = (name: string): string => name.replace(/\.(m?)js$/, '.$1ts');
    const other = asTypeScript(path);
    if (other === path || nameProblem(other) !== undefined || !this.#from.files.read(other).ok) return '';
    return `. Write \`${asTypeScript(specifier)}\`: that file is there`;
  }

  async #readOne(wanted: Wanted): Promise<ModuleFile> {
    const { path, importer } = wanted;
    const problem = nameProblem(path);
    const read = problem === undefined ? this.#from.files.read(path) : { ok: false as const, problem };
    if (!read.ok) throw new Refused({ path, line: null }, importer === null ? read.problem : `${read.problem}. ${spelledPlace(importer)} imports it${this.#spelledFor(wanted)}`);
    if (path.endsWith('.json')) return { path, text: read.text };
    const answer = await this.#run({ task: 'compile', path, content: read.text }, read.byteLength, path);
    if (!answer.ok) throw new Refused({ path, line: answer.line }, answer.problem);
    return { path, compiled: answer.compiled };
  }

  async #run<Job extends ModuleJob>(job: Job, byteLength: number, path: string): Promise<ModuleJobAnswer<Job>> {
    try {
      return await this.#from.runJob(job, byteLength);
    } catch (error) {
      if (isParseLimitError(error)) throw pastLimit(path, error);
      if (isParseWorkerDiedError(error)) throw new Refused({ path, line: null }, 'Its thread died as it was loaded');
      throw error;
    }
  }
}
