/** The names of one file, asked on the test's own thread. */

import type { TsKind } from '@vibe-agent-toolkit/schema/module-types';

import { type FileNames, insideNames, type NamesOf, type TypeScriptWithNames } from '../../src/modules/inside-names.js';
import { NAME_KINDS } from '../../src/modules/name-kinds.js';
import { parseArguments } from '../../src/projection/ts-extractor.js';
import type ts from '../../src/vendor/typescript.cjs';
import { loadVendoredTypeScript } from '../../src/vendored-typescript.js';

export type TypeScriptOfNames = TypeScriptWithNames;

/** The thread's own TypeScript, whose trees nothing freezes. */
export const typescript = await loadVendoredTypeScript() as TypeScriptOfNames;

const opened = new WeakMap<TypeScriptOfNames, NamesOf>();

interface NamesIn {
  readonly tree: ts.SourceFile;
  readonly names: FileNames;
  /** Every name in the tree, in source order. */
  readonly all: readonly ts.Identifier[];
  /** @param place - Which of the names spelled `name`, `-1` for the last */
  readonly at: (name: string, place: number) => ts.Identifier;
}

export function identifiersOf(tree: ts.Node): ts.Identifier[] {
  const found: ts.Identifier[] = [];
  const visit = (node: ts.Node): void => {
    if (typescript.isIdentifier(node)) found.push(node);
    typescript.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

export function nameAt(all: readonly ts.Identifier[], name: string, place: number): ts.Identifier {
  const found = all.filter(({ text }) => text === name).at(place);
  if (found === undefined) throw new Error(`No ${name} at ${String(place)}`);
  return found;
}

/** @param by - What answers: a TypeScript that a test may have broken */
export function namesIn(kind: TsKind, text: string, by: TypeScriptOfNames = typescript): NamesIn {
  const [name, , options, , scriptKind] = parseArguments(typescript, { text, variant: kind });
  const tree = typescript.createSourceFile(name, text, options, true, scriptKind);
  const namesOf = opened.get(by) ?? insideNames(by, NAME_KINDS);
  opened.set(by, namesOf);
  const all = identifiersOf(tree);
  return { tree, names: namesOf(tree, parseArguments(by, { text, variant: kind })), all, at: (spelled, place) => nameAt(all, spelled, place) };
}
