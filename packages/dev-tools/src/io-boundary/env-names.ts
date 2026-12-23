/**
 * `ENV_NAMES` held to the scanned sources both ways: every name in it is used, and every name VAT
 * reads or writes is in it and can be read off the source.
 *
 * A name is used by a string literal that spells it, an import of the `env.ts` constant that holds
 * it, a `process.env` use (which `io/only-in-io-files` refuses besides), or a member of a copied environment: a
 * value called `env`, `environment` or `...Env`, or declared `ProcessEnv`.
 *
 * Not seen: a name the operator chose, which goes through `readOperatorEnv`; a copied environment
 * under any other name or type; and, off a copy, a name computed at run time, one that does not start
 * with a capital, one tested with `in` or destructured from a parameter, and one written in an
 * object literal that becomes a child's environment.
 */

import { appendAll } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';

import { sourceOf } from '../typescript-ast.cjs';

import type { Scope } from './lexical-scope.cjs';
import type { Use } from './scan-file.cjs';
import { constantIn, topLevelVariables, unwrapped, ValueNames } from './value-names.js';

// Read off `ts` once: a walk asks these of every node, and the test runner makes each read of `ts` slow.
const {
  isArrayLiteralExpression, isCallExpression, isElementAccessExpression, isIdentifier, isImportSpecifier,
  isObjectBindingPattern, isPropertyAccessExpression, isShorthandPropertyAssignment, isStringLiteralLike,
  isVariableDeclaration,
} = ts;

/** What {@link envNameFindings} reads. */
export interface EnvNameInputs {
  /** Every source in scope, `env.ts` included, repo-relative path to text. */
  readonly sources: ReadonlyMap<string, string>;
  /** The scan of the same sources. */
  readonly uses: readonly Use[];
}

const ENV_FILE = 'packages/utils/src/io/env.ts';
const ACCESSORS: ReadonlySet<string> = new Set(['readEnv', 'setEnv']);
/** A named `process.env` use, read or written; a computed one is a plain `env`. */
const NAMED_USE = /^env=?:(.+)$/;

/** What a value that holds a copy of the environment is called. */
const COPY_NAME = /(?:^e|E)nv(?:ironment)?$/;
/** A text that may name one, by name or type. */
const COPY_MENTION = /(?:\be|E)nv(?:ironment)?\b/;
const COPY_TYPE = /^(?:Readonly<)?(?:NodeJS\.)?ProcessEnv>?$/;
/** How an environment variable is spelled, against the other members of a value (`env.length`). */
const VARIABLE = /^[A-Z]\w*$/;

/** What `env.ts` declares. */
interface Registry {
  readonly names: ReadonlySet<string>;
  /** The string each constant holds, by the constant's name. */
  readonly constants: ReadonlyMap<string, string>;
}

function readRegistry(body: string): Registry {
  const source = sourceOf(body, ENV_FILE);
  const tuple = constantIn(source, 'ENV_NAMES');
  const names = tuple !== undefined && isArrayLiteralExpression(tuple) ? tuple.elements.filter((element) => isStringLiteralLike(element)).map(({ text }) => text) : [];
  const constants = topLevelVariables(source).flatMap(({ name, initializer }): [string, string][] =>
    isIdentifier(name) && initializer !== undefined && isStringLiteralLike(initializer) ? [[name.text, initializer.text]] : []);
  return { names: new Set(names), constants: new Map(constants) };
}

/** Whether `parent` only names or aliases `node`, which is followed from there, rather than hands it on. A `let` is not followed. */
function isFollowed(node: ts.Node, parent: ts.Node, scope: Scope): boolean {
  if (isShorthandPropertyAssignment(parent)) return false;
  if (isCallExpression(parent)) return parent.expression === node;
  if (isVariableDeclaration(parent)) return !isIdentifier(parent.name) || parent.name === node || scope.lookup(parent.name.text)?.isConst === true;
  const named = parent as { name?: ts.Node; propertyName?: ts.Node };
  return named.name === node || named.propertyName === node;
}

/** The walk of one file. */
class FileNames {
  readonly used = new Set<string>();
  readonly findings: string[] = [];
  private readonly names: ValueNames;

  constructor(
    private readonly file: string,
    body: string,
    private readonly registry: Registry,
  ) {
    this.names = new ValueNames(file, body);
    this.names.walk((node, parent, scope) => {
      if (isStringLiteralLike(node)) this.used.add(node.text);
      else if (isImportSpecifier(node)) this.imported(node);
      else if (isCallExpression(node)) this.called(node, scope);
      else if (isPropertyAccessExpression(node)) this.copied(node.expression, [node.name.text], node, scope);
      else if (isElementAccessExpression(node)) this.copied(node.expression, this.names.stringsOf(node.argumentExpression, scope, this.registry.constants).texts, node, scope);
      else if (isVariableDeclaration(node)) this.destructured(node, scope);
      if (isIdentifier(node) || isPropertyAccessExpression(node)) this.handedOn(node, parent, scope);
    });
  }

  private imported({ isTypeOnly, propertyName, name }: ts.ImportSpecifier): void {
    const held = this.registry.constants.get((propertyName ?? name).text);
    if (held !== undefined && !isTypeOnly) this.used.add(held);
  }

  /** `readEnv` or `setEnv`, when `expression` is one of them. */
  private accessor(expression: ts.Expression, scope: Scope): string | undefined {
    const referent = this.names.referentOf(expression, scope);
    const [name, ...members] = referent?.is === 'imported' ? referent.path : [];
    return name !== undefined && members.length === 0 && ACCESSORS.has(name) ? name : undefined;
  }

  private called(call: ts.CallExpression, scope: Scope): void {
    const accessor = this.accessor(call.expression, scope);
    if (accessor === undefined) return;
    const { texts, computed } = this.names.stringsOf(call.arguments[0], scope, this.registry.constants);
    const at = `${this.file}:${this.names.lineOf(call)}`;
    if (computed) this.findings.push(`${at}: ${accessor}() is given a name that cannot be read off the source; pass a literal of ENV_NAMES or its exported constant`);
    for (const text of texts) {
      this.used.add(text);
      if (!this.registry.names.has(text)) this.findings.push(unlisted(at, text));
    }
  }

  /** The `names` read off or written to `holder`, when it is a copied environment. */
  private copied(holder: ts.Expression, names: readonly string[], at: ts.Node, scope: Scope): void {
    const variables = names.filter((name) => VARIABLE.test(name));
    if (variables.length === 0 || !this.isCopy(holder, scope)) return;
    for (const name of variables) {
      this.used.add(name);
      if (!this.registry.names.has(name)) this.findings.push(unlisted(`${this.file}:${this.names.lineOf(at)}`, name));
    }
  }

  private destructured({ name: pattern, initializer }: ts.VariableDeclaration, scope: Scope): void {
    if (initializer === undefined || !isObjectBindingPattern(pattern)) return;
    for (const element of pattern.elements) {
      const name = element.propertyName ?? element.name;
      if (isIdentifier(name) || isStringLiteralLike(name)) this.copied(initializer, [name.text], element, scope);
    }
  }

  private isCopy(holder: ts.Expression, scope: Scope): boolean {
    const node = unwrapped(holder);
    if (isPropertyAccessExpression(node)) return COPY_NAME.test(node.name.text);
    if (!isIdentifier(node)) return false;
    const declared = scope.lookup(node.text)?.node as { type?: ts.TypeNode } | undefined;
    return COPY_NAME.test(node.text) || (declared?.type !== undefined && COPY_TYPE.test(declared.type.getText(this.names.source)));
  }

  private handedOn(node: ts.Identifier | ts.PropertyAccessExpression, parent: ts.Node, scope: Scope): void {
    if (isFollowed(node, parent, scope)) return;
    const accessor = this.accessor(node, scope);
    if (accessor === undefined) return;
    this.findings.push(`${this.file}:${this.names.lineOf(node)}: hands ${accessor} on, so the names it is given cannot be read off the source; call it here with a literal of ENV_NAMES`);
  }
}

function unlisted(at: string, name: string): string {
  return `${at}: names '${name}', which ENV_NAMES does not list; add it to ${ENV_FILE}`;
}

/** Each variable `uses` names on `process.env` itself. */
function direct(uses: readonly Use[]): { readonly at: string; readonly name: string }[] {
  return uses.flatMap(({ file, kind, member, line }) => {
    const name = kind === 'process' ? NAMED_USE.exec(member)?.[1] : undefined;
    return name === undefined ? [] : [{ at: `${file}:${line}`, name }];
  });
}

/** Hold `ENV_NAMES` to its uses, both ways; see the module header. */
export function envNameFindings({ sources, uses }: EnvNameInputs): string[] {
  const registry = readRegistry(sources.get(ENV_FILE) ?? '');
  if (registry.names.size === 0) return [`${ENV_FILE}: no name could be read from ENV_NAMES, so nothing was checked`];

  const findings = [...registry.constants].filter(([, held]) => !registry.names.has(held))
    .map(([constant, held]) => `${ENV_FILE}: ${constant} holds '${held}', which ENV_NAMES does not list; add it`);
  const used = new Set<string>();
  // Walking a file is the cost: one that spells no name, constant, accessor or environment can use none.
  const spellings = [...registry.names, ...registry.constants.keys(), ...ACCESSORS];
  for (const [file, body] of sources) {
    if (file === ENV_FILE || !(COPY_MENTION.test(body) || spellings.some((spelling) => body.includes(spelling)))) continue;
    const read = new FileNames(file, body, registry);
    for (const name of read.used) used.add(name);
    appendAll(findings, read.findings);
  }
  for (const { at, name } of direct(uses)) {
    used.add(name);
    if (!registry.names.has(name)) findings.push(unlisted(at, name));
  }
  for (const name of registry.names) {
    if (!used.has(name)) findings.push(`${ENV_FILE}: ENV_NAMES lists '${name}', which no scanned source reads or writes; delete it`);
  }
  // A read of `process.env` itself is met twice: as a use, and as a member of something called `env`.
  return [...new Set(findings)];
}
