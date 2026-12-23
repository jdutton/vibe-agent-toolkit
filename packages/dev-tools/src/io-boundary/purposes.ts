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
 * are not purposes. A purpose that is no literal (a `let`, a parameter, an object property) is a
 * finding of its own outside the io module, where one may be threaded.
 *
 * Not seen: a method that takes a purpose (declare such a function at the top level of its module);
 * a purpose the io module threads; and an operation whose own name is computed (`outside[name]`) or
 * that is handed on as a value, which `local/io-shape` refuses where it follows the name.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import ts from 'typescript';

import { sourceOf } from '../typescript-ast.cjs';

import { isInIoModule } from './only-in-io-files.cjs';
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
  // An alias may name a later one, so pass over them until a pass adds no name.
  let known: number;
  do {
    known = names.size;
    for (const { name, type } of aliases) if (isPurposeType(type, names)) names.add(name.text);
  } while (names.size > known);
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

/** What a purpose is called, and what takes one. */
interface Vocabulary {
  readonly purposes: readonly string[];
  readonly takers: ReadonlyMap<string, ReadonlySet<number>>;
  /** The names of `takers`, and `outside`. */
  readonly names: ReadonlySet<string>;
}

/** What one file passes as purposes. */
interface Stated {
  readonly file: string;
  readonly purposes: ReadonlySet<string>;
  /** One finding per call outside the io module whose purpose cannot be read. */
  readonly unreadable: readonly string[];
}

/** The argument at `position`, or the spread that may hold it; undefined when the call leaves it out. */
function argumentAt({ arguments: passed }: ts.CallExpression, position: number): ts.Expression | undefined {
  return passed[position] ?? passed.find((argument) => ts.isSpreadElement(argument));
}

/** A name where a destructuring or a member access puts it. */
const TAKEN_OFF = /[{,.]\s*(\w+)/g;

/** Whether a file comes by one of `names`, by import or off a module it holds: a taker it does not declare. */
function bringsIn(file: string, body: string, names: ReadonlySet<string>): boolean {
  return importSpecifiers(sourceOf(body, file)).some(({ propertyName, name }) => names.has((propertyName ?? name).text))
    || [...body.matchAll(TAKEN_OFF)].some(([, name = '']) => names.has(name));
}

function statedIn(file: string, body: string, { purposes, takers, names: known }: Vocabulary): Stated {
  const stated = new Set<string>();
  const unreadable: string[] = [];
  const threads = isInIoModule(file);
  // Parsing apart, following names is the cost, so a file that can pass no purpose is not walked.
  const mayPass = threads ? purposes.some((purpose) => body.includes(purpose)) : body.includes(PURPOSE_TYPE) || bringsIn(file, body, known);
  if (!mayPass) return { file, purposes: stated, unreadable };
  const names = new ValueNames(file, body);
  const typeNames = purposeTypeNames(names.source);
  names.walk((node, _parent, scope) => {
    if (!ts.isCallExpression(node)) return;
    for (const position of statedAt(names.referentOf(node.expression, scope), typeNames, takers)) {
      const argument = argumentAt(node, position);
      if (argument === undefined) continue;
      const { texts, computed } = names.stringsOf(argument, scope, NO_CONSTANTS);
      for (const text of texts) stated.add(text);
      if (computed && !threads) unreadable.push(`${file}:${String(names.lineOf(node))}: passes a purpose that cannot be read off the source; write it as a string literal in the call`);
    }
  });
  return { file, purposes: stated, unreadable };
}

/** What every file states, and the record of it. */
function callersIn(sources: ReadonlyMap<string, string>, purposes: readonly string[]): { readonly callers: PurposeCallers; readonly unreadable: readonly string[] } {
  const takers = purposeTakers(sources);
  const vocabulary = { purposes, takers, names: new Set([PURPOSE_NAMESPACE, ...takers.keys()]) };
  const stated = [...sources].map(([file, body]) => statedIn(file, body, vocabulary));
  const callers = Object.fromEntries(
    purposes.map((purpose) => [purpose, stated.filter((each) => each.purposes.has(purpose)).map(({ file }) => file).toSorted(compareCodeUnits)]),
  );
  return { callers, unreadable: stated.flatMap((each) => each.unreadable) };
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
  return callersIn(sources, purposes).callers;
}

/** Hold the committed record of {@link purposeCallers} to what `sources` state now, both ways, and every purpose to a literal. */
export function purposeFindings(sources: ReadonlyMap<string, string>, recorded: PurposeCallers): string[] {
  const purposes = purposeNames(sources);
  if (purposes.length === 0) return [NO_PURPOSES];
  const { callers: scanned, unreadable } = callersIn(sources, purposes);
  const findings = [
    ...unreadable,
    ...Object.keys(recorded).filter((purpose) => scanned[purpose] === undefined)
      .map((purpose) => `PURPOSE_CALLERS: lists '${purpose}', which is not an ${PURPOSE_TYPE}; ${REGENERATE}`),
  ];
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
