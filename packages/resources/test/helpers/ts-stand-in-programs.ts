/** The `Program`s of the vendored TypeScript, over in-memory trees, that the resolve step's stand-ins are held to. */

import { toForwardSlash } from '@vibe-agent-toolkit/utils';

import type { ResolutionModeName, StandInFile } from '../../src/projection/ts-stand-ins.js';
import type { TsVariant } from '../../src/schemas/projection-ts.js';
import { tsFacadeOver, type TsFacade } from '../../src/ts-facade.js';
import type ts from '../../src/vendor/typescript.cjs';

import { vendoredTypeScript } from './ts-rows.js';

export const DIR = '/p';
export const MANIFEST = `${DIR}/package.json`;

/** An in-memory tree: absolute path to text. */
export type Tree = Readonly<Record<string, string>>;

/** The program-internal file members the oracle reads. */
export interface CollectedFile {
  readonly imports: readonly ts.StringLiteralLike[];
  readonly moduleAugmentations: readonly (ts.StringLiteral | ts.Identifier)[];
}

/** The program-internal member the type-reference oracle reads. */
interface WithDefaultMode {
  readonly getDefaultResolutionModeForFile: (file: ts.SourceFile) => ts.ResolutionMode;
}

/** A resolution host over an in-memory tree. */
function hostOf(tree: Tree): ts.ModuleResolutionHost {
  return {
    fileExists: (path) => tree[path] !== undefined,
    readFile: (path) => tree[path],
    directoryExists: (dir) => Object.keys(tree).some((path) => toForwardSlash(path).startsWith(`${toForwardSlash(dir)}/`)),
  };
}

/** @returns The facade over the vendored TypeScript, as the resolve step hands the stand-ins */
export function admitted(): TsFacade {
  return tsFacadeOver(vendoredTypeScript());
}

/** A real `Program` of `rootNames` over the tree, as `tsc` builds one (no parent links). */
export function programOf(tree: Tree, rootNames: readonly string[], options: ts.CompilerOptions): ts.Program {
  // The whole module: a test may build the program the stand-ins are compared with.
  const typescript = vendoredTypeScript() as typeof ts;
  const host: ts.CompilerHost = {
    ...hostOf(tree),
    getSourceFile: (name, languageVersionOrOptions) => {
      const text = tree[name];
      return text === undefined ? undefined : typescript.createSourceFile(name, text, languageVersionOrOptions);
    },
    getDefaultLibFileName: () => '/lib.d.ts',
    writeFile: () => undefined,
    getCurrentDirectory: () => '/',
    getCanonicalFileName: (name) => name,
    useCaseSensitiveFileNames: () => true,
    getNewLine: () => '\n',
  };
  return typescript.createProgram({ rootNames, options: { ...options, noLib: true, types: [] }, host });
}

/** The stand-in context for `fileName` in the tree, as the step builds it. */
export function standInFileOf(tree: Tree, fileName: string, options: ts.CompilerOptions, config = 'tsconfig.json'): StandInFile {
  const cache = vendoredTypeScript().createModuleResolutionCache('/', (name) => name, options);
  return { config, options, fileName, host: hostOf(tree), packageJsonInfoCache: cache.getPackageJsonInfoCache() };
}

/** The variant a file name parses under. */
export function variantOf(fileName: string): TsVariant {
  if (/\.d\.[mc]?ts$/.test(fileName)) return 'dts';
  if (fileName.endsWith('.tsx')) return 'tsx';
  return /\.[mc]?ts$/.test(fileName) ? 'ts' : 'js';
}

/** The 0-based offset of a 1-based line and column in `text`. */
export function offsetOf(text: string, line: number, column: number): number {
  const lines = text.split('\n');
  return lines.slice(0, line - 1).reduce((sum, current) => sum + current.length + 1, 0) + column - 1;
}

/** The option sets the matrix runs under: every module kind whose mode selection differs. */
export function optionSets(): Readonly<Record<string, ts.CompilerOptions>> {
  const { ModuleKind: module, ModuleResolutionKind: resolution } = vendoredTypeScript();
  const base = { allowJs: true };
  return {
    nodenext: { ...base, module: module.NodeNext, moduleResolution: resolution.NodeNext },
    node16: { ...base, module: module.Node16, moduleResolution: resolution.Node16 },
    bundlerCommonjs: { ...base, module: module.CommonJS, moduleResolution: resolution.Bundler },
    bundlerEsnext: { ...base, module: module.ESNext, moduleResolution: resolution.Bundler },
    preserve: { ...base, module: module.Preserve, moduleResolution: resolution.Bundler },
    // Import syntax does not affect resolution here, so only an override gives a mode.
    bundlerNoExports: { ...base, module: module.CommonJS, moduleResolution: resolution.Bundler, resolvePackageJsonExports: false, resolvePackageJsonImports: false },
  };
}

/** The program's mode for every collected reference of `fileName`, keyed by offset. */
export function oracleModes(program: ts.Program, fileName: string): Map<number, ResolutionModeName | null> {
  const typescript = vendoredTypeScript();
  const file = program.getSourceFile(fileName);
  if (file === undefined) throw new Error(`no ${fileName} in the program`);
  const name = (mode: ts.ResolutionMode): ResolutionModeName | null => {
    if (mode === typescript.ModuleKind.ESNext) return 'import';
    return mode === typescript.ModuleKind.CommonJS ? 'require' : null;
  };
  const modes = new Map<number, ResolutionModeName | null>();
  const own = file as unknown as CollectedFile;
  for (const usage of [...own.imports, ...own.moduleAugmentations]) {
    if (typescript.isStringLiteralLike(usage)) modes.set(usage.getStart(file), name(program.getModeForUsageLocation(file, usage)));
  }
  const fileDefault = (program as unknown as WithDefaultMode).getDefaultResolutionModeForFile(file);
  for (const directive of file.typeReferenceDirectives) modes.set(directive.pos, name(directive.resolutionMode ?? fileDefault));
  return modes;
}
