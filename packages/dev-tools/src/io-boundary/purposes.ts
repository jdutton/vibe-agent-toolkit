/**
 * Which files state which `IoPurpose`: the calls that leave the root on purpose, held to a
 * committed record so a new one is seen in review.
 *
 * A literal counts by WHERE it is passed, never by what it spells. It is a purpose when it is
 * - the first argument of a member of the io module's `outside`, under any alias; or
 * - the argument at the position of a parameter declared with the type `IoPurpose`, of a function
 *   the scanned sources declare.
 *
 * So `place === 'vatState'`, `log('vatState')` and the third argument of `outside.writeFileSync`
 * are not purposes. Not seen: a purpose held in a `let`, a parameter or an object property (inside
 * the io module one may be threaded; elsewhere `local/io-shape` requires the literal), and a
 * method that takes a purpose: declare such a function at the top level of its module.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import ts from 'typescript';

import { sourceOf } from '../typescript-ast.js';

import { constantIn, functionOf, topLevelVariables, type Referent, ValueNames } from './value-names.js';

/** Each purpose, in the registry's order, to the files that state it, sorted. */
export type PurposeCallers = Readonly<Record<string, readonly string[]>>;

/** Where the purposes are declared, as the keys of `PURPOSE_PLACES`. */
const PURPOSES_FILE = 'packages/utils/src/io/place/purposes.ts';
const PURPOSE_TYPE = 'IoPurpose';
/** The object whose every member takes a purpose first. */
const PURPOSE_NAMESPACE = 'outside';

const NO_PURPOSES = `${PURPOSES_FILE}: no purpose names could be read from PURPOSE_PLACES, so nothing was checked`;
const REGENERATE = 'run `bun run io-boundary --purposes`';
const NO_CONSTANTS: ReadonlyMap<string, string> = new Map();

function purposeNames(sources: ReadonlyMap<string, string>): string[] {
  const places = constantIn(sourceOf(sources.get(PURPOSES_FILE) ?? '', PURPOSES_FILE), 'PURPOSE_PLACES');
  if (places === undefined || !ts.isObjectLiteralExpression(places)) return [];
  return places.properties.flatMap(({ name }) => (name !== undefined && (ts.isIdentifier(name) || ts.isStringLiteralLike(name)) ? [name.text] : []));
}

/** Whether `type` is a purpose, `null` or an alias aside: a function that takes one is not. */
function isPurposeType(type: ts.TypeNode | undefined, names: ReadonlySet<string>): boolean {
  if (type === undefined) return false;
  if (ts.isUnionTypeNode(type)) return type.types.some((each) => isPurposeType(each, names));
  if (ts.isParenthesizedTypeNode(type)) return isPurposeType(type.type, names);
  return ts.isTypeReferenceNode(type) && ts.isIdentifier(type.typeName) && names.has(type.typeName.text);
}

/** Every name `source` imports. */
function importSpecifiers(source: ts.SourceFile): ts.ImportSpecifier[] {
  return source.statements.flatMap((statement) => {
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : undefined;
    return bindings !== undefined && ts.isNamedImports(bindings) ? [...bindings.elements] : [];
  });
}

/** What `source` calls the purpose type: its import, renamed or not, and its own aliases of it. */
function purposeTypeNames(source: ts.SourceFile): ReadonlySet<string> {
  const renamed = importSpecifiers(source).filter(({ propertyName }) => propertyName?.text === PURPOSE_TYPE);
  const names = new Set([PURPOSE_TYPE, ...renamed.map(({ name }) => name.text)]);
  const aliases = source.statements.filter((statement) => ts.isTypeAliasDeclaration(statement));
  // An alias may name a later one: each pass settles at least one more, so this many are enough.
  for (let pass = 0; pass < aliases.length; pass += 1) {
    for (const { name, type } of aliases) if (isPurposeType(type, names)) names.add(name.text);
  }
  return names;
}

function purposePositions({ parameters }: ts.SignatureDeclaration, typeNames: ReadonlySet<string>): number[] {
  return parameters.flatMap((parameter, index) => (isPurposeType(parameter.type, typeNames) ? [index] : []));
}

/** Every top-level function that takes a purpose, by name, with the positions it takes one at. */
function purposeTakers(sources: ReadonlyMap<string, string>): ReadonlyMap<string, ReadonlySet<number>> {
  const takers = new Map<string, Set<number>>();
  for (const [file, body] of sources) {
    if (!body.includes(PURPOSE_TYPE)) continue;
    const source = sourceOf(body, file);
    const typeNames = purposeTypeNames(source);
    for (const declared of [...source.statements.filter((statement) => ts.isFunctionDeclaration(statement)), ...topLevelVariables(source)]) {
      const taker = functionOf(declared);
      if (taker === undefined || declared.name === undefined || !ts.isIdentifier(declared.name)) continue;
      const positions = purposePositions(taker, typeNames);
      if (positions.length > 0) takers.set(declared.name.text, new Set([...(takers.get(declared.name.text) ?? []), ...positions]));
    }
  }
  return takers;
}

/** The argument positions of a call of `callee` that are purposes. */
function statedAt(callee: Referent | undefined, typeNames: ReadonlySet<string>, takers: ReadonlyMap<string, ReadonlySet<number>>): readonly number[] {
  if (callee === undefined) return [];
  if (callee.is === 'function') return purposePositions(callee.node, typeNames);
  const [first, ...members] = callee.path;
  if (first === undefined) return [];
  if (members.length > 0) return first === PURPOSE_NAMESPACE ? [0] : [];
  return [...(takers.get(first) ?? [])];
}

/** The purposes one file states. */
function statedIn(file: string, body: string, purposes: readonly string[], takers: ReadonlyMap<string, ReadonlySet<number>>): ReadonlySet<string> {
  const stated = new Set<string>();
  // Parsing apart, following names is the cost: a file that spells no purpose states none.
  if (!purposes.some((purpose) => body.includes(purpose))) return stated;
  const names = new ValueNames(file, body);
  const typeNames = purposeTypeNames(names.source);
  names.walk((node, _parent, scope) => {
    if (!ts.isCallExpression(node)) return;
    for (const position of statedAt(names.referentOf(node.expression, scope), typeNames, takers)) {
      for (const text of names.stringsOf(node.arguments[position], scope, NO_CONSTANTS).texts) stated.add(text);
    }
  });
  return stated;
}

/**
 * The files of `sources` that state each purpose; a purpose nobody states has none.
 *
 * @param sources - Repo-relative path to text, the io module's own files included
 * @throws When the purposes cannot be read from `sources`
 */
export function purposeCallers(sources: ReadonlyMap<string, string>): PurposeCallers {
  const purposes = purposeNames(sources);
  if (purposes.length === 0) throw new Error(NO_PURPOSES);
  const takers = purposeTakers(sources);
  const stated = [...sources].map(([file, body]) => [file, statedIn(file, body, purposes, takers)] as const);
  return Object.fromEntries(
    purposes.map((purpose) => [purpose, stated.filter(([, found]) => found.has(purpose)).map(([file]) => file).toSorted(compareCodeUnits)]),
  );
}

/** Hold the committed record of {@link purposeCallers} to what `sources` state now, both ways. */
export function purposeFindings(sources: ReadonlyMap<string, string>, recorded: PurposeCallers): string[] {
  if (purposeNames(sources).length === 0) return [NO_PURPOSES];
  const scanned = purposeCallers(sources);
  const findings = Object.keys(recorded).filter((purpose) => scanned[purpose] === undefined)
    .map((purpose) => `PURPOSE_CALLERS: lists '${purpose}', which is not an ${PURPOSE_TYPE}; ${REGENERATE}`);
  for (const [purpose, files] of Object.entries(scanned)) {
    const listed = recorded[purpose];
    if (listed === undefined) findings.push(`PURPOSE_CALLERS: does not list the purpose '${purpose}'; ${REGENERATE}`);
    for (const file of files.filter((each) => !(listed ?? []).includes(each))) {
      findings.push(`${file}: states the purpose '${purpose}', which PURPOSE_CALLERS does not list; review the call, then ${REGENERATE}`);
    }
    for (const file of (listed ?? []).filter((each) => !files.includes(each))) {
      findings.push(`${file}: no longer states the purpose '${purpose}', which PURPOSE_CALLERS lists; ${REGENERATE}`);
    }
  }
  return findings;
}

/** The text of `purpose-callers.generated.ts`, which holds `callers` as `PURPOSE_CALLERS`. */
export function renderPurposeCallers(callers: PurposeCallers): string {
  const rows = Object.entries(callers).flatMap(([purpose, files]) =>
    files.length === 0 ? [`  ${purpose}: [],`] : [`  ${purpose}: [`, ...files.map((file) => `    '${file}',`), '  ],']);
  return `/**
 * GENERATED FILE - DO NOT EDIT BY HAND.
 *
 * Every file that states each \`${PURPOSE_TYPE}\`. Regenerate with \`bun run io-boundary --purposes\`; a new
 * row is a new call that leaves the root on purpose, so review the call.
 */

import type { PurposeCallers } from './purposes.js';

export const PURPOSE_CALLERS: PurposeCallers = {
${rows.join('\n')}
};
`;
}
