/**
 * `ENV_NAMES` held to the scanned sources both ways: every name in it is used, and every name VAT
 * reads or writes is in it and can be read off the source.
 *
 * A name is used by a string literal that spells it, an import of the `env.ts` constant that holds
 * it, or a `process.env` use of a package not yet migrated. A name the operator chose goes through
 * `readOperatorEnv`, which this does not judge.
 */

import { appendAll } from '@vibe-agent-toolkit/utils';
import ts from 'typescript';

import { sourceOf } from '../typescript-ast.js';

import type { Scope } from './lexical-scope.js';
import type { Use } from './scan.js';
import { constantIn, topLevelVariables, ValueNames } from './value-names.js';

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

/** What `env.ts` declares. */
interface Registry {
  readonly names: ReadonlySet<string>;
  /** The string each constant holds, by the constant's name. */
  readonly constants: ReadonlyMap<string, string>;
}

function readRegistry(body: string): Registry {
  const source = sourceOf(body, ENV_FILE);
  const tuple = constantIn(source, 'ENV_NAMES');
  const names = tuple !== undefined && ts.isArrayLiteralExpression(tuple) ? tuple.elements.filter((element) => ts.isStringLiteralLike(element)).map(({ text }) => text) : [];
  const constants = topLevelVariables(source).flatMap(({ name, initializer }): [string, string][] =>
    ts.isIdentifier(name) && initializer !== undefined && ts.isStringLiteralLike(initializer) ? [[name.text, initializer.text]] : []);
  return { names: new Set(names), constants: new Map(constants) };
}

/** Whether `parent` only names or aliases `node`, which is followed from there, rather than hands it on. A `let` is not followed. */
function isFollowed(node: ts.Node, parent: ts.Node, scope: Scope): boolean {
  if (ts.isShorthandPropertyAssignment(parent)) return false;
  if (ts.isCallExpression(parent)) return parent.expression === node;
  if (ts.isVariableDeclaration(parent)) return !ts.isIdentifier(parent.name) || parent.name === node || scope.lookup(parent.name.text)?.isConst === true;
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
      if (ts.isStringLiteralLike(node)) this.used.add(node.text);
      else if (ts.isImportSpecifier(node)) this.imported(node);
      else if (ts.isCallExpression(node)) this.called(node, scope);
      if (ts.isIdentifier(node) || ts.isPropertyAccessExpression(node)) this.handedOn(node, parent, scope);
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
function unmigrated(uses: readonly Use[]): { readonly at: string; readonly name: string }[] {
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
  // Walking a file is the cost: one that spells no name, constant or accessor can use none.
  const spellings = [...registry.names, ...registry.constants.keys(), ...ACCESSORS];
  for (const [file, body] of sources) {
    if (file === ENV_FILE || !spellings.some((spelling) => body.includes(spelling))) continue;
    const read = new FileNames(file, body, registry);
    for (const name of read.used) used.add(name);
    appendAll(findings, read.findings);
  }
  for (const { at, name } of unmigrated(uses)) {
    used.add(name);
    if (!registry.names.has(name)) findings.push(unlisted(at, name));
  }
  for (const name of registry.names) {
    if (!used.has(name)) findings.push(`${ENV_FILE}: ENV_NAMES lists '${name}', which no scanned source reads or writes; delete it`);
  }
  return findings;
}
