/** Small maps for the tests of the module loader, run on the test's own thread. */

import vm from 'node:vm';

import type { MapKind, TableSpecs } from '@vibe-agent-toolkit/schema/module-types';

import { openClosedTypeScript, type ReadScript } from '../../src/modules/closed-typescript.js';
import { compileModule } from '../../src/modules/compile.js';
import type { ModuleFiles } from '../../src/modules/files.js';
import type { MapAnswer, ModuleJob, RunModuleJob } from '../../src/modules/jobs.js';
import { LateFailures } from '../../src/modules/late-failures.js';
import { Linker, type ModuleFile } from '../../src/modules/link.js';
import { loadMap, type LoadedMap, reads } from '../../src/modules/load-map.js';
import type { MapOutcome } from '../../src/modules/map-file.js';
import { readMarkdown } from '../../src/modules/markdown-tree.js';
import { AUTHORING_SPECIFIER, type CompiledModule, packProgram, type PackedProgram } from '../../src/modules/program.js';
import { readTreeBy } from '../../src/modules/read-tree.js';
import { mappedFile, OpenProgram, runProgramJob } from '../../src/modules/run-program.js';
import { DEFAULT_PARSE_LIMITS, type ParseLimits } from '../../src/parse-limits.js';
import { readDataTree } from '../../src/projection/data-extractor.js';
import { once } from '../../src/projection/row-set-consumers.js';
import { loadVendoredTypeScript } from '../../src/vendored-typescript.js';

const typescript = await loadVendoredTypeScript();
/** What parses a script for the maps, opened by the first test that maps one. */
export const scripts: () => ReadScript = once(() => openClosedTypeScript());

/** Whether this engine has `using`. Node 22 gives its own `Symbol` a `dispose` that its engine lacks, so a new context is asked. */
export const LANGUAGE_HAS_USING = vm.runInNewContext("'dispose' in Symbol") === true;

export const ENTRY = 'tools/rule.ts';
const ANSWERS = { answers: { value: { type: 'text', max: 1024 } } } as const;

/** A map that answers one row a file: what `body` returns for `text`, as text. `head` is the module's top level. */
export function answering(body: string, head = ''): string {
  return `import { defineMap } from '${AUTHORING_SPECIFIER}'; ${head}
const answer = (text) => {${body}};
export default defineMap({ input: { kinds: ['raw'] }, tables: ${JSON.stringify(ANSWERS)}, map: ({ text }) => ({ answers: [{ value: String(answer(text)) }] }) });`;
}

/** As {@link answering}, but `body` is an expression over the `file` a map of these kinds is given. */
export function dataAnswering(body: string, kinds: readonly MapKind[]): string {
  return `import { defineMap } from '${AUTHORING_SPECIFIER}';
export default defineMap({ input: { kinds: ${JSON.stringify(kinds)} }, tables: ${JSON.stringify(ANSWERS)}, map: (file) => ({ answers: [{ value: ${body} }] }) });`;
}

/** @throws When it does not load, or does not list `kind` */
export async function loadedAs<Kind extends MapKind>(kind: Kind, source: string): Promise<LoadedMap<Kind>> {
  const load = await loadMap({ files: filesOf({ [ENTRY]: source }), runJob: jobsHere() }, { module: ENTRY, parameters: {} });
  if (!load.ok) throw new Error(load.refusal.message);
  if (!reads(load.map, kind)) throw new Error(`It reads no ${kind}`);
  return load.map;
}

/** What each file compiled to, by its path and text, which are all that a compile reads: many programs share a file. */
const compiledFiles = new Map<string, CompiledModule>();

function compiledOnce(path: string, text: string): CompiledModule {
  const key = JSON.stringify([path, text]);
  const held = compiledFiles.get(key);
  if (held !== undefined) return held;
  const answer = compileModule(typescript, path, text);
  if (!answer.ok) throw new Error(answer.problem);
  compiledFiles.set(key, answer.compiled);
  return answer.compiled;
}

/** Compiles `source` as {@link ENTRY}, beside `others`, which it imports as `./<name>`, for what it returns to be held to `tables`. */
export function programOf(source: string, others: Readonly<Record<string, string>> = {}, tables: TableSpecs = ANSWERS): PackedProgram {
  const files = Object.entries({ 'rule.ts': source, ...others }).map(([name, text]): ModuleFile => {
    const path = `tools/${name}`;
    if (name.endsWith('.json')) return { path, text };
    return { path, compiled: compiledOnce(path, text) };
  });
  return packProgram({ entry: ENTRY, files: new Linker(new Map(files.map((file) => [file.path, file]))).program(ENTRY), tables, parameters: {} });
}

/** What mapping a file by an {@link answering} map gives when its one row says `value`. */
export function factsOf(value: string, printed: readonly string[] = []): MapOutcome {
  const rows = { answers: [{ value }] };
  return { state: 'facts', rows, bytes: JSON.stringify(rows).length, printed };
}

/** What the one row of an {@link answering} map says, or how it failed. */
export function said(answer: MapAnswer): string {
  if (answer.outcome === 'rows') return String(answer.rows['answers']?.[0]?.['value']);
  return answer.outcome === 'stopped' ? `threw ${String(answer.words)}` : answer.outcome;
}

/** @returns A function that maps one text after another in one open program, as a parse thread does */
export function mappingBy(packed: PackedProgram): (text: string) => string {
  const program = new OpenProgram(packed);
  return (text) => said(program.map(mappedFile(text), DEFAULT_PARSE_LIMITS, false));
}
export function mapping(source: string, others: Readonly<Record<string, string>> = {}): (text: string) => string {
  return mappingBy(programOf(source, others));
}

/**
 * Runs jobs on the test's own thread, under no limit of time or heap.
 *
 * @param seen - Gets each job
 * @param late - What promises fail with, which only a thread of the pool can tell
 * @param limits - What a program is held to, over the defaults
 * @param read - What parses a script, in place of {@link scripts}
 */
export function jobsHere(seen: (job: ModuleJob) => void = () => undefined, late: LateFailures['next'] = () => Promise.resolve([]), limits: Partial<ParseLimits> = {}, read: () => ReadScript = scripts): RunModuleJob {
  const held = { ...DEFAULT_PARSE_LIMITS, ...limits };
  const run = (job: ModuleJob): Promise<unknown> => {
    seen(job);
    return job.task === 'compile' ? Promise.resolve(compileModule(typescript, job.path, job.content)) : runProgramJob(job, held, late, readTreeBy({ data: readDataTree, markdown: readMarkdown, script: once(read) }, held, (parse) => parse()));
  };
  return run as RunModuleJob;
}

/**
 * Gives `run` what promises really fail with, as a parse thread learns it, in place of the test runner's own listeners,
 * which would fail the run.
 */
export async function withLateFailures<Answer>(run: (next: LateFailures['next']) => Promise<Answer>): Promise<Answer> {
  const failures = new LateFailures();
  const before = process.listeners('unhandledRejection');
  process.removeAllListeners('unhandledRejection');
  process.on('unhandledRejection', failures.keep);
  try {
    return await run(failures.next);
  } finally {
    process.off('unhandledRejection', failures.keep);
    for (const each of before) process.on('unhandledRejection', each);
  }
}

/** Files that need no disk. Any other path is refused. */
export function filesOf(texts: Readonly<Record<string, string>>): ModuleFiles {
  return {
    read: (path) => {
      const text = texts[path];
      return text === undefined ? { ok: false, problem: 'It is not there' } : { ok: true, text, byteLength: Buffer.byteLength(text) };
    },
  };
}
