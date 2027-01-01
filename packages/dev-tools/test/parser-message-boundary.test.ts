/**
 * What a JSON or YAML parser says of a file can quote it, so shipping code puts it in no output and no error of its own
 * without `quotableParserError` (`packages/resources/src/parser-error.ts`), which says of a file on the credentials
 * list only that it does not parse.
 *
 * Every call of a parser is looked at. Its nearest `catch` in the same function either lets the error go, asks only what it is,
 * throws it on under a condition (`if (!(error instanceof SyntaxError)) throw error`), or hands it to that function. What it
 * asks is `instanceof` or a comparison of a code, never the message. A `yaml` parser's error is never thrown on: an alias
 * it can not resolve is a `ReferenceError` that names it, so no class tells its words from a defect. Any other call is a find: one whose `catch` does more, one with no `catch`, whose error a caller may print, a parser given to another function, and
 * `parseDocument`, `Parser` or `Composer`, which throw nothing and keep their errors, or `yaml` imported as the code runs. Each find is a reviewed site, at its exact count.
 *
 * A frontmatter block's message is kept as data, in `frontmatterError`. Every read of one is looked at too: it asks whether there is
 * one, moves it to a field of the same name, or hands it to `quotableFrontmatterError` with the file's path. Any other is a find.
 * So is `undefined` given for the path, there or to `parseFrontmatter`: nothing is then held back of a file a link leads to.
 *
 * What it does not see:
 * - a parser under another name (`const { parse } = JSON`), and one this repository wraps, unless {@link RELAYS} names it;
 * - a message that is no parser's: a schema's (zod, Ajv), which names a key, or `jsonc-parser`'s, which is a code;
 * - what a caller does with an error a reviewed site lets through;
 * - `frontmatterError` read by another name (`row[column]`), or by SQL;
 * - whether the path handed over is the file's own.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { nodesOf } from '../src/typescript-ast.cjs';

import { disagreements, type ReviewedSite, shippingFinds } from './reviewed-sites.js';

const HELPER = 'quotableParserError';
const FRONTMATTER_HELPER = 'quotableFrontmatterError';

/** The parsers of the `yaml` package, by the name it exports. */
const YAML_THROWS: ReadonlySet<string> = new Set(['parse']);
const YAML_KEEPS: ReadonlySet<string> = new Set(['parseDocument', 'parseAllDocuments', 'Parser', 'Composer']);
/** What else shipping code has from it: none reads a text. */
const YAML_READS_NOTHING: ReadonlySet<string> = new Set('Document isAlias isCollection isMap isNode isScalar isSeq stringify visit YAMLError'.split(' '));

/** Where a file may have the `yaml` package from: itself, or the one module that prepares it (`packages/utils/src/yaml/library.ts`). */
const isYaml = (specifier: string): boolean => specifier === 'yaml' || specifier === '@vibe-agent-toolkit/utils/yaml' || specifier.endsWith('/library.js');

/** This repository's own functions that throw what a parser said. */
const RELAYS: ReadonlySet<string> = new Set(['parseShippedJson', 'openFrontmatter', 'updateYamlIn']);

/** Whether a text may hold a call this test looks for: any other is not parsed. */
const mayParse = (body: string): boolean => /JSON\s*\.\s*parse|['"`](?:@vibe-agent-toolkit\/utils\/)?yaml['"`]|\/library\.js['"`]/.test(body) || [...RELAYS].some((relay) => body.includes(relay));

/** The names a file calls a `yaml` export by, and those it calls the package by. */
function yamlNames(source: ts.SourceFile): { readonly exports: ReadonlyMap<string, string>; readonly packages: ReadonlySet<string> } {
  const exports = new Map<string, string>();
  const packages = new Set<string>();
  for (const node of source.statements) {
    if (!ts.isImportDeclaration(node) || !ts.isStringLiteral(node.moduleSpecifier) || !isYaml(node.moduleSpecifier.text)) continue;
    const { name, namedBindings } = node.importClause ?? {};
    if (name !== undefined) packages.add(name.text);
    if (namedBindings === undefined) continue;
    if (ts.isNamespaceImport(namedBindings)) packages.add(namedBindings.name.text);
    else for (const each of namedBindings.elements) exports.set(each.name.text, (each.propertyName ?? each.name).text);
  }
  return { exports, packages };
}

/** The parser an expression names, as a find spells it, or undefined for any other. */
function parserOf(expression: ts.Expression, yaml: ReturnType<typeof yamlNames>): string | undefined {
  if (ts.isIdentifier(expression)) return RELAYS.has(expression.text) ? expression.text : yaml.exports.get(expression.text);
  if (!ts.isPropertyAccessExpression(expression) || !ts.isIdentifier(expression.expression)) return undefined;
  const [of, name] = [expression.expression.text, expression.name.text];
  if (of === 'JSON' && name === 'parse') return 'JSON.parse';
  return yaml.packages.has(of) ? name : undefined;
}

/** The nodes from `node` up to `top`, `node` first and `top` left out. */
function* upTo(node: ts.Node, top: ts.Node): Generator<ts.Node> {
  for (let at = node; at !== top; at = at.parent) yield at;
}

/** Whether an expression is a code asked of something: `error.code`, or `codeOf(error)`. */
function isCode(node: ts.Expression): boolean {
  if (ts.isPropertyAccessExpression(node)) return node.name.text === 'code';
  return ts.isCallExpression(node) && ts.isIdentifier(node.expression) && /code/i.test(node.expression.text);
}

/** Whether a comparison asks what an error is, and nothing of what it says. */
function asksWhatItIs({ left, operatorToken, right }: ts.BinaryExpression): boolean {
  if (operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword) return true;
  const isEquality = operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken || operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken;
  return isEquality && (isCode(left) || isCode(right));
}

/** This repository's own test of an errno: a comparison of a code, by another name. */
const CODE_TESTS: ReadonlySet<string> = new Set(['isPathAbsentError']);

/** Whether every part of a condition that holds `use` asks only what the error is. */
function isAskedOnly(use: ts.Identifier, condition: ts.Node): boolean {
  return [...upTo(use, condition.parent)].some((node) =>
    ts.isBinaryExpression(node) ? asksWhatItIs(node) : ts.isCallExpression(node) && ts.isIdentifier(node.expression) && CODE_TESTS.has(node.expression.text));
}

/** Whether a use of a caught error shows no word of it: see this file's head. */
function isHeld(use: ts.Identifier, within: ts.Block, isYaml: boolean): boolean {
  const { parent } = use;
  if (ts.isCallExpression(parent) && parent.arguments[0] === use && ts.isIdentifier(parent.expression) && parent.expression.text === HELPER) return true;
  const mayThrowOn = ts.isThrowStatement(parent) && !isYaml;
  return [...upTo(use, within)].some((node) => {
    const above = node.parent;
    if (ts.isIfStatement(above) && above.thenStatement === node) return mayThrowOn && !ts.isFunctionLike(node);
    return (ts.isIfStatement(above) && above.expression === node || ts.isConditionalExpression(above) && above.condition === node) && isAskedOnly(use, node);
  });
}

function calledIn(node: ts.CallExpression | ts.NewExpression, yaml: ReturnType<typeof yamlNames>): string[] {
  const parser = parserOf(node.expression, yaml);
  if (parser === undefined) return [];
  if (YAML_KEEPS.has(parser)) return [`${parser} kept`];
  const fate = throwsWhatItSays(parser) ? fateOf(node, parser !== 'JSON.parse' && parser !== 'parseShippedJson') : undefined;
  return fate === undefined ? [] : [`${parser} ${fate}`];
}

/** Every node beneath `node`, itself included. */
function* within(node: ts.Node): Generator<ts.Node> {
  yield node;
  for (const child of node.getChildren()) yield* within(child);
}

/** What becomes of what a parser says of a text, or undefined when nothing of it is shown. */
function fateOf(call: ts.CallExpression | ts.NewExpression, isYaml: boolean): string | undefined {
  let from: ts.Node = call;
  for (let node = call.parent; !ts.isSourceFile(node) && !ts.isFunctionLike(node); from = node, node = node.parent) {
    if (!ts.isTryStatement(node) || node.tryBlock !== from || node.catchClause === undefined) continue;
    const { variableDeclaration: caught, block } = node.catchClause;
    if (caught === undefined) return undefined;
    if (!ts.isIdentifier(caught.name)) return 'said';
    const { text } = caught.name;
    const uses = [...within(block)].filter((each): each is ts.Identifier => ts.isIdentifier(each) && each.text === text && !((ts.isPropertyAccessExpression(each.parent) || ts.isPropertyAssignment(each.parent)) && each.parent.name === each));
    return uses.every((use) => isHeld(use, block, isYaml)) ? undefined : 'said';
  }
  return 'let through';
}

/** A parser given to another function (`read(text, JSON.parse)`): what is said of its message is said there. */
function handedOn(call: ts.CallExpression | ts.NewExpression, yaml: ReturnType<typeof yamlNames>): string[] {
  return (call.arguments ?? []).flatMap((argument) => {
    const parser = parserOf(argument, yaml);
    return parser === undefined || !throwsWhatItSays(parser) ? [] : [`${parser} handed on`];
  });
}

const throwsWhatItSays = (parser: string): boolean => RELAYS.has(parser) || parser === 'JSON.parse' || YAML_THROWS.has(parser);

/** Whether a node imports `yaml` as the code runs: no name says which of its parsers is called, so the import is the find. */
function importsYamlLate(node: ts.CallExpression): boolean {
  const [specifier] = node.arguments;
  const isImport = node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require');
  return isImport && specifier !== undefined && ts.isStringLiteralLike(specifier) && isYaml(specifier.text);
}

/** Every call of a parser in `body` whose message something may show. */
function parserMessages(body: string): string[] {
  if (!mayParse(body)) return [];
  // With parents: whose `catch` a call is under is asked from the call up.
  const source = ts.createSourceFile('module.ts', body, ts.ScriptTarget.Latest, true);
  const yaml = yamlNames(source);
  return nodesOf(source).flatMap((node) => {
    if (!ts.isCallExpression(node) && !ts.isNewExpression(node)) return [];
    return [...(ts.isCallExpression(node) && importsYamlLate(node) ? ['yaml imported late'] : []), ...calledIn(node, yaml), ...handedOn(node, yaml)];
  });
}

/** Reviewed files, at their exact count. */
const SITES: ReadonlyMap<string, ReviewedSite> = new Map([
  ['packages/agent-skills/src/skill-packager.ts', { count: 1, reason: 'a file on the credentials list is copied as it is before its frontmatter would be opened' }],
  ['packages/agent-skills/src/skill-test/configure-writer.ts', { count: 1, reason: 'edits a text: its caller, `skill test configure`, has the path and the helper' }],
  ['packages/agent-skills/src/skill-test/eval-grader.ts', { count: 1, reason: "the grader's own answer, made safe to print" }],
  ['packages/agent-skills/src/skill-test/vendor-manifest.ts', { count: 1, reason: "VAT's own manifest; a syntax error is an answer, not a message" }],
  ['packages/claude-marketplace/src/install/plugin-registry.ts', { count: 1, reason: 'one string literal that a pattern found, never the file' }],
  ['packages/cli/src/bin/vat.ts', { count: 1, reason: "the CLI's own manifest" }],
  ['packages/cli/src/commands/claude/plugin/plugin-validators.ts', { count: 2, reason: '`parseJsonInput` runs the parser it is given and hands what it throws to the helper' }],
  ['packages/cli/src/commands/doctor.ts', { count: 1, reason: "the CLI's own manifest" }],
  ['packages/cli/src/utils/document-writer.ts', { count: 2, reason: 'the document a child `vat` printed' }],
  ['packages/cli/src/version.ts', { count: 1, reason: "the CLI's own manifest" }],
  ['packages/projection-sqlite/src/map-tables.ts', { count: 1, reason: 'a cell VAT stored' }],
  ['packages/projection-sqlite/src/values.ts', { count: 1, reason: 'a cell VAT stored' }],
  ['packages/rag-lancedb/src/chunk-table-failure.ts', { count: 1, reason: 'what VAT wrote on a column of its own table' }],
  ['packages/rag-lancedb/src/lancedb-primitives.ts', { count: 1, reason: 'what VAT wrote in its own table' }],
  ['packages/rag-lancedb/src/schema.ts', { count: 1, reason: 'what VAT wrote in its own table' }],
  ['packages/resource-compiler/src/compiler/markdown-parser.ts', { count: 1, reason: 'parses a text: `readMarkdownResource` has the path and the helper' }],
  ['packages/resources/src/external-link-cache.ts', { count: 1, reason: "VAT's own cache file; a syntax error is an answer, not a message" }],
  ['packages/resources/src/frontmatter-editor.ts', { count: 1, reason: '`openFrontmatter`, whose callers this test looks at' }],
  ['packages/resources/src/frontmatter-source.ts', { count: 1, reason: 'kept as `frontmatterError`, which the parse dispatcher rewrites for a listed file, and `quotableFrontmatterError` for a linked one' }],
  ['packages/resources/src/link-auth/expand-macro.ts', { count: 1, reason: 'an asset this package ships' }],
  ['packages/resources/src/modules/compile.ts', { count: 1, reason: 'the source map TypeScript has just made' }],
  ['packages/resources/src/modules/inside-context.ts', { count: 3, reason: 'texts VAT wrote for the context of a map' }],
  ['packages/resources/src/modules/program.ts', { count: 1, reason: 'a text VAT wrote for the context of a map' }],
  ['packages/resources/src/modules/run-program.ts', { count: 3, reason: 'what the context of a map answered, written by VAT' }],
  ['packages/resources/src/projection/claude-memory.ts', { count: 1, reason: 'a block with errors declares nothing, and they are not read' }],
  ['packages/resources/src/projection/data-yaml.ts', { count: 2, reason: 'of an error only its code and its place are taken; one of a full stack is thrown, and is about no text' }],
  ['packages/resources/src/projection/stored-reduce.ts', { count: 1, reason: 'a document VAT stored; a syntax error is an answer, not a message' }],
  ['packages/resources/src/projection/ts-resolve-answers.ts', { count: 1, reason: 'an answer VAT recorded' }],
  ['packages/resources/src/projection/tsconfig-step.ts', { count: 1, reason: 'a config text VAT rebuilt from rows' }],
  ['packages/resources/src/projection/tsconfig-subject.ts', { count: 2, reason: 'a config text VAT rebuilt from rows' }],
  ['packages/resources/src/schema-loader.ts', { count: 4, reason: '`SCHEMA_PARSERS`, called where the helper is asked, and a copy of a body already read' }],
  ['packages/utils/src/own-copy.ts', { count: 1, reason: 'a string this function wrote' }],
  ['packages/utils/src/recorded-calls.ts', { count: 1, reason: 'a record a test run of VAT wrote' }],
  ['packages/utils/src/testing/fault-spec.ts', { count: 1, reason: 'a fault a test gave in the environment' }],
  ['packages/utils/src/text-content.ts', { count: 1, reason: '`parseShippedJson`, whose callers this test looks at' }],
  ['packages/utils/src/yaml/library.ts', { count: 4, reason: 'texts of its own; else `parse` and `parseDocument`, whose callers this test looks at' }],
  ['packages/utils/src/yaml/surgical-yaml.ts', { count: 3, reason: '`updateYamlIn`, whose callers this test looks at' }],
]);

describe('what a parser says of a file', () => {
  it('reaches no output but through the one function that knows the credentials list, or at a reviewed site', () => {
    expect(disagreements(shippingFinds(parserMessages, []), SITES)).toEqual([]);
  });
});

/** Whether a read of `frontmatterError` only asks whether there is one: a comparison with nothing, or the whole of a condition. */
function asksIfAny(read: ts.Expression): boolean {
  const { parent } = read;
  if (ts.isBinaryExpression(parent)) return parent.left === read && (parent.right.kind === ts.SyntaxKind.NullKeyword || (ts.isIdentifier(parent.right) && parent.right.text === 'undefined')) && parent.operatorToken.kind !== ts.SyntaxKind.QuestionQuestionToken;
  return ts.isIfStatement(parent) || (ts.isConditionalExpression(parent) && parent.condition === read);
}

/** Whether it is moved to a field of its own name, as it is or as null where there is none. */
function isMoved(read: ts.Expression): boolean {
  const { parent } = read;
  const orNull = ts.isBinaryExpression(parent) && parent.left === read && parent.right.kind === ts.SyntaxKind.NullKeyword && parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken;
  const value = orNull ? parent : read;
  return ts.isPropertyAssignment(value.parent) && value.parent.initializer === value && ts.isIdentifier(value.parent.name) && value.parent.name.text === 'frontmatterError';
}

/** Every read of a `frontmatterError` in `body` that may show its words. */
function frontmatterMessages(body: string): string[] {
  if (!body.includes('frontmatterError')) return [];
  return nodesOf(ts.createSourceFile('module.ts', body, ts.ScriptTarget.Latest, true)).flatMap((node) => {
    if (!ts.isIdentifier(node) || node.text !== 'frontmatterError') return [];
    const read = ts.isPropertyAccessExpression(node.parent) && node.parent.name === node ? node.parent : node;
    const { parent } = read;
    const isNameOnly = read === node && (ts.isShorthandPropertyAssignment(parent) || ((ts.isTypeElement(parent) || ts.isPropertyAssignment(parent) || ts.isPropertyDeclaration(parent) || ts.isBindingElement(parent) || ts.isParameter(parent)) && parent.name === node));
    const isHandedOver = ts.isCallExpression(parent) && parent.arguments[0] === read && ts.isIdentifier(parent.expression) && parent.expression.text === FRONTMATTER_HELPER;
    return isNameOnly || isHandedOver || asksIfAny(read) || isMoved(read) ? [] : ['frontmatterError said'];
  });
}

it('the message of a frontmatter block that does not parse is said only through the function that knows its file', () => {
  expect(disagreements(shippingFinds(frontmatterMessages, []), new Map())).toEqual([]);
});

/** Where each function that decides what of a frontmatter message may be said takes the file's path. */
const PATH_AT: ReadonlyMap<string, number> = new Map([[FRONTMATTER_HELPER, 1], ['parseFrontmatter', 2]]);

/** Every call in `body` that says of a frontmatter block that it is of no file. */
function pathlessMessages(body: string): string[] {
  if (![...PATH_AT.keys()].some((name) => body.includes(name))) return [];
  return nodesOf(ts.createSourceFile('module.ts', body, ts.ScriptTarget.Latest, true)).flatMap((node) => {
    if (!ts.isCallExpression(node) || !ts.isIdentifier(node.expression)) return [];
    const path = node.arguments[PATH_AT.get(node.expression.text) ?? -1];
    return path !== undefined && ts.isIdentifier(path) && path.text === 'undefined' ? [`${node.expression.text} of no file`] : [];
  });
}

/** Reviewed files, at their exact count. */
const PATHLESS: ReadonlyMap<string, ReviewedSite> = new Map([
  ['packages/agent-skills/src/skill-identity.ts', { count: 1, reason: 'the message is dropped: the answer is that the file declares no name' }],
  ['packages/agent-skills/src/validators/compat-detectors.ts', { count: 1, reason: 'the message is dropped: the answer is that there is no frontmatter' }],
  ['packages/cli/src/pipeline-oracles/parse-fact-snapshot.ts', { count: 1, reason: "a row is keyed by its content, whatever file had it, and only this repository's tests take one" }],
  ['packages/resources/src/projection/blob-facts.ts', { count: 1, reason: 'a row is of content, and none is made of a file that a link leads to' }],
]);

it('a frontmatter message is said to be of no file only at a reviewed site', () => {
  expect(disagreements(shippingFinds(pathlessMessages, []), PATHLESS)).toEqual([]);
});

it('the detector of a message of no file sees `undefined` for the path, and passes a path', () => {
  expect(pathlessMessages(`${FRONTMATTER_HELPER}(said, undefined); parseFrontmatter(read, route, undefined); ${FRONTMATTER_HELPER}(undefined, path); parseFrontmatter(read, undefined, path); other(a, undefined);`))
    .toEqual([`${FRONTMATTER_HELPER} of no file`, 'parseFrontmatter of no file']);
});

describe('the detector of a frontmatter message', () => {
  it.each([
    ['in a text', 'const m = `bad: ${parsed.frontmatterError}`;'],
    ['as an argument', 'issue(parsed.frontmatterError, path);'],
    ['returned', 'const f = (blob) => { return blob.frontmatterError; };'],
    ['under another field', 'const c = { message: parsed.frontmatterError };'],
    ['or something else', "const m = parsed.frontmatterError ?? 'none';"],
    ['chosen by a condition', 'const m = ok ? parsed.frontmatterError : undefined;'],
    ['taken out first', 'const { frontmatterError } = parsed; say(frontmatterError);'],
    ['as the path of the helper', `${FRONTMATTER_HELPER}(message, parsed.frontmatterError);`],
    ['compared with a text', "const is = parsed.frontmatterError === 'x';"],
  ])('sees one %s', (_case, body) => {
    expect(frontmatterMessages(body)).toEqual(['frontmatterError said']);
  });

  it.each([
    ['is handed over', `const m = \`bad: \${${FRONTMATTER_HELPER}(parsed.frontmatterError, path)}\`;`],
    ['is asked for', 'if (parsed.frontmatterError !== undefined) stop(); if (parsed.frontmatterError) stop(); const n = a.frontmatterError === null ? 1 : 2;'],
    ['is moved', 'const row = { frontmatterError: parsed.frontmatterError ?? null, ...(f.frontmatterError !== undefined && { frontmatterError: f.frontmatterError }) };'],
    ['is declared', 'interface A { readonly frontmatterError?: string } const s = { frontmatterError: z.string() }; const { frontmatterError } = a; const b = { frontmatterError };'],
  ])('passes one that %s', (_case, body) => {
    expect(frontmatterMessages(body)).toEqual([]);
  });
});

/** Every value the module that prepares `yaml` exports. */
function valuesExported(body: string): string[] {
  return ts.createSourceFile('library.ts', body, ts.ScriptTarget.Latest, true).statements.flatMap((node) => {
    if (ts.isExportDeclaration(node)) return node.isTypeOnly || node.exportClause === undefined || !ts.isNamedExports(node.exportClause) ? [] : node.exportClause.elements.map(({ name }) => name.text);
    const isExported = ts.canHaveModifiers(node) && (ts.getModifiers(node) ?? []).some(({ kind }) => kind === ts.SyntaxKind.ExportKeyword);
    return isExported && (ts.isFunctionDeclaration(node) || ts.isClassDeclaration(node)) ? [node.name?.text ?? 'default'] : [];
  });
}

it('knows of every export of the module that prepares `yaml` whether it reads a text', () => {
  const known = new Set([...YAML_THROWS, ...YAML_KEEPS, ...YAML_READS_NOTHING]);
  const exported = valuesExported(readFileSync(safePath.join(import.meta.dirname, '../../utils/src/yaml/library.ts'), 'utf8'));
  expect(exported).toEqual(expect.arrayContaining(['parse', 'Composer', 'Parser']));
  expect(exported.filter((name) => !known.has(name))).toEqual([]);
});

describe('the parser-message detector', () => {
  const YAML = "import { parse as readYaml, parseDocument } from 'yaml'; import * as y from 'yaml';\n";
  const caught = (body: string, call = 'JSON.parse(t)'): string => `${YAML}function f() { try { return ${call}; } catch (error) { ${body} } }`;

  it.each([
    ['the message', caught('return error.message;'), ['JSON.parse said']],
    ['the error as text', caught('return `${error}`;'), ['JSON.parse said']],
    ['the error as a cause', caught("throw new Error('x', { cause: error });"), ['JSON.parse said']],
    ['the error thrown on whatever it is', caught('throw error;'), ['JSON.parse said']],
    ['a test, then the message', caught('if (error instanceof SyntaxError) return error.message;'), ['JSON.parse said']],
    ['a yaml parse under another name', caught('return String(error);', 'readYaml(t)'), ['parse said']],
    ['a yaml parse of the package', caught('return String(error);', 'y.parse(t)'), ['parse said']],
    ['a wrapped parser', caught('return String(error);', "parseShippedJson(t, 'x')"), ['parseShippedJson said']],
    ['no catch', 'const f = (t) => JSON.parse(t);', ['JSON.parse let through']],
    ['a catch of another function', 'try { list.map((t) => JSON.parse(t)); } catch {}', ['JSON.parse let through']],
    ['a call in the catch itself', 'function f() { try { g(); } catch { JSON.parse(t); } }', ['JSON.parse let through']],
    ['a parser given to another function', caught('return undefined;', 'read(t, JSON.parse, readYaml)'), ['JSON.parse handed on', 'parse handed on']],
    ['a yaml error thrown on when it is of no class it knows', caught('if (!(error instanceof YAMLError)) throw error; return undefined;', 'readYaml(t)'), ['parse said']],
    ['a rethrow that asks the message', caught('if (!error.message.includes("x")) throw error; return undefined;'), ['JSON.parse said']],
    ['a test that compares the message', caught('return error.message === t ? 1 : 2;'), ['JSON.parse said']],
    ['yaml imported as it runs', "const f = async (t) => { const { parse } = await import('yaml'); return parse(t); };", ['yaml imported late']],
    ['a yaml parse by way of the module that prepares it', "import { parse } from '@vibe-agent-toolkit/utils/yaml'; const f = (t) => parse(t);", ['parse let through']],
    ['a yaml parse beside that module', "import { parse } from '../yaml/library.js'; const f = (t) => parse(t);", ['parse let through']],
    ['yaml required', "const f = (t) => require('yaml').parse(t);", ['yaml imported late']],
    ['a stream composed a token at a time', "import { Composer, Parser } from '@vibe-agent-toolkit/utils/yaml'; const c = new Composer(); const f = (t) => [...new Parser().parse(t)];", ['Composer kept', 'Parser kept']],
    ['a document that keeps its errors', caught('return undefined;', 'parseDocument(t)'), ['parseDocument kept']],
  ])('sees %s', (_case, body, found) => {
    expect(parserMessages(body)).toEqual(found);
  });

  it.each([
    ['nothing', 'function f() { try { JSON.parse(t); } catch { return undefined; } }'],
    ['what the error is', caught('if (!(error instanceof SyntaxError)) throw error; return undefined;')],
    ['a code it compares', caught("if (error.code !== 'EX') throw error; return undefined;")],
    ['the error through the helper', caught(`throw new Error(${HELPER}(error, path).message);`)],
    ['another package', "import { parse } from 'smol-toml'; const f = (t) => parse(t);"],
    ['a comment', '// JSON.parse(t)'],
  ])('passes a catch that shows %s', (_case, body) => {
    expect(parserMessages(body)).toEqual([]);
  });
});
