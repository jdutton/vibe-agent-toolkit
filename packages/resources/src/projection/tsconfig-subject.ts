/**
 * The tsconfig subject: one demanded config's parse, as a function of one recording handle.
 *
 * Every question the parse asks, and the answer it is told, goes through the handle
 * (`subject-handle.ts`): the config's own text, the tree TypeScript's host reads, the case rule and the
 * document limits. The same record therefore serves a computed answer and validates a stored one. The
 * function reads no disk, holds no state between subjects, and decides nothing about a synthetic path
 * except through `synthetic-root.ts` (the closure check holds all three: `stored-reduce-closure.test.ts`,
 * and the `sole-recording-handle` lint rule on {@link parseTsconfigSubject}).
 *
 * It is its own module so its closure holds no loader state: it imports TypeScript as a type only, and
 * reaches it through `handle.ts`, the facade. The parse worker's job (`tsconfig-parse.ts`) makes the
 * handle; this module never learns what is behind it.
 *
 * ## What it answers
 *
 * A {@link TsconfigDocument}: the options (every path option root-relative), the member files (git
 * content only), the references, the `extends` chain, the error codes, the paths outside the root the
 * host was asked about, the literal `files`/`include` entries naming a path outside git content, and the
 * config's output map (root-relative). A `paths` target that `${configDir}` made absolute is stored
 * relative to the base TypeScript resolves it against, read from the raw config text and never inferred
 * from the substituted value.
 *
 * It marks the subject root-dependent (`handle.dependsOnRoot`) when it asked outside the root
 * (`outside-question`) or when a root-relative path field of the document leaves the root (`output`).
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';

import type { TsconfigDocument } from '../schemas/stored-reduce.js';
import type ts from '../vendor/typescript.cjs';

import type { SubjectCounts, TsconfigHandle } from './subject-handle.js';
import { SYNTHETIC_ROOT, syntheticPathsOf, type SyntheticPaths } from './synthetic-root.js';
import { outputMapOf } from './ts-output-map.js';
import { hasReferenceOutput } from './ts-stand-ins.js';
import { absoluteOptions, pathOptionNames, rootRelativeOptions } from './tsconfig-options.js';
import type { TsconfigAskedPath, TsconfigOptions, TsconfigReachOutsideGit, TsconfigTextLimits } from './tsconfig-parse.js';

/** What TypeScript leaves on a parsed config's source file (internal members). */
interface ConfigSourceFileInternals {
  readonly parseDiagnostics?: readonly ts.Diagnostic[];
  readonly extendedSourceFiles?: readonly string[];
  readonly configFileSpecs?: {
    readonly validatedFilesSpec?: readonly string[];
    readonly validatedIncludeSpecs?: readonly string[];
    readonly validatedFilesSpecBeforeSubstitution?: readonly string[];
    readonly validatedIncludeSpecsBeforeSubstitution?: readonly string[];
  };
}

/** TypeScript's spelling of the template it substitutes with the config's directory. */
const CONFIG_DIR_TEMPLATE = '${configDir}';
const NODE_MODULES = 'node_modules';

/**
 * The limits the job holds each text to, as the text its recorded `limits` call answers: every limit,
 * by name, in code-unit order. A different limit set is a different answer.
 *
 * @param limits - The job's document limits
 * @returns The text
 */
export function tsconfigLimitsText(limits: TsconfigTextLimits): string {
  const named: Readonly<Record<string, number>> = limits;
  return JSON.stringify(Object.keys(named).toSorted(compareCodeUnits).map((name) => [name, named[name]]));
}

/** @returns The document of a subject whose own text the job could not hand over: the job answers requests or a defect instead of it */
function placeholderDocument(subject: string): TsconfigDocument {
  return { path: subject, options: {}, fileNames: [], projectReferences: [], extends: [], errors: [], reachesOutsideGit: [], outsideAsks: [], outputs: [], referenceOutputs: [] };
}

/** @returns Whether a spec has no wildcard: a literal path */
function isLiteralSpec(spec: string): boolean {
  return !spec.includes('*') && !spec.includes('?');
}

/** @returns A root-relative path of a synthetic one: through the recorded `realpath` when inside the root, so a link maps to its member; as TypeScript's relativization gives otherwise */
function relativeOf(paths: SyntheticPaths, handle: TsconfigHandle, synthetic: string): string {
  if (!paths.isRooted(synthetic)) return synthetic;
  return paths.inside(synthetic) === undefined ? paths.relative(synthetic) : paths.relative(handle.host.realpath(synthetic));
}

/**
 * The `paths` targets the raw configs of the chain wrote beginning `${configDir}`, as TypeScript
 * substitutes them: the config's own directory is the substitution's base, whichever config in the chain
 * wrote the target.
 *
 * @returns The substituted spellings
 */
function substitutedTargets(paths: SyntheticPaths, directory: string, texts: readonly (string | undefined)[]): ReadonlySet<string> {
  const written = texts.flatMap((text) => rawPathsTargets(text));
  return new Set(written.filter((target) => paths.isSubstituted(target)).map((target) => paths.resolve(directory, target.replace(CONFIG_DIR_TEMPLATE, './'))));
}

/** @returns Every string target of the `compilerOptions.paths` a raw config text wrote */
function rawPathsTargets(text: string | undefined): string[] {
  const parsed: unknown = text === undefined || text === '' ? undefined : JSON.parse(text);
  const raw = (parsed as { compilerOptions?: { paths?: unknown } } | undefined)?.compilerOptions?.paths;
  if (typeof raw !== 'object' || raw === null) return [];
  return Object.values(raw).flatMap((targets): string[] => (Array.isArray(targets) ? targets.filter((target): target is string => typeof target === 'string') : []));
}

/**
 * The effective `paths`, each target `${configDir}` made absolute stored relative to the base
 * TypeScript resolves it against; every other target byte-identical.
 *
 * @returns The options with `paths` rewritten, or the options as they were with no `paths`
 */
function withRelativePaths(paths: SyntheticPaths, options: TsconfigOptions, parsed: ts.CompilerOptions, substituted: ReadonlySet<string>): TsconfigOptions {
  const effective = options['paths'] as Readonly<Record<string, readonly string[]>> | undefined;
  const named: Readonly<Record<string, unknown>> = parsed;
  const base = named['baseUrl'] ?? named['pathsBasePath'];
  if (effective === undefined || typeof base !== 'string' || substituted.size === 0) return options;
  const rewritten: Record<string, string[]> = {};
  for (const [pattern, targets] of Object.entries(effective)) {
    rewritten[pattern] = targets.map((target) => (substituted.has(target) ? paths.relativeToBase(base, target) : target));
  }
  return { ...options, paths: rewritten } as unknown as TsconfigOptions;
}

/** @returns The literal `files` and `include` entries naming a path outside git content, and the `files` asks the host never sees */
function literalsOutsideGit(handle: TsconfigHandle, paths: SyntheticPaths, directory: string, specs: NonNullable<ConfigSourceFileInternals['configFileSpecs']>): { readonly reaches: TsconfigReachOutsideGit[]; readonly asks: TsconfigAskedPath[] } {
  const reaches: TsconfigReachOutsideGit[] = [];
  const asks: TsconfigAskedPath[] = [];
  const files = specs.validatedFilesSpec ?? [];
  for (const [index, entry] of files.entries()) {
    const path = relativeOf(paths, handle, paths.resolve(directory, entry));
    // TypeScript takes a literal `files` entry without asking the host, and an outside one must still classify the config.
    if (paths.leavesRoot(path)) asks.push({ path, call: 'files', phase: 'inputs' });
    if (handle.contentPath(path) === undefined) reaches.push({ kind: 'files-entry', entry: specs.validatedFilesSpecBeforeSubstitution?.[index] ?? entry, path });
  }
  const includes = specs.validatedIncludeSpecs ?? [];
  for (const [index, entry] of includes.entries()) {
    if (!isLiteralSpec(entry)) continue;
    const path = relativeOf(paths, handle, paths.resolve(directory, entry));
    if (!handle.listed(path)) reaches.push({ kind: 'include-entry', entry: specs.validatedIncludeSpecsBeforeSubstitution?.[index] ?? entry, path });
  }
  return { reaches, asks };
}

/** @returns Every string of a path option's value: the string itself, or a list's strings */
function optionStrings(value: unknown): string[] {
  if (typeof value === 'string') return [value];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

/** @returns Every value of a document's root-relative path fields */
function pathValues(handle: TsconfigHandle, document: TsconfigDocument): string[] {
  const outputs = document.outputs.flatMap(([output, inputs]) => [output, ...inputs.map((input) => input)]);
  const { options } = document;
  const optionValues = pathOptionNames(handle.ts).flatMap((name) => optionStrings(options[name]));
  const configFile = options.configFile === undefined ? [] : [options.configFile.fileName];
  return [...document.fileNames, ...document.extends, ...document.projectReferences.map((reference) => reference.path), ...document.referenceOutputs, ...outputs, ...optionValues, ...configFile];
}

/** What {@link memberFileNames} reads. */
interface MemberInput {
  readonly handle: TsconfigHandle;
  readonly paths: SyntheticPaths;
  readonly directory: string;
  readonly specs: NonNullable<ConfigSourceFileInternals['configFileSpecs']>;
  readonly reaches: readonly TsconfigReachOutsideGit[];
  /** TypeScript's member file names, synthetic. */
  readonly names: readonly string[];
}

/** @returns The members, root-relative in the listing's spelling, less the literal `files` entries outside git content */
function memberFileNames(input: MemberInput): string[] {
  const { handle, paths, directory, specs, reaches } = input;
  const fold = (path: string): string => (handle.host.useCaseSensitiveFileNames ? path : path.toLowerCase());
  const filtered = new Set(reaches.filter((entry) => entry.kind === 'files-entry').map((entry) => fold(entry.path)));
  // A `files` entry as the listing spells it: a file named in another case on a folding root is one file name.
  const spelled = new Map((specs.validatedFilesSpec ?? []).map((entry) => relativeOf(paths, handle, paths.resolve(directory, entry))).map((path) => [fold(path), handle.contentPath(path) ?? path] as const));
  const memberPath = (name: string): string => {
    const inside = paths.inside(name);
    // Only a path naming `node_modules` can be through a link; every other member is already in the listing's spelling.
    return inside === undefined || inside.includes(NODE_MODULES) ? relativeOf(paths, handle, name) : inside;
  };
  return [...new Set(input.names.map(memberPath).filter((path) => !filtered.has(fold(path))).map((path) => spelled.get(fold(path)) ?? path))];
}

/**
 * Parse one demanded config.
 *
 * @param handle - The recording handle: the only thing this function asks anything of
 * @returns The subject's document and what it counted
 * @throws {Error} If the loaded TypeScript left no `configFileSpecs` on a parsed config
 */
export function parseTsconfigSubject(handle: TsconfigHandle): { readonly document: TsconfigDocument; readonly counts: SubjectCounts } {
  const { ts: typescript, subject, host } = handle;
  const foldsCase = !host.useCaseSensitiveFileNames;
  const paths = syntheticPathsOf(typescript.internals, foldsCase);
  const text = handle.configText(subject);
  if (text === undefined) return { document: placeholderDocument(subject), counts: {} };
  const fileName = paths.resolve(SYNTHETIC_ROOT, subject);
  const directory = paths.resolve(fileName, '..');
  const sourceFile = typescript.parseJsonText(fileName, text);
  const parsed = typescript.parseJsonSourceFileConfigFileContent(sourceFile, host, directory, undefined, fileName);
  const own = sourceFile as unknown as ConfigSourceFileInternals;
  if (own.configFileSpecs === undefined) throw new Error('the loaded TypeScript left no configFileSpecs on a parsed config, so the tsconfig parse cannot tell a literal entry from a pattern');
  const bases = (own.extendedSourceFiles ?? []).map((base) => relativeOf(paths, handle, base));
  const { reaches, asks } = literalsOutsideGit(handle, paths, directory, own.configFileSpecs);
  const fileNames = memberFileNames({ handle, paths, directory, specs: own.configFileSpecs, reaches, names: parsed.fileNames });
  const substituted = substitutedTargets(paths, directory, [text, ...bases.map((base) => (paths.leavesRoot(base) ? undefined : handle.configText(base)))]);
  const options = withRelativePaths(paths, rootRelativeOptions(typescript, parsed.options, (path) => relativeOf(paths, handle, path)), parsed.options, substituted);
  const absolute = absoluteOptions(typescript, options, (relative) => paths.resolve(SYNTHETIC_ROOT, relative)) as ts.CompilerOptions;
  const map = outputMapOf(typescript, { options: absolute, fileNames: fileNames.map((name) => paths.resolve(SYNTHETIC_ROOT, name)) }, foldsCase);
  const outsideAsks = [...handle.askedOutside(), ...asks].filter((ask) => paths.leavesRoot(ask.path) && (ask.phase === 'inputs' || !paths.isResolutionProbe(ask.path)));
  const document: TsconfigDocument = {
    path: subject,
    options,
    fileNames,
    projectReferences: (parsed.projectReferences ?? []).map((reference) => ({
      path: relativeOf(paths, handle, reference.path),
      originalPath: reference.originalPath ?? reference.path,
      circular: reference.circular === true,
    })),
    extends: bases,
    errors: [...(own.parseDiagnostics ?? []), ...parsed.errors].map((error) => ({ code: error.code, category: error.category })),
    reachesOutsideGit: reaches,
    outsideAsks,
    outputs: [...map?.entries ?? []].map(([output, inputs]) => [paths.relative(output), inputs.map((input) => paths.relative(input))] as const).sort((left, right) => compareCodeUnits(left[0], right[0])),
    referenceOutputs: fileNames.filter((name) => hasReferenceOutput(typescript, name)),
  };
  if (outsideAsks.length > 0) handle.dependsOnRoot('outside-question');
  if (pathValues(handle, document).some((value) => paths.leavesRoot(value))) handle.dependsOnRoot('output');
  return { document, counts: map?.counts ?? {} };
}
