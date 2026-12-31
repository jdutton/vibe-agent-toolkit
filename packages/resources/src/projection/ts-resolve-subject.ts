/**
 * One resolve subject: the import graph of one demanded config, computed through its recording
 * handle and nothing else. Every question the walk asks of the tree, the output map, the workspace
 * or a package's rows goes through the handle, which records it, so the same record serves a
 * computed answer and validates a stored one.
 *
 * The module imports no counter, no loader and no path API: TypeScript arrives as the handle's
 * facade, every path rule is `synthetic-root.ts`'s, and what the walk counted comes back in
 * `counts` for the caller to count. It holds no module state; the resolution caches and stand-ins
 * it builds belong to the one subject.
 *
 * ## What it walks
 *
 * A breadth-first walk from the config's root files (`fileNames`) over `file` targets records
 * `ts_program_files` (`distance`, `reachedOnly`). It follows a `file` target only when tsc's program
 * adds it (`joinsProgram`); a `member` target is recorded and never followed, and so are a `file`
 * target the output map redirected from another project's output, and a `file` target that is a root
 * file of a project in the config's `references` closure, whose declaration output tsc reads in
 * place of it. The walk starts from root files only. Each reference the collection rule keeps
 * (`collected`) gets one `ts_import_targets` row. One resolution-cache pair serves the subject, as
 * one pair serves a program in tsc: the caches memoize the host's answers, and TypeScript writes a
 * result upward only from the containing directory to the common prefix with the resolution's
 * `originalPath`, so no answer reaches a directory that cannot see the same link.
 *
 * ## What it does not do
 *
 * An unresolved reference is a row, never a refusal. A reached TS/JS file the handle has no facts
 * for ends the walk as `stuck` (one the credentials rule refuses is recorded, with no references of
 * its own), and a `package.json` TypeScript read that has no rows ends it as
 * `packageNoRows`; the caller turns either into the step's refusal, which needs the data stage's own
 * absence answer.
 */

import type { TsImportConditionRow, TsImportTargetRow, TsProgramFileRow, TsTargetKind } from '../schemas/projection-ts-resolve.js';
import type { TsImportsRow, TsVariant } from '../schemas/projection-ts.js';
import type { ResolveOutcome } from '../schemas/stored-reduce.js';
import type { TsFacade } from '../ts-facade.js';
import type ts from '../vendor/typescript.cjs';

import { bareSpecifierPackage } from './bare-specifier.js';
import type { ReachedFacts, ReachedWithheld, ResolveHandle, ResolveSubjectResult, SubjectCounts } from './subject-handle.js';
import { foldedBy, parentDirectoryWithoutTypeScript, syntheticPathsOf, SYNTHETIC_ROOT, type SyntheticPaths } from './synthetic-root.js';
import { collected, joinsProgram, pathsMatch, tripleSlashPathTarget, TsStandIns, type StandInFile } from './ts-stand-ins.js';
import { tsVariantOf } from './ts-variant.js';
import { absoluteOptions } from './tsconfig-options.js';

/** A row without its `root` column, which the caller adds. */
type Rootless<Row> = Omit<Row, 'root'>;

/** One resolution-cache pair. */
interface CachePair {
  readonly modules: ts.ModuleResolutionCache;
  readonly typeReferences: ts.TypeReferenceDirectiveResolutionCache;
}

/** The file a reference is resolved from. */
interface Containing {
  /** Root-relative. */
  readonly path: string;
  /** Synthetic. */
  readonly fileName: string;
  readonly caches: CachePair;
  readonly standIn: StandInFile;
}

/** What one reference resolved to, before classification. */
interface Resolved {
  /** Synthetic, as TypeScript answered it. */
  readonly fileName: string;
  /** Whether TypeScript found it through `node_modules`: the only `node_modules` entries are links. */
  readonly throughLink: boolean;
  /** Whether tsc adds the file to the program when it is a `file` target. */
  readonly joins: boolean;
}

/** A reference's outcome columns. */
type Outcome = Pick<TsImportTargetRow, 'targetKind' | 'target' | 'redirected'> & { readonly follows: boolean };

/** Where the walk stopped short of its end. */
type Stopped = Extract<ResolveOutcome, { readonly outcome: 'stuck' | 'packageNoRows' }>;

/**
 * Resolve the import graph of one demanded config.
 *
 * @param handle - The subject's recording handle
 * @returns The outcome (rows, or why the walk stopped) and what it counted
 */
export async function resolveConfigSubject(handle: ResolveHandle): Promise<ResolveSubjectResult> {
  const walk = new SubjectWalk(handle);
  const stopped = await walk.run();
  return { outcome: stopped ?? walk.resolved(), counts: walk.counts() };
}

/** The kinds TypeScript's module resolution answers (and `paths` applies to). */
function isModuleReference(kind: TsImportsRow['kind']): boolean {
  return kind !== 'referencePath' && kind !== 'referenceTypes' && kind !== 'referenceLib';
}

/** @returns The `ResolutionMode` TypeScript's resolvers take for a mode name */
function modeKind(kinds: TsFacade['ModuleKind'], mode: 'import' | 'require'): ts.ResolutionMode {
  return mode === 'import' ? kinds.ESNext : kinds.CommonJS;
}

/** One subject's walk and the rows it builds. */
class SubjectWalk {
  readonly #handle: ResolveHandle;
  readonly #paths: SyntheticPaths;
  readonly #options: ts.CompilerOptions;
  readonly #standIns: TsStandIns;
  readonly #fold: (name: string) => string;
  readonly #targets: Array<Rootless<TsImportTargetRow>> = [];
  readonly #programFiles: Array<Rootless<TsProgramFileRow>> = [];
  readonly #conditions: Array<Rootless<TsImportConditionRow>> = [];
  #caches: CachePair | undefined;
  #references = 0;
  #files = 0;
  #hosts = 0;

  constructor(handle: ResolveHandle) {
    this.#handle = handle;
    const foldsCase = !handle.host.useCaseSensitiveFileNames;
    this.#paths = syntheticPathsOf(handle.ts.internals, foldsCase);
    this.#fold = foldedBy(foldsCase);
    this.#options = absoluteOptions(handle.ts, handle.config.options, (relative) => this.#paths.resolve(SYNTHETIC_ROOT, relative)) as ts.CompilerOptions;
    this.#standIns = new TsStandIns(handle.ts);
  }

  /** @returns The relations' rows, once the walk ended */
  resolved(): ResolveOutcome {
    for (const row of this.#targets) if (row.target !== null && this.#paths.leavesRoot(row.target)) this.#handle.dependsOnRoot('output');
    for (const row of this.#programFiles) if (this.#paths.leavesRoot(row.path)) this.#handle.dependsOnRoot('output');
    return { outcome: 'resolved', rows: { ts_import_targets: this.#targets, ts_program_files: this.#programFiles, ts_import_conditions: this.#conditions } };
  }

  /** @returns What the walk counted */
  counts(): SubjectCounts {
    return {
      'resolve.ts.references': this.#references,
      'resolve.ts.files': this.#files,
      'resolve.ts.hosts': this.#hosts,
      'resolve.ts.modeStandIns': this.#standIns.created,
    };
  }

  /** @returns Where the walk stopped short of its end, or undefined when it ended */
  async run(): Promise<Stopped | undefined> {
    const roots = this.#handle.config.fileNames.filter((path) => !this.#handle.isReferencedSource(path));
    const distance = new Map(roots.map((path) => [path, 0]));
    const stopped = await this.#level([...distance.keys()], 0, distance);
    if (stopped === undefined) this.#files = distance.size;
    return stopped;
  }

  /** One breadth-first frontier: its facts in one request, each file in order, then the next frontier. */
  async #level(frontier: readonly string[], level: number, distance: Map<string, number>): Promise<Stopped | undefined> {
    if (frontier.length === 0) return undefined;
    const facts = await this.#handle.facts(frontier);
    const follows = this.#options.noResolve !== true;
    const next: string[] = [];
    for (const path of frontier) {
      this.#programFiles.push({ config: this.#handle.subject, path, distance: level, reachedOnly: level > 0 });
      const stopped = this.#visit(path, facts.get(path), follows, { distance, next });
      if (stopped !== undefined) return stopped;
    }
    return this.#level(next, level + 1, distance);
  }

  /** One reached file: its references' rows, and the files they add to the next level. */
  #visit(path: string, facts: ReachedFacts | ReachedWithheld | undefined, follows: boolean, walk: { readonly distance: Map<string, number>; readonly next: string[] }): Stopped | undefined {
    if (facts === undefined) {
      // A file the `ts` instance never parses (a `.json` input) has no references; any other stops the walk.
      const variant = tsVariantOf(path);
      return variant === undefined ? undefined : { outcome: 'stuck', path, variant };
    }
    // On the credentials list: reached, so a reference to it resolves, and never read, so the walk ends there.
    if (facts === 'withheld') return undefined;
    const reached = this.#targetsOf(path, facts);
    const [missed] = this.#handle.missedPackages();
    if (missed !== undefined) return { outcome: 'packageNoRows', path: missed };
    for (const { row } of reached) this.#targets.push(row);
    this.#references += reached.length;
    const level = (walk.distance.get(path) ?? 0) + 1;
    for (const { row: { target }, follows: joins } of reached) {
      if (!follows || !joins || target === null || walk.distance.has(target) || this.#handle.isReferencedSource(target)) continue;
      walk.distance.set(target, level);
      walk.next.push(target);
    }
    return undefined;
  }

  /** @returns The target row of every collected reference of one file, and whether the walk follows it */
  #targetsOf(path: string, facts: ReachedFacts): Array<{ readonly row: Rootless<TsImportTargetRow>; readonly follows: boolean }> {
    const containing = this.#containing(path);
    const isModule = this.#standIns.isModuleFile(containing.standIn, { variant: facts.variant, moduleSyntax: facts.file.moduleSyntax, hasJsx: facts.file.hasJsx });
    const kept = facts.imports.filter((row) => collected(this.#handle.ts, row, { variant: facts.variant, isModule }) && !this.#skippedUnderNoResolve(row));
    return kept.map((row) => this.#targetOf(containing, facts.variant, row));
  }

  /** Under `noResolve` a `Program` processes no `referencePath` or `referenceTypes` directive. */
  #skippedUnderNoResolve(row: TsImportsRow): boolean {
    return this.#options.noResolve === true && (row.kind === 'referencePath' || row.kind === 'referenceTypes');
  }

  /** The containing file: its synthetic name, the subject's caches and its stand-in file. */
  #containing(path: string): Containing {
    const fileName = this.#paths.synthetic(path);
    const caches = this.#cachesOfSubject();
    const standIn: StandInFile = { config: this.#handle.subject, options: this.#options, fileName, host: this.#handle.host, packageJsonInfoCache: caches.modules.getPackageJsonInfoCache() };
    return { path, fileName, caches, standIn };
  }

  /** @returns The subject's one cache pair, created and counted on first use */
  #cachesOfSubject(): CachePair {
    if (this.#caches !== undefined) return this.#caches;
    const { ts: typescript } = this.#handle;
    const modules = typescript.createModuleResolutionCache(SYNTHETIC_ROOT, this.#fold, this.#options);
    this.#caches = { modules, typeReferences: typescript.createTypeReferenceDirectiveResolutionCache(SYNTHETIC_ROOT, this.#fold, this.#options, modules.getPackageJsonInfoCache()) };
    this.#hosts += 1;
    return this.#caches;
  }

  /** One reference's row, and whether the walk follows it. */
  #targetOf(containing: Containing, variant: TsVariant, row: TsImportsRow): { readonly row: Rootless<TsImportTargetRow>; readonly follows: boolean } {
    const mode = this.#standIns.modeOf(containing.standIn, row);
    const { specifier } = row;
    // The collection rule (`collected`) keeps only a reference with a literal specifier.
    if (specifier === null) throw new Error(`The collection rule kept reference ${String(row.ordinal)} of '${containing.path}', which has no literal specifier.`);
    const matched = isModuleReference(row.kind) && pathsMatch(this.#handle.ts, this.#options, specifier);
    const { follows, ...outcome } = this.#outcomeOf(containing, { row, variant }, { specifier, mode, matched });
    return {
      row: { config: this.#handle.subject, path: containing.path, ordinal: row.ordinal, kind: row.kind, specifier, mode, ...outcome, package: row.package, pathsMatched: matched },
      follows,
    };
  }

  /** The outcome of one reference: resolved and classified, or why not. */
  #outcomeOf(
    containing: Containing,
    reference: { readonly row: TsImportsRow; readonly variant: TsVariant },
    asked: { readonly specifier: string; readonly mode: 'import' | 'require' | null; readonly matched: boolean },
  ): Outcome {
    const { row } = reference;
    if (row.kind === 'referenceLib') return { targetKind: 'lib', target: null, redirected: false, follows: false };
    const resolved = this.#resolve(containing, reference, asked.specifier, asked.mode);
    if (resolved === undefined) return { targetKind: this.#unresolvedKind(containing.path, row, asked.matched), target: null, redirected: false, follows: false };
    return this.#mapped(containing, row, resolved);
  }

  /** TypeScript's answer for one reference, or undefined when it resolved none. */
  #resolve(containing: Containing, reference: { readonly row: TsImportsRow; readonly variant: TsVariant }, specifier: string, mode: 'import' | 'require' | null): Resolved | undefined {
    const { ts: typescript, host } = this.#handle;
    const options = this.#options;
    const { kind } = reference.row;
    if (kind === 'referencePath') {
      const fileName = tripleSlashPathTarget(typescript, specifier, containing.fileName, options, (path) => host.fileExists(path));
      return fileName === undefined ? undefined : { fileName, throughLink: false, joins: true };
    }
    const kinds = typescript.ModuleKind;
    const resolutionMode = mode === null ? undefined : modeKind(kinds, mode);
    if (kind === 'referenceTypes') {
      const directive = typescript.resolveTypeReferenceDirective(specifier, containing.fileName, options, host, undefined, containing.caches.typeReferences, resolutionMode).resolvedTypeReferenceDirective;
      return directive?.resolvedFileName === undefined ? undefined : { fileName: directive.resolvedFileName, throughLink: directive.isExternalLibraryImport === true, joins: true };
    }
    const module = typescript.resolveModuleName(specifier, containing.fileName, options, host, containing.caches.modules, undefined, resolutionMode).resolvedModule;
    if (module === undefined) return undefined;
    const joins = joinsProgram(typescript, options, { kind, extension: module.extension, containing: reference.variant });
    return { fileName: module.resolvedFileName, throughLink: module.isExternalLibraryImport === true, joins };
  }

  /**
   * A resolved path through the link map (`realpath`, which TypeScript already applied unless
   * `preserveSymlinks`), then the output map, then classified. Only a `file` target the program
   * adds and the output map did not redirect is followed: a redirected one stands for another
   * project's output, which tsc reads as that output, so its source is a leaf like a member's.
   */
  #mapped(containing: Containing, row: TsImportsRow, resolved: Resolved): Outcome {
    const handle = this.#handle;
    const real = handle.host.realpath(resolved.fileName);
    const sources = handle.outputSources(real);
    const [only] = sources;
    if (sources.length > 1) {
      this.#conditions.push(this.#ambiguity(containing, row, real, sources));
      return { targetKind: 'unresolved', target: null, redirected: false, follows: false };
    }
    const redirected = only !== undefined;
    const fileName = only ?? real;
    const target = handle.contentPath(fileName);
    if (!redirected && handle.isUnderOutput(fileName)) return { targetKind: 'outputUnmapped', target, redirected, follows: false };
    if (target === null) return { targetKind: 'unresolved', target, redirected, follows: false };
    if (resolved.throughLink) return { targetKind: 'member', target, redirected, follows: false };
    return { targetKind: 'file', target, redirected, follows: resolved.joins && !redirected };
  }

  /** @returns A synthetic path as a message names it: root-relative when inside the root */
  #named(path: string): string {
    return this.#paths.inside(path) ?? path;
  }

  /** The `TS_OUTPUT_REDIRECT_AMBIGUOUS` condition of a reference resolved to an output with two sources. */
  #ambiguity(containing: Containing, row: TsImportsRow, output: string, sources: readonly string[]): Rootless<TsImportConditionRow> {
    const named = sources.map((source) => `'${this.#handle.contentPath(source) ?? this.#named(source)}'`).join(' and ');
    return {
      config: this.#handle.subject,
      path: containing.path,
      ordinal: row.ordinal,
      code: 'TS_OUTPUT_REDIRECT_AMBIGUOUS',
      message: `'${row.specifier ?? ''}' resolves to the output '${this.#handle.contentPath(output) ?? this.#named(output)}', which the output map maps from ${named}, so it is unresolved`,
      pinnedMajor: null,
      declaredMajors: null,
      manifests: null,
    };
  }

  /**
   * Why a reference TypeScript did not resolve failed, by its specifier: a `paths` alias, a
   * relative, absolute or `#` specifier is `unresolved`; a builtin `builtin`; a bare specifier
   * naming a workspace member with no link from the file `memberUndeclared` (with a link,
   * `unresolved`); any other bare specifier `external`.
   */
  #unresolvedKind(path: string, row: TsImportsRow, matched: boolean): TsTargetKind {
    if (matched || row.kind === 'referencePath') return 'unresolved';
    const specifier = row.specifier ?? '';
    if (this.#handle.isBuiltin(row.kind, specifier)) return 'builtin';
    const named = bareSpecifierPackage(specifier);
    if (named === null) return 'unresolved';
    if (this.#handle.memberNamed(named) === undefined) return 'external';
    return this.#linkVisible(path, named) ? 'unresolved' : 'memberUndeclared';
  }

  /** @returns Whether a link `<D>/node_modules/<name>` exists for a directory `D` holding the file or above it: one recorded call, whose answer climbs */
  #linkVisible(path: string, name: string): boolean {
    return this.#handle.linkVisible(parentDirectoryWithoutTypeScript(path), name);
  }
}
