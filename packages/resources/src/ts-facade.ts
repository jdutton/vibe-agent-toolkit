/**
 * The one view of the vendored TypeScript that the stored-reduce steps are given: a frozen set of
 * admitted members and nothing else.
 *
 * ## Why a facade
 *
 * A subject's computation must be a function of the answers it was told. TypeScript ships three
 * ways to read the world behind that function's back: `sys` (the file system and the environment),
 * the `create*Host` and `createProgram` entry points that default to it, and the `set*` members that
 * write into a node. The facade admits none of them. It admits exactly the members the tsconfig parse,
 * the resolve step and their stand-ins call today, plus TypeScript's own path functions (internal, so
 * reached through `internals`), and every other member throws `TsFacadeError` naming itself.
 *
 * `ts-facade-conformance.integration.test.ts` holds the admitted set to that claim by observation:
 * it drives every admitted member in a second TypeScript instance whose `sys`, `fs` and `os` throw.
 *
 * ## Shape
 *
 * - Frozen. A write, a definition or a delete throws.
 * - An enum namespace (`ModuleKind`) is a frozen copy, so a write cannot reach the loaded module.
 * - A resolution entry point called with no host throws the facade's own error before TypeScript can
 *   fall back to `sys`.
 * - An admitted member the module lacks throws {@link vendoredTypeScriptLacks}, at construction.
 *
 * The facade loads nothing: it wraps a module its caller loaded through `vendored-typescript.ts`.
 */

import { VatError } from '@vibe-agent-toolkit/utils';

import type { TsPathFunctions } from './projection/synthetic-root.js';
import type ts from './vendor/typescript.cjs';
import { type VendoredTypeScript, vendoredTypeScriptLacks } from './vendored-typescript.js';

/** A member TypeScript's public API exports, called through the facade as is. */
const ADMITTED_FUNCTIONS = [
  'createModuleResolutionCache', 'createSourceFile', 'createTypeReferenceDirectiveResolutionCache', 'forEachChild',
  'getJSDocTags', 'getModeForUsageLocation', 'getOutputFileNames', 'isExternalModule', 'isExternalModuleNameRelative',
  'isStringLiteralLike', 'parseJsonSourceFileConfigFileContent', 'parseJsonText', 'resolveModuleName',
  'resolveTripleslashReference', 'resolveTypeReferenceDirective',
] as const;

/** The admitted values that are not functions: the version, and the enum namespaces (copied, frozen). */
const ADMITTED_VALUES = ['version'] as const;
const ADMITTED_ENUMS = ['ModuleKind'] as const;

/** The resolution entry points, and the argument that is their host: TypeScript reads `sys` when it is absent. */
const HOST_ARGUMENT: Readonly<Partial<Record<(typeof ADMITTED_FUNCTIONS)[number], number>>> = {
  resolveModuleName: 3,
  resolveTypeReferenceDirective: 3,
};

/** TypeScript's internal functions, off its public typings. */
const ADMITTED_INTERNAL_FUNCTIONS = [
  'combinePaths', 'containsPath', 'fileExtensionIs', 'getAllowJSCompilerOption', 'getCommonSourceDirectoryOfConfig',
  'getDefaultResolutionModeForFileWorker', 'getEmitScriptTarget', 'getImpliedNodeFormatForFileWorker',
  'getNormalizedAbsolutePath', 'getRelativePathFromDirectory', 'getResolutionDiagnostic', 'getRootLength',
  'getSetExternalModuleIndicator', 'getSupportedExtensions', 'getSupportedExtensionsWithJsonIfResolveJsonModule',
  'hasExtension', 'isDeclarationFileName', 'matchFiles', 'matchPatternOrExact', 'normalizePath',
  'resolutionExtensionIsTSOrJson', 'tryParsePatterns',
] as const;

/** The internal values: the option table the parse reads path options from. */
const ADMITTED_INTERNAL_VALUES = ['optionDeclarations'] as const;

type AdmittedMember = (typeof ADMITTED_FUNCTIONS)[number] | (typeof ADMITTED_VALUES)[number] | (typeof ADMITTED_ENUMS)[number];
type AdmittedInternal = (typeof ADMITTED_INTERNAL_FUNCTIONS)[number] | (typeof ADMITTED_INTERNAL_VALUES)[number];

/** `ts.matchFiles`' file system entries: the files and directories of one directory. */
interface FileSystemEntries {
  readonly files: readonly string[];
  readonly directories: readonly string[];
}

/** `getImpliedNodeFormatForFileWorker`'s answer: a format alone, or one found from a package scope. */
export type ImpliedNodeFormatAnswer = ts.ResolutionMode | {
  readonly impliedNodeFormat: ts.ResolutionMode;
  readonly packageJsonLocations: readonly string[];
  readonly packageJsonScope: { readonly packageDirectory: string } | undefined;
};

/** `tryParsePatterns`' answer, passed back to `matchPatternOrExact` unread. */
export interface ParsedPatterns {
  readonly parsedPatterns: never;
}

/** One entry of TypeScript's option table: its name and type, and whether it holds a file path. */
export interface OptionDeclaration {
  readonly name: string;
  readonly type: unknown;
  readonly isFilePath?: boolean;
  readonly element?: { readonly isFilePath?: boolean };
}

/** The internals the steps call, as the vendored build defines them. */
export interface TsInternals extends TsPathFunctions {
  getImpliedNodeFormatForFileWorker(fileName: string, cache: ts.PackageJsonInfoCache | undefined, host: ts.ModuleResolutionHost, options: ts.CompilerOptions): ImpliedNodeFormatAnswer;
  getSetExternalModuleIndicator(options: ts.CompilerOptions): (file: ts.SourceFile) => void;
  getDefaultResolutionModeForFileWorker(file: ts.SourceFile, options: ts.CompilerOptions): ts.ResolutionMode;
  getEmitScriptTarget(options: ts.CompilerOptions): ts.ScriptTarget;
  getSupportedExtensions(options: ts.CompilerOptions): readonly (readonly string[])[];
  getSupportedExtensionsWithJsonIfResolveJsonModule(options: ts.CompilerOptions, supported: readonly (readonly string[])[]): readonly (readonly string[])[];
  isDeclarationFileName(fileName: string): boolean;
  hasExtension(fileName: string): boolean;
  fileExtensionIs(path: string, extension: string): boolean;
  tryParsePatterns(paths: ts.MapLike<string[]>): ParsedPatterns;
  matchPatternOrExact(patterns: ParsedPatterns, candidate: string): unknown;
  getResolutionDiagnostic(options: ts.CompilerOptions, resolution: { readonly extension: string }, file: { readonly isDeclarationFile: boolean }): unknown;
  getAllowJSCompilerOption(options: ts.CompilerOptions): boolean;
  resolutionExtensionIsTSOrJson(extension: string): boolean;
  matchFiles(
    path: string, extensions: readonly string[] | undefined, excludes: readonly string[] | undefined, includes: readonly string[] | undefined,
    useCaseSensitiveFileNames: boolean, currentDirectory: string, depth: number | undefined,
    getFileSystemEntries: (path: string) => FileSystemEntries, realpath: (path: string) => string,
  ): string[];
  getCommonSourceDirectoryOfConfig(config: Pick<ts.ParsedCommandLine, 'options' | 'fileNames'>, ignoreCase: boolean): string;
  readonly optionDeclarations: readonly OptionDeclaration[];
}

/** The admitted view of the vendored TypeScript. */
export type TsFacade = Readonly<Pick<VendoredTypeScript, AdmittedMember>> & {
  readonly internals: Readonly<Pick<TsInternals, AdmittedInternal>>;
};

/** A refusal by the facade itself: an unadmitted member, a write, or a resolution call with no host. */
export class TsFacadeError extends VatError {
  /** The member the call named: `internals.<name>` for an internal. */
  readonly member: string;

  /**
   * @param member - The member named
   * @param message - What the facade refused
   */
  constructor(member: string, message: string) {
    super('TS_FACADE_REFUSED', message);
    this.name = 'TsFacadeError';
    this.member = member;
  }
}

/**
 * A frozen view that throws for any member it was not built with, and for every write.
 *
 * @param members - The admitted members; frozen by this call
 * @param prefix - `internals.` for the internals, so the error names the full member
 * @returns The view
 */
function guarded<T extends object>(members: T, prefix: string): T {
  Object.freeze(members);
  const refuse = (key: string | symbol, what: string): never => {
    const member = `${prefix}${String(key)}`;
    throw new TsFacadeError(member, `the TypeScript facade does not ${what} ${member}`);
  };
  return new Proxy(members, {
    get(target, key, receiver) {
      // A symbol is never a TypeScript member, and `then` is read by `await` and `Promise.resolve`.
      if (typeof key === 'symbol' || key === 'then') return Reflect.get(target, key, receiver) as unknown;
      if (!Object.hasOwn(target, key)) return refuse(key, 'admit');
      return Reflect.get(target, key, receiver) as unknown;
    },
    set: (_target, key) => refuse(key, 'write'),
    defineProperty: (_target, key) => refuse(key, 'define'),
    deleteProperty: (_target, key) => refuse(key, 'delete'),
    setPrototypeOf: () => refuse('prototype', 'set the'),
  });
}

/** A resolution entry point that throws the facade's own error when its host argument is absent. */
function requiringHost<A extends readonly unknown[], R>(member: string, hostIndex: number, call: (...args: A) => R): (...args: A) => R {
  return (...args: A): R => {
    if (args[hostIndex] === undefined || args[hostIndex] === null) {
      throw new TsFacadeError(member, `the TypeScript facade's ${member} needs a host: TypeScript would otherwise read the real file system`);
    }
    return call(...args);
  };
}

/**
 * @param value - What the module holds under `name`
 * @param name - The member
 * @param type - What the member must be
 * @param caller - Who relies on it, as the refusal names it
 * @returns The member
 * @throws {ParserUnavailableError} If the module lacks it
 */
function admitted(value: unknown, name: string, type: 'function' | 'string' | 'object', caller: string): unknown {
  if (typeof value !== type || value === null) throw vendoredTypeScriptLacks(name, caller);
  return value;
}

/**
 * Wrap a loaded TypeScript in the facade.
 *
 * @param typescript - The loaded vendored module (not loaded here)
 * @returns The frozen facade; every member it does not admit throws naming itself
 * @throws {ParserUnavailableError} If the module lacks an admitted member
 */
export function tsFacadeOver(typescript: VendoredTypeScript): TsFacade {
  const holder = typescript as VendoredTypeScript & Readonly<Record<string, unknown>>;
  const caller = 'the TypeScript facade';
  const internals: Record<string, unknown> = {};
  for (const name of ADMITTED_INTERNAL_FUNCTIONS) internals[name] = admitted(holder[name], name, 'function', caller);
  for (const name of ADMITTED_INTERNAL_VALUES) {
    internals[name] = Object.freeze([...admitted(holder[name], name, 'object', caller) as readonly unknown[]]);
  }
  const members: Record<string, unknown> = {};
  for (const name of ADMITTED_FUNCTIONS) {
    const call = admitted(holder[name], name, 'function', caller) as (...args: unknown[]) => unknown;
    const hostIndex = HOST_ARGUMENT[name];
    members[name] = hostIndex === undefined ? call : requiringHost(name, hostIndex, call);
  }
  for (const name of ADMITTED_VALUES) members[name] = admitted(holder[name], name, 'string', caller);
  for (const name of ADMITTED_ENUMS) members[name] = Object.freeze({ ...admitted(holder[name], name, 'object', caller) as object });
  members['internals'] = guarded(internals, 'internals.');
  return guarded(members, '') as unknown as TsFacade;
}
