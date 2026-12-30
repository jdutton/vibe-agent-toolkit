/** Compiles one file of an adopter's module, on a parse thread. */

import { isStackOverflow } from '../parse-limits.js';
import type ts from '../vendor/typescript.cjs';
import { loadVendoredTypeScript, type VendoredTypeScript } from '../vendored-typescript.js';

import { readModuleSyntax, RefusedSyntax } from './module-syntax.js';
import { type CompileAnswer, DEFAULT_NAME, NAMED, OWN_NAMES, PASS_ON } from './program.js';
import { attempt } from './thrown.js';

export type CompileModule = (path: string, content: string) => CompileAnswer;

export async function loadCompileModule(): Promise<CompileModule> {
  const ts = await loadVendoredTypeScript();
  return (path, content) => compileModule(ts, path, content);
}

/**
 * CommonJS output keeps every declaration what the author wrote and reads an imported name where it is used, so names
 * stay live. Syntax this engine lacks is left for it to refuse: rewriting `using` would unmake the declarations beside
 * it. `esModuleInterop` is off because a module meets only modules and JSON, which need no translation.
 */
const COMPILER_OPTIONS = { module: 'commonjs', target: 'esnext', verbatimModuleSyntax: true, moduleDetection: 'force', esModuleInterop: false, sourceMap: true };

/** What compiled code calls the namespaces of what it imports, and the function that gives its own exports' getters. */
const NAMESPACES = `${OWN_NAMES}modules`;
const OWN_EXPORTS = `${OWN_NAMES}exports`;

/** What is wrong with the text is an answer: nothing an author can write makes this throw. */
export function compileModule(ts: VendoredTypeScript, path: string, content: string): CompileAnswer {
  // A fixed name, because TypeScript judges by one: it leaves a `.mts` file's imports as they are.
  const name = /\.m?js$/.test(path) ? 'module.js' : 'module.ts';
  const file = attempt(() => ts.createSourceFile(name, content, { languageVersion: ts.ScriptTarget.ESNext }, true));
  const compiled = file.ok ? attempt(() => compiledFile(ts, file.value)) : file;
  if (compiled.ok) return compiled.value;
  const { thrown } = compiled;
  if (file.ok && thrown instanceof RefusedSyntax) return { ok: false, line: lineAt(file.value, thrown.node.getStart(file.value)), problem: thrown.message, threw: false };
  return { ok: false, line: null, problem: isStackOverflow(thrown) ? 'It is nested too deep to compile' : 'TypeScript cannot compile it', threw: true };
}

const lineAt = (file: ts.SourceFile, position: number): number => file.getLineAndCharacterOfPosition(position).line + 1;

function compiledFile(ts: VendoredTypeScript, file: ts.SourceFile): CompileAnswer {
  const options = { fileName: file.fileName, compilerOptions: ts.convertCompilerOptionsFromJson(COMPILER_OPTIONS, '').options };
  // A diagnostic with no file is about the options above: TypeScript calls an `esModuleInterop` of false deprecated.
  const broken = ts.transpileModule(file.text, { ...options, reportDiagnostics: true }).diagnostics?.find((each) => each.file !== undefined);
  if (broken !== undefined) return { ok: false, line: lineAt(file, broken.start ?? 0), problem: `It does not parse: ${ts.flattenDiagnosticMessageText(broken.messageText, ' ')}`, threw: false };
  const syntax = readModuleSyntax(ts, file);
  const { specifiers, imports, exports, stars } = syntax;
  // Computed keys, because a plain `__proto__` would set the prototype.
  const getters = syntax.own.map(([name, local]) => `[${JSON.stringify(name)}]: () => ${local}`);
  const name = syntax.hasNamelessFunction ? `${NAMED}(${DEFAULT_NAME}); ` : '';
  const { outputText, sourceMapText = '{}' } = ts.transpileModule(`${syntax.edited()}\nfunction ${OWN_EXPORTS}() { ${name}return { ${getters.join(', ')} }; }`, {
    ...options, transformers: { before: [passingOverflowsOn(ts)], after: [asGenerator(ts)] },
  });
  const { mappings = '' } = JSON.parse(sourceMapText) as { mappings?: string };
  return { ok: true, compiled: { code: outputText, mappings, specifiers, imports, exports, stars } };
}

/**
 * Starts every `catch` with a call that throws a stack overflow again. Otherwise a map that swallows its own
 * gives an answer that depends on how much stack its thread had left.
 */
function passingOverflowsOn(ts: VendoredTypeScript): ts.TransformerFactory<ts.SourceFile> {
  return ({ factory }) => {
    const passOn = (caught: ts.Identifier): ts.Statement => factory.createExpressionStatement(factory.createCallExpression(factory.createIdentifier(PASS_ON), undefined, [caught]));
    const guarded = (clause: ts.CatchClause): ts.CatchClause => {
      const declared = clause.variableDeclaration;
      const { statements } = clause.block;
      if (declared !== undefined && ts.isIdentifier(declared.name)) {
        return factory.updateCatchClause(clause, declared, factory.updateBlock(clause.block, [passOn(declared.name), ...statements]));
      }
      const caught = factory.createUniqueName('caught');
      const parts = declared === undefined ? [] : [factory.createVariableStatement(undefined, factory.createVariableDeclarationList([factory.createVariableDeclaration(declared.name, undefined, undefined, caught)], ts.NodeFlags.Let))];
      return factory.updateCatchClause(clause, factory.createVariableDeclaration(caught), factory.updateBlock(clause.block, [passOn(caught), ...parts, ...statements]));
    };
    return (file) => {
      const visit = (node: ts.Node): ts.Node => {
        const visited = ts.visitEachChild(node, visit, undefined);
        return ts.isCatchClause(visited) ? guarded(visited) : visited;
      };
      return ts.visitEachChild(file, visit, undefined);
    };
  };
}

/**
 * Makes CommonJS output the body of a generator that first ties its imports, wherever they stand, and yields the
 * getters of its exports, then runs the rest: so every module of a circle is tied before any runs, as the language has it.
 */
function asGenerator(ts: VendoredTypeScript): ts.TransformerFactory<ts.SourceFile> {
  return (context) => (file) => {
    const { factory } = context;
    /** `require('./a.ts')`, which only TypeScript wrote here, becomes a read of the namespaces. */
    const tied = (node: ts.Node): ts.Node => {
      if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === 'require' && node.arguments[0] !== undefined) {
        return factory.createElementAccessExpression(factory.createIdentifier(NAMESPACES), node.arguments[0]);
      }
      return ts.visitEachChild(node, tied, context);
    };
    const isImport = (statement: ts.Statement): boolean => ts.isImportDeclaration(ts.getOriginalNode(statement));
    /** Such as `"use strict"` and the mark of an ES module, which come from no statement of the author's. */
    const isAdded = (statement: ts.Statement): boolean => ts.isExpressionStatement(statement) && statement.pos < 0 && ts.getOriginalNode(statement) === statement;
    const last = file.statements.at(-1);
    if (last !== undefined) ts.setEmitFlags(last, ts.EmitFlags.NoSourceMap | ts.EmitFlags.NoNestedSourceMaps);
    const body = factory.createBlock([
      factory.createExpressionStatement(factory.createStringLiteral('use strict')),
      ...file.statements.filter(isImport).map((statement) => ts.visitNode(statement, tied) as ts.Statement),
      factory.createExpressionStatement(factory.createYieldExpression(undefined, factory.createCallExpression(factory.createIdentifier(OWN_EXPORTS), undefined, []))),
      ...file.statements.filter((statement) => !isImport(statement) && !isAdded(statement)),
    ], true);
    const parameter = factory.createParameterDeclaration(undefined, undefined, NAMESPACES);
    const generator = factory.createFunctionExpression(undefined, factory.createToken(ts.SyntaxKind.AsteriskToken), undefined, undefined, [parameter], undefined, body);
    return factory.updateSourceFile(file, [factory.createReturnStatement(generator)]);
  };
}
