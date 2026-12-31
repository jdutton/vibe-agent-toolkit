/**
 * The resolve step's main-thread rules (`ts-stand-ins.ts`), each held to a real `Program` of the
 * vendored TypeScript over an in-memory tree: a stand-in's mode, case by case; the collection predicate
 * equals what the program collects, row by row; the triple-slash rule includes what the program
 * includes; the `paths` matcher is TypeScript's. Every combination of a stand-in's mode, and of module
 * detection, is in `integration/ts-stand-ins-matrix.integration.test.ts`.
 */

import { describe, expect, it } from 'vitest';

import type { ExtractedTsImport } from '../src/projection/ts-extractor.js';
import {
  collected,
  hasReferenceOutput,
  joinsProgram,
  missingResolveInternal,
  MODE_STAND_IN_TEMPLATES,
  MODULE_STAND_IN_TEMPLATES,
  pathsMatch,
  STAND_IN_SPECIFIER,
  standInTexts,
  tripleSlashPathTarget,
  TsStandIns,
  type ResolutionModeName,
} from '../src/projection/ts-stand-ins.js';
import { TsImportKindSchema, type TsVariant } from '../src/schemas/projection-ts.js';
import { tsFacadeOver } from '../src/ts-facade.js';
import type ts from '../src/vendor/typescript.cjs';
import type { VendoredTypeScript } from '../src/vendored-typescript.js';

import { loadTypeScriptBeforeAll, tsRowsOf, vendoredTypeScript } from './helpers/ts-rows.js';
import { admitted, type CollectedFile, DIR, MANIFEST, offsetOf, optionSets, oracleModes, programOf, standInFileOf, type Tree, variantOf } from './helpers/ts-stand-in-programs.js';

loadTypeScriptBeforeAll();

/** Every row of `text` under `fileName`, with the predicate's answer and the program's. */
function judged(fileName: string, text: string): { row: ExtractedTsImport; predicate: boolean; program: boolean }[] {
  const typescript = vendoredTypeScript();
  const variant = variantOf(fileName);
  const program = programOf({ [fileName]: text }, [fileName], { allowJs: true });
  const file = program.getSourceFile(fileName) as ts.SourceFile;
  const own = file as unknown as CollectedFile;
  const offsets = new Set([
    ...[...own.imports, ...own.moduleAugmentations].map((node) => node.getStart(file)),
    ...[...file.referencedFiles, ...file.typeReferenceDirectives, ...file.libReferenceDirectives].map((reference) => reference.pos),
  ]);
  const isModule = typescript.isExternalModule(file);
  return tsRowsOf(text, variant).imports.map((row) => ({
    row,
    predicate: collected(admitted(), row, { variant, isModule }),
    program: offsets.has(offsetOf(text, row.line, row.column)),
  }));
}

/** Assert the predicate equals the program on every row, and that each row's verdict is the expected one. */
function expectVerdicts(fileName: string, text: string, expected: readonly boolean[]): void {
  const rows = judged(fileName, text);
  expect(rows.map(({ row, predicate, program }) => ({ kind: row.kind, specifier: row.specifier, predicate, program }))).toEqual(
    rows.map(({ row, program }) => ({ kind: row.kind, specifier: row.specifier, predicate: program, program })),
  );
  expect(rows.map(({ program }) => program)).toEqual(expected);
}

/** What the program includes from `/// <reference path="<specifier>" />` in `/p/a.ts`, and the rule's answer. */
function both(specifier: string, files: readonly string[], options: ts.CompilerOptions = {}): { program: string | undefined; rule: string | undefined } {
  const root = '/p/a.ts';
  const tree: Tree = { [root]: `/// <reference path="${specifier}" />\nexport {};\n`, ...Object.fromEntries(files.map((file) => [file, file.endsWith('.json') ? '{}' : 'export {};\n'])) };
  const included = programOf(tree, [root], options).getSourceFiles().map((file) => file.fileName).find((name) => name !== root);
  return { program: included, rule: tripleSlashPathTarget(admitted(), specifier, root, options, (path) => tree[path] !== undefined) };
}

/** A value `import` with no attribute: the row shape most mode cases ask about. */
const VALUE_IMPORT = { kind: 'import', typeOnly: false, resolutionMode: null } as const;

/** @returns `module` and `moduleResolution` NodeNext */
function nodeNext(): ts.CompilerOptions {
  const { ModuleKind: module, ModuleResolutionKind: resolution } = vendoredTypeScript();
  return { module: module.NodeNext, moduleResolution: resolution.NodeNext };
}

/** @returns The mode a fresh stand-in cache answers for `row` in `fileName` of the tree */
function modeIn(tree: Tree, fileName: string, options: ts.CompilerOptions, row: Parameters<TsStandIns['modeOf']>[1]): ResolutionModeName | null {
  return new TsStandIns(admitted()).modeOf(standInFileOf(tree, fileName, options), row);
}

describe('mode stand-ins', () => {
  it('gives a dynamic import() in a CommonJS-format file import mode, and require() there require mode', () => {
    const cts = { [`${DIR}/a.cts`]: '' };
    expect(modeIn(cts, `${DIR}/a.cts`, nodeNext(), { kind: 'dynamic', typeOnly: false, resolutionMode: null })).toBe('import');
    expect(modeIn(cts, `${DIR}/a.cts`, nodeNext(), VALUE_IMPORT)).toBe('require');
  });

  it('lets a resolution-mode attribute on an import type override the file format', () => {
    const cts = { [`${DIR}/a.cts`]: '' };
    expect(modeIn(cts, `${DIR}/a.cts`, nodeNext(), { kind: 'import', typeOnly: true, resolutionMode: 'import' })).toBe('import');
    // On a value import the attribute is not an override, as in TypeScript.
    expect(modeIn(cts, `${DIR}/a.cts`, nodeNext(), { kind: 'import', typeOnly: false, resolutionMode: 'import' })).toBe('require');
  });

  it('gives every file require mode under bundler with module commonjs, whatever its package scope', () => {
    const { ModuleKind: module, ModuleResolutionKind: resolution } = vendoredTypeScript();
    const options = { module: module.CommonJS, moduleResolution: resolution.Bundler };
    expect(modeIn({ [`${DIR}/a.ts`]: '', [MANIFEST]: '{"type":"module"}' }, `${DIR}/a.ts`, options, VALUE_IMPORT)).toBe('require');
  });

  it('reads the package scope under NodeNext: type module gives import mode, none gives require', () => {
    expect(modeIn({ [`${DIR}/a.ts`]: '', [MANIFEST]: '{"type":"module"}' }, `${DIR}/a.ts`, nodeNext(), VALUE_IMPORT)).toBe('import');
    expect(modeIn({ [`${DIR}/a.ts`]: '' }, `${DIR}/a.ts`, nodeNext(), VALUE_IMPORT)).toBe('require');
  });

  it('reads packageJsonScope as a Program sets it: a file under node_modules in a commonjs scope takes require mode under bundler', () => {
    // Outside Node16-NodeNext only a node_modules path looks its scope up, and only the scope's `type`
    // then decides the emit format, so this is the case where the stand-in's packageJsonScope matters.
    const { ModuleKind: module, ModuleResolutionKind: resolution } = vendoredTypeScript();
    const options = { module: module.ESNext, moduleResolution: resolution.Bundler };
    const fileName = `${DIR}/node_modules/dep/a.ts`;
    const text = "import 'x';\n";
    const tree: Tree = { [fileName]: text, [`${DIR}/node_modules/dep/package.json`]: '{"type":"commonjs"}' };
    const oracle = oracleModes(programOf(tree, [fileName], options), fileName);
    const row = tsRowsOf(text, 'ts').imports[0] as ExtractedTsImport;
    expect(oracle.get(offsetOf(text, row.line, row.column))).toBe('require');
    expect(new TsStandIns(admitted()).modeOf(standInFileOf(tree, fileName, options), row)).toBe('require');
  });

  it('keeps two package scopes apart in one cache', () => {
    const options = optionSets()['nodenext'] as ts.CompilerOptions;
    const tree: Tree = { [`${DIR}/a.ts`]: '', [MANIFEST]: '{"type":"module"}', [`${DIR}/cjs/b.ts`]: '', [`${DIR}/cjs/package.json`]: '{"type":"commonjs"}' };
    const standIns = new TsStandIns(admitted());
    const row = { kind: 'import', typeOnly: false, resolutionMode: null } as const;
    expect(standIns.modeOf(standInFileOf(tree, `${DIR}/a.ts`, options), row)).toBe('import');
    expect(standIns.modeOf(standInFileOf(tree, `${DIR}/cjs/b.ts`, options), row)).toBe('require');
  });

  it('answers null for a kind resolved without a mode', () => {
    const fileName = `${DIR}/a.ts`;
    const standIns = new TsStandIns(admitted());
    const context = standInFileOf({ [fileName]: '' }, fileName, optionSets()['nodenext'] as ts.CompilerOptions);
    for (const kind of ['referencePath', 'referenceLib', 'createRequire'] as const) {
      expect(standIns.modeOf(context, { kind, typeOnly: false, resolutionMode: null })).toBeNull();
    }
  });

  it('refuses a shape no template holds rather than guess', () => {
    const fileName = `${DIR}/a.ts`;
    const standIns = new TsStandIns(admitted());
    const context = standInFileOf({ [fileName]: '' }, fileName, {});
    expect(() => standIns.modeOf(context, { kind: 'dynamic', typeOnly: true, resolutionMode: null })).toThrow(RangeError);
  });

  it('caches per (config, package scope, extension, text): one creation per key, counted', () => {
    const options = optionSets()['nodenext'] as ts.CompilerOptions;
    const tree: Tree = { [`${DIR}/a.ts`]: '', [`${DIR}/b.ts`]: '', [`${DIR}/c.mts`]: '', [MANIFEST]: '{"type":"module"}' };
    const standIns = new TsStandIns(admitted());
    const row = { kind: 'import', typeOnly: false, resolutionMode: null } as const;
    const created = (): number => standIns.created;
    standIns.modeOf(standInFileOf(tree, `${DIR}/a.ts`, options), row);
    standIns.modeOf(standInFileOf(tree, `${DIR}/b.ts`, options), row);
    expect(created()).toBe(1);
    standIns.modeOf(standInFileOf(tree, `${DIR}/c.mts`, options), row);
    standIns.modeOf(standInFileOf(tree, `${DIR}/a.ts`, options, 'other/tsconfig.json'), row);
    expect(created()).toBe(3);
  });
});

describe('the stand-in templates', () => {
  it('parse with no diagnostic in every variant they are used in', () => {
    const typescript = vendoredTypeScript();
    const names: Readonly<Record<TsVariant, string>> = { ts: 'vat.ts', dts: 'vat.d.ts', tsx: 'vat.tsx', js: 'vat.js' };
    const templates = [
      ...MODE_STAND_IN_TEMPLATES.flatMap((template) => template.variants.map((variant) => ({ variant, text: template.text }))),
      ...MODULE_STAND_IN_TEMPLATES,
    ];
    for (const { variant, text } of templates) {
      const parsed = typescript.createSourceFile(names[variant], text, typescript.ScriptTarget.Latest, true);
      const diagnostics = (parsed as unknown as { parseDiagnostics: readonly ts.Diagnostic[] }).parseDiagnostics;
      expect(diagnostics.map((diagnostic) => diagnostic.code), `${variant}: ${text}`).toEqual([]);
    }
  });

  it('are a closed set of fixed texts, each mode text carrying the placeholder', () => {
    for (const template of MODE_STAND_IN_TEMPLATES) expect(template.text).toContain(JSON.stringify(STAND_IN_SPECIFIER));
    const texts = standInTexts();
    expect(texts.size).toBe(new Set([...MODE_STAND_IN_TEMPLATES, ...MODULE_STAND_IN_TEMPLATES].map((template) => template.text)).size);
  });

  it('cover every (kind, typeOnly, resolutionMode) the extractor gives a mode kind', () => {
    const keys = new Set(MODE_STAND_IN_TEMPLATES.map((template) => `${template.kind}/${String(template.typeOnly)}/${String(template.resolutionMode)}`));
    expect(keys.size).toBe(MODE_STAND_IN_TEMPLATES.length);
    // The mode kinds are the `ts__imports` kind list but the three TypeScript resolves with no
    // mode: a path directive, a lib directive, and `createRequire`, which no Program collects.
    const modeless = new Set(['referencePath', 'referenceLib', 'createRequire']);
    const expected = TsImportKindSchema.options.filter((kind) => !modeless.has(kind));
    const byText = (left: string, right: string): number => left.localeCompare(right);
    expect([...new Set(MODE_STAND_IN_TEMPLATES.map((template) => template.kind))].toSorted(byText)).toEqual(expected.toSorted(byText));
    for (const kind of expected) expect(keys).toContain(`${kind}/false/null`);
    expect(keys).toContain('importEquals/true/null');
    for (const mode of ['null', 'import', 'require']) {
      for (const kind of ['import', 'export']) for (const typeOnly of [false, true]) expect(keys).toContain(`${kind}/${typeOnly}/${mode}`);
      for (const kind of ['importType', 'jsdocImportType', 'jsdocImport', 'referenceTypes']) expect(keys).toContain(`${kind}/false/${mode}`);
    }
  });
});

describe('module detection', () => {
  it('refuses hasJsx in a variant that cannot parse JSX', () => {
    const fileName = `${DIR}/a.ts`;
    const standIns = new TsStandIns(admitted());
    expect(() => standIns.isModuleFile(standInFileOf({ [fileName]: '' }, fileName, {}), { variant: 'ts', moduleSyntax: false, hasJsx: true })).toThrow(RangeError);
  });
});

describe('the collection predicate, against what a Program collects', () => {
  it('resolves an augmentation in a module file and not an ambient declaration in a script file', () => {
    expectVerdicts('/p/mod.ts', "import 'a';\ndeclare module 'b' { import 'c'; }\n", [true, true, false]);
    expectVerdicts('/p/script.d.ts', "declare module 'b' { import 'c'; import './rel'; }\n", [false, true, false]);
    expectVerdicts('/p/script.ts', "declare module 'b' { import x = require('c'); export * from 'd'; }\n", [false, true, true]);
  });

  it('collects require in JavaScript only, with one string-like argument', () => {
    expectVerdicts('/p/a.js', "require('a');\nrequire(`b`);\nrequire('c', 1);\nrequire(name);\n", [true, true, false, false]);
    expectVerdicts('/p/a.ts', "require('a');\n", [false]);
  });

  it('never collects createRequire, nor a static import in a nested scope or with a template specifier', () => {
    expectVerdicts('/p/a.js', "import { createRequire } from 'module';\nconst r = createRequire(import.meta.url);\nr('x');\n", [true, false]);
    expectVerdicts('/p/a.ts', "namespace N { import x = require('a'); }\nimport y = require(`b`);\nexport * from `c`;\n", [false, false, false]);
  });

  it('collects dynamic imports anywhere with a string-like first argument, and import types', () => {
    expectVerdicts('/p/a.ts', "function f() { return import('a'); }\nimport(`b`);\nimport(name);\ntype T = import('c');\nlet u: typeof import('');\n", [true, true, false, true, true]);
  });

  it('collects JSDoc imports and import types in JavaScript, and every triple-slash directive', () => {
    const text = "/// <reference path=\"./g.d.ts\" />\n/// <reference types=\"node\" />\n/// <reference lib=\"es2020\" />\n/** @import { A } from 'a' */\n/** @type {import('b')} */\nlet x;\n";
    expectVerdicts('/p/a.js', text, [true, true, true, true, true]);
  });
});

describe('triple-slash reference paths', () => {
  it.each([
    ['an explicit .ts', './b.ts', ['/p/b.ts'], {}, '/p/b.ts'],
    ['an extensionless path, first of .ts, .tsx, .d.ts', './b', ['/p/b.d.ts', '/p/b.tsx'], {}, '/p/b.tsx'],
    ['a missing file', './missing.ts', [], {}, undefined],
    ['a .js file without allowJs', './b.js', ['/p/b.js'], {}, undefined],
    ['a .js file with allowJs', './b.js', ['/p/b.js'], { allowJs: true }, '/p/b.js'],
    ['an extensionless .js under allowJs', './b', ['/p/b.js'], { allowJs: true }, '/p/b.js'],
    ['a .json file with resolveJsonModule off', './b.json', ['/p/b.json'], { resolveJsonModule: false }, undefined],
    ['a .json file under the computed resolveJsonModule default', './b.json', ['/p/b.json'], {}, '/p/b.json'],
    ['a .json file under resolveJsonModule', './b.json', ['/p/b.json'], { resolveJsonModule: true, module: 199 }, '/p/b.json'],
    ['an unsupported extension', './b.css', ['/p/b.css', '/p/b.css.ts'], {}, undefined],
    ['a parent-relative path', '../q/c.ts', ['/q/c.ts'], {}, '/q/c.ts'],
  ] as const)('%s', (_name, specifier, files, options, expected) => {
    const { program, rule } = both(specifier, files, options);
    expect(rule).toBe(expected);
    expect(program).toBe(expected);
  });
});

describe('paths matching', () => {
  it("is TypeScript's matcher: exact keys, the best star pattern, nothing without paths", () => {
    const options = { paths: { exact: ['./e'], '@app/*': ['./src/*'], 'two/*/stars/*': ['./x'] } };
    expect(pathsMatch(admitted(), options, 'exact')).toBe(true);
    expect(pathsMatch(admitted(), options, '@app/util')).toBe(true);
    expect(pathsMatch(admitted(), options, 'other')).toBe(false);
    expect(pathsMatch(admitted(), options, 'two/a/stars/b')).toBe(false);
    expect(pathsMatch(admitted(), {}, 'exact')).toBe(false);
  });
});

describe('project-reference outputs', () => {
  it("has a declaration output for every root file but a declaration file or a .json file, by TypeScript's rules", () => {
    const verdicts = ['a.ts', 'a.tsx', 'a.mts', 'a.js', 'a.d.ts', 'a.d.cts', 'a.d.css.ts', 'a.json'].map((name) => [name, hasReferenceOutput(admitted(), name)]);
    expect(verdicts).toStrictEqual([
      ['a.ts', true], ['a.tsx', true], ['a.mts', true], ['a.js', true],
      ['a.d.ts', false], ['a.d.cts', false], ['a.d.css.ts', false], ['a.json', false],
    ]);
  });
});

describe('program membership of a resolved module', () => {
  it('follows shouldAddFile: the resolution diagnostic, allowJs for JavaScript, never an augmentation, a JSDoc reference only in JavaScript', () => {
    const typescript = vendoredTypeScript();
    const joins = (options: ts.CompilerOptions, kind: (typeof TsImportKindSchema.options)[number], extension: string, containing: TsVariant = 'ts'): boolean =>
      joinsProgram(admitted(), options, { kind, extension, containing });
    expect([
      joins({}, 'import', '.ts'), joins({}, 'import', '.d.ts'), joins({}, 'import', '.tsx'), joins({ jsx: typescript.JsxEmit.Preserve }, 'import', '.tsx'),
      joins({}, 'import', '.js'), joins({ allowJs: true }, 'import', '.js'), joins({ resolveJsonModule: false }, 'import', '.json'), joins({ resolveJsonModule: true }, 'import', '.json'),
      joins({}, 'import', '.d.css.ts'), joins({}, 'import', '.d.css.ts', 'dts'), joins({}, 'ambient', '.ts'),
      joins({ allowJs: true }, 'jsdocImportType', '.ts', 'ts'), joins({ allowJs: true }, 'jsdocImportType', '.ts', 'js'),
    ]).toStrictEqual([
      true, true, false, true,
      false, true, false, true,
      false, true, false,
      false, true,
    ]);
  });
});

describe('the internals', () => {
  it('are all present on the vendored TypeScript, and a missing one is named', () => {
    const typescript = vendoredTypeScript();
    expect(missingResolveInternal(typescript)).toBeUndefined();
    const lacking = { ...typescript, tryParsePatterns: undefined } as unknown as VendoredTypeScript;
    expect(missingResolveInternal(lacking)).toBe('tryParsePatterns');
    expect(() => tsFacadeOver(lacking)).toThrow(/tryParsePatterns/);
  });
});
