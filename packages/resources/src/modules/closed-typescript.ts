/**
 * The TypeScript whose trees maps are given. It is VAT's one vendored file evaluated a second time, in a context of its
 * own, so that a map reaches nothing of the thread's through a tree, and so that all it does reach can be frozen: the
 * nodes, the lists, the prototypes and the built-ins behind them. The `ts` rows keep the plain copy, which costs them no
 * freezing. Both parse by {@link parseTs}, so they read and refuse alike.
 */

import vm from 'node:vm';

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';

import type { OutputLimitName, ParseLimits } from '../parse-limits.js';
import { lineStarts } from '../projection/line-index.js';
import { parseArguments, parseTs, type UnreadTs } from '../projection/ts-extractor.js';
import type ts from '../vendor/typescript.cjs';
import { evaluateVendoredTypeScript, vendoredTypeScriptLacks } from '../vendored-typescript.js';

import { closeContext, compileInside, newContext } from './frozen-context.js';
import type { InsideScript } from './inside-context.js';
import { insideNames, NAME_INTERNALS, type NamesOf, type TypeScriptWithNames } from './inside-names.js';
import { NAME_KINDS } from './name-kinds.js';
import { TS_API_NAMES } from './ts-api-names.js';

/** Parses a script, or says why it cannot be read. */
export type ReadScript = (text: string, kind: TsKind, limits: Pick<ParseLimits, OutputLimitName>) => { readonly outcome: 'script'; readonly script: InsideScript } | UnreadTs;

/** What is used of TypeScript outside its public typings. */
interface Internals {
  readonly objectAllocator: Readonly<Record<'getNodeConstructor' | 'getTokenConstructor' | 'getIdentifierConstructor' | 'getPrivateIdentifierConstructor' | 'getSourceFileConstructor', () => new (kind: number, pos: number, end: number) => ts.Node>>;
  /** Works out a node's modifiers and keeps them on it. */
  getSyntacticModifierFlags(node: ts.Node): number;
}
type WithInternals = TypeScriptWithNames & Internals;

/** What `typescript` lacks of all that is used of it outside its public typings, or nothing. */
function lackingInternal(typescript: object): string | undefined {
  const given = typescript as Partial<WithInternals>;
  return (['objectAllocator', 'getSyntacticModifierFlags', ...NAME_INTERNALS] as const).find((name) => given[name] === undefined)
    ?? ((given.NodeFlags as Partial<TypeScriptWithNames['NodeFlags']> | undefined)?.Ambient === undefined ? 'NodeFlags.Ambient' : undefined);
}

/** @throws {ParserUnavailableError} If the vendored file is not there, or is not the TypeScript this was written against */
export const openClosedTypeScript = (): ReadScript => closeTypeScript(evaluateVendoredTypeScript);

/** @param evaluated - Gives the TypeScript of the vendored file, which it has the function it is given evaluate */
export function closeTypeScript(evaluated: typeof evaluateVendoredTypeScript): ReadScript {
  const { global, errors } = newContext();
  const typescript = evaluated((code) => {
    const module = compileInside(global, (): { exports: unknown } => ({ exports: {} }))();
    (vm.compileFunction(code, ['exports', 'module'], { parsingContext: global, filename: 'typescript' }) as (exports: unknown, of: object) => void)(module.exports, module);
    return module.exports;
  }) as WithInternals;
  const lacking = lackingInternal(typescript);
  if (lacking !== undefined) throw vendoredTypeScriptLacks(lacking, 'the closed TypeScript');
  const { freezeTree, api, roots } = compileInside(global, insideTypeScript)(typescript, TS_API_NAMES);
  const namesOf: NamesOf = compileInside(global, insideNames)(typescript, NAME_KINDS);
  closeContext(global, [errors, api, ...roots]);
  return (text, kind, limits) => {
    const parsed = parseTs(typescript, { text, variant: kind }, limits);
    if (parsed.outcome !== 'parsed') return parsed;
    freezeTree(parsed.sourceFile, lineStarts(text));
    return { outcome: 'script', script: { kind, tree: parsed.sourceFile, ts: api, names: namesOf(parsed.sourceFile, parseArguments(typescript, { text, variant: kind })), errors } };
  };
}

interface InsideTypeScript {
  /** What a map is given beside a tree. */
  readonly api: object;
  /** Links each node to its parent and freezes all that the tree leads to. `starts` is where its lines start, as VAT counts them. */
  readonly freezeTree: (tree: ts.SourceFile, starts: readonly number[]) => void;
  /** What a node leads to beside the tree. */
  readonly roots: readonly object[];
}

/**
 * Runs in TypeScript's context, before anything is taken from it; what it returns runs after. It is taken as text, so it
 * can name nothing outside itself.
 *
 * TypeScript makes some of a tree only when it is asked: `getChildren` makes tokens and lists and keeps them for whoever
 * asks next. Each is frozen as it is made.
 */
function insideTypeScript(typescript: WithInternals, names: readonly string[]): InsideTypeScript {
  type Loose = Record<string, unknown>;
  const { freeze, isFrozen } = Object;
  const { objectAllocator: made } = typescript;
  const nodes = made.getNodeConstructor().prototype as ts.Node;
  const files = made.getSourceFileConstructor().prototype as ts.SourceFile;
  const roots = [nodes, files, ...[made.getTokenConstructor(), made.getIdentifierConstructor(), made.getPrivateIdentifierConstructor()].map((each) => each.prototype as object)];

  const freezeMade = (list: readonly ts.Node[]): void => {
    if (isFrozen(list)) return;
    freeze(list);
    for (const node of list) {
      if (isFrozen(node)) continue;
      const { _children: held } = node as { readonly _children?: readonly ts.Node[] };
      if (held !== undefined) freezeMade(held);
      freeze(node);
    }
  };
  const { getChildren: plain } = nodes;
  nodes.getChildren = function (this: ts.Node, file = this.getSourceFile()) {
    const list = plain.call(this, file);
    freezeMade(list);
    return list;
  };
  // Every token answers with one empty list.
  freeze(new (made.getTokenConstructor())(0, 0, 0).getChildren());
  // These would change a tree, or answer with a `Map`, which no freezing closes. Of the three only `update` is in TypeScript's own types.
  for (const name of ['update', 'getNamedDeclarations', 'computeNamedDeclarations']) (files as unknown as Loose)[name] = () => { throw new TypeError(`A map cannot call \`${name}\``); };

  /** Freezes the lists and the plain objects that `holder` has itself, all the way down. */
  const freezeHeld = (holder: object): void => {
    for (const value of Object.values(holder) as unknown[]) {
      if (typeof value !== 'object' || value === null || isFrozen(value)) continue;
      freeze(value);
      freezeHeld(value);
    }
  };
  const { FirstJSDocNode, LastJSDocNode } = typescript.SyntaxKind;
  const freezeTree = (tree: ts.SourceFile, starts: readonly number[]): void => {
    const file = tree as unknown as Loose;
    file['lineMap'] = [...starts];
    // A `Map`, a `Map` and a function that TypeScript's own compiler reads.
    for (const name of ['pragmas', 'identifiers', 'setExternalModuleIndicator']) file[name] = undefined;
    const waiting: ts.Node[] = [tree];
    const jsDoc: ts.Node[] = [];
    for (let node = waiting.pop(); node !== undefined; node = waiting.pop()) {
      const parent = node;
      const add = (child: ts.Node): void => {
        (child as { parent: ts.Node }).parent = parent;
        waiting.push(child);
      };
      const addAll = (list: readonly ts.Node[]): void => {
        for (const child of list) add(child);
        freeze(list);
      };
      typescript.getSyntacticModifierFlags(node);
      typescript.forEachChild(node, add, addAll);
      const { jsDoc: comments } = node as { readonly jsDoc?: readonly ts.Node[] };
      if (comments !== undefined) addAll(comments);
      if (node.kind >= FirstJSDocNode && node.kind <= LastJSDocNode) jsDoc.push(node);
      freeze(node);
    }
    // Some lists of a comment's are none that `forEachChild` gives.
    for (const node of [tree, ...jsDoc]) freezeHeld(node);
  };

  const api = Object.fromEntries(names.map((name) => [name, (typescript as unknown as Loose)[name]]));
  return { api, freezeTree, roots };
}
