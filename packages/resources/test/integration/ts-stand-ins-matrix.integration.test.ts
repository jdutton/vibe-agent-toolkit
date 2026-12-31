/**
 * The resolve step's stand-ins (`ts-stand-ins.ts`) against a real `Program` for every combination of what TypeScript
 * reads: a stand-in's mode and module-ness equal the real file's for every template, across module kinds, package
 * scopes and extensions. Integration tier: it compiles a program for each option set and scope.
 */

import { describe, expect, it } from 'vitest';

import { MODE_STAND_IN_TEMPLATES, MODULE_STAND_IN_TEMPLATES, STAND_IN_SPECIFIER, TsStandIns } from '../../src/projection/ts-stand-ins.js';
import type { TsVariant } from '../../src/schemas/projection-ts.js';
import type ts from '../../src/vendor/typescript.cjs';
import { loadTypeScriptBeforeAll, tsRowsOf, vendoredTypeScript } from '../helpers/ts-rows.js';
import { admitted, DIR, MANIFEST, offsetOf, optionSets, oracleModes, programOf, standInFileOf, variantOf, type Tree } from '../helpers/ts-stand-in-programs.js';

loadTypeScriptBeforeAll();

/** The package scopes the matrix runs under: the manifest text, or none. */
const SCOPES: Readonly<Record<string, string | undefined>> = {
  module: '{"type":"module"}',
  commonjs: '{"type":"commonjs"}',
  untyped: '{}',
  none: undefined,
};

const EXTENSIONS = ['.ts', '.mts', '.cts', '.tsx', '.d.ts', '.d.mts', '.js', '.mjs', '.cjs', '.jsx'] as const;

/** The real file of every mode template valid in a variant: each shape with its own specifier, among other statements. */
function realModeText(variant: TsVariant): string {
  const shapes = MODE_STAND_IN_TEMPLATES.filter((template) => template.variants.includes(variant));
  const statements = shapes.map((template, index) =>
    template.text.replaceAll(STAND_IN_SPECIFIER, `dep${index}`).replaceAll(/\bT\b/g, `T${index}`).replaceAll(/\bt\b/g, `t${index}`),
  );
  // The directives must lead the file; every other statement follows, between unrelated ones.
  const directives = statements.filter((text) => text.startsWith('///'));
  const rest = statements.filter((text) => !text.startsWith('///'));
  return [...directives, 'const before = 1;\n', ...rest, 'function after() { return before; }\n'].join('');
}

/** One program of the mode matrix: an option set and a package scope, holding a file of every extension. */
interface ModeCase {
  readonly setName: string;
  readonly options: ts.CompilerOptions;
  readonly scopeName: string;
  readonly manifest: string | undefined;
}

/** @returns Every program of the mode matrix */
function modeCases(): ModeCase[] {
  return Object.entries(optionSets()).flatMap(([setName, options]) =>
    Object.entries(SCOPES).map(([scopeName, manifest]) => ({ setName, options, scopeName, manifest })),
  );
}

/** A tree of `files` and, when given, the package manifest above them. */
function treeOf(files: Tree, manifest: string | undefined): Tree {
  return { ...files, ...(manifest === undefined ? {} : { [MANIFEST]: manifest }) };
}

/** The rows of each real text, extracted once: no option set or scope moves them. */
const rowsOfText = new Map<string, ReturnType<typeof tsRowsOf>>();
function realRows(text: string, variant: TsVariant): ReturnType<typeof tsRowsOf> {
  const key = `${variant}:${text}`;
  const rows = rowsOfText.get(key) ?? tsRowsOf(text, variant);
  rowsOfText.set(key, rows);
  return rows;
}

/** What a sweep compared, and a line for each answer that is not the program's: asserted once, as an `expect` an answer costs more than the answer. */
interface Compared {
  readonly count: number;
  readonly wrong: readonly string[];
}

/** @returns What every program of a sweep compared, together */
function together(cases: readonly Compared[]): Compared {
  return { count: cases.reduce((sum, { count }) => sum + count, 0), wrong: cases.flatMap(({ wrong }) => wrong) };
}

/** Compare every mode-kind row of each extension's real file with the program's mode. */
function compareModeCase({ setName, options, scopeName, manifest }: ModeCase): Compared {
  const files = EXTENSIONS.map((extension) => {
    const variant = variantOf(`file${extension}`);
    return { extension, variant, fileName: `${DIR}/src/file${extension}`, text: realModeText(variant) };
  });
  const tree = treeOf(Object.fromEntries(files.map(({ fileName, text }) => [fileName, text])), manifest);
  const program = programOf(tree, files.map(({ fileName }) => fileName), options);
  const standIns = new TsStandIns(admitted());
  const wrong: string[] = [];
  let count = 0;
  for (const { extension, variant, fileName, text } of files) {
    const oracle = oracleModes(program, fileName);
    const context = standInFileOf(tree, fileName, options, setName);
    // `require` outside JavaScript is never collected, so no mode is asked of it.
    const rows = realRows(text, variant).imports.filter((row) => row.kind !== 'require' || variant === 'js');
    for (const row of rows) {
      const offset = offsetOf(text, row.line, row.column);
      const program = oracle.has(offset) ? oracle.get(offset) : 'not collected';
      const standIn = standIns.modeOf(context, row);
      if (standIn !== program) wrong.push(`${setName}/${scopeName}/${extension} ${row.kind} typeOnly=${String(row.typeOnly)} rm=${String(row.resolutionMode)}: ${String(standIn)}, and in the program ${String(program)}`);
    }
    count += rows.length;
  }
  return { count, wrong };
}

/** A real file text with the two syntax facts, among other statements. */
function realModuleText(moduleSyntax: boolean, hasJsx: boolean): string {
  return `const a = 1;\n${moduleSyntax ? 'export const b = a;\n' : ''}${hasJsx ? 'const c = <div>{a}</div>;\n' : ''}function d() { return a; }\n`;
}

/** One program of the module-detection matrix, holding a file of every (extension, template). */
interface ModuleCase {
  readonly options: ts.CompilerOptions;
  readonly manifest: string | undefined;
}

/** @returns The option sets module detection runs under: every `(jsx, moduleDetection, module kind)` */
function moduleOptionSets(): ts.CompilerOptions[] {
  const { JsxEmit: jsx, ModuleDetectionKind: detection, ModuleKind: module, ModuleResolutionKind: resolution } = vendoredTypeScript();
  const bases = [{ module: module.NodeNext, moduleResolution: resolution.NodeNext }, { module: module.ESNext, moduleResolution: resolution.Bundler }];
  const jsxOptions = [undefined, jsx.Preserve, jsx.ReactJSX, jsx.ReactJSXDev].map((value) => (value === undefined ? {} : { jsx: value }));
  const detections = [undefined, detection.Auto, detection.Force, detection.Legacy].map((value) => (value === undefined ? {} : { moduleDetection: value }));
  return jsxOptions.flatMap((jsxOption) => detections.flatMap((moduleDetection) => bases.map((base) => ({ ...base, allowJs: true, ...jsxOption, ...moduleDetection }))));
}

/** @returns Every `(option set, package scope)` */
function moduleCases(): ModuleCase[] {
  return moduleOptionSets().flatMap((options) => [SCOPES['module'], undefined].map((manifest) => ({ options, manifest })));
}

/** Every `(extension, template of its variant)`, as a real file. */
const MODULE_FILES = EXTENSIONS.flatMap((extension) => {
  const variant = variantOf(`file${extension}`);
  return MODULE_STAND_IN_TEMPLATES.filter((candidate) => candidate.variant === variant).map(({ moduleSyntax, hasJsx }, index) => ({
    extension,
    variant,
    moduleSyntax,
    hasJsx,
    fileName: `${DIR}/src/file${String(index)}${extension}`,
    text: realModuleText(moduleSyntax, hasJsx),
  }));
});

/** Compare module detection for every real file with the program's. */
function compareModuleCase({ options, manifest }: ModuleCase): Compared {
  const typescript = vendoredTypeScript();
  const tree = treeOf(Object.fromEntries(MODULE_FILES.map(({ fileName, text }) => [fileName, text])), manifest);
  const program = programOf(tree, MODULE_FILES.map(({ fileName }) => fileName), options);
  const standIns = new TsStandIns(admitted());
  const wrong = MODULE_FILES.flatMap(({ extension, variant, moduleSyntax, hasJsx, fileName }) => {
    const real = typescript.isExternalModule(program.getSourceFile(fileName) as ts.SourceFile);
    const standIn = standIns.isModuleFile(standInFileOf(tree, fileName, options), { variant, moduleSyntax, hasJsx });
    return standIn === real ? [] : [`${JSON.stringify(options)} scope=${String(manifest)} ${extension} ${JSON.stringify({ moduleSyntax, hasJsx })}: ${String(standIn)}, and in the program ${String(real)}`];
  });
  return { count: MODULE_FILES.length, wrong };
}

describe('mode stand-ins', () => {
  it('answers every template as a real file of the same shape does, under every module kind, package scope and extension', () => {
    const { count, wrong } = together(modeCases().map(compareModeCase));
    expect(wrong).toStrictEqual([]);
    // Every template, in every variant it is valid in, under every option set and scope.
    expect(count).toBeGreaterThanOrEqual(MODE_STAND_IN_TEMPLATES.length * Object.keys(optionSets()).length * Object.keys(SCOPES).length);
  });
});

describe('module detection', () => {
  it('equals the real file for every (moduleSyntax, hasJsx, jsx, moduleDetection, extension, scope)', () => {
    // No option set or scope moves a file's facts, so they are held to the extractor's once.
    for (const { variant, moduleSyntax, hasJsx, text } of MODULE_FILES) expect(tsRowsOf(text, variant).files[0]).toMatchObject({ moduleSyntax, hasJsx });
    const { count, wrong } = together(moduleCases().map(compareModuleCase));
    expect(wrong).toStrictEqual([]);
    expect(count).toBeGreaterThanOrEqual(moduleCases().length * EXTENSIONS.length * 2);
  });
});
