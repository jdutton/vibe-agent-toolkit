/**
 * Reduce zones: a stored reduce's per-subject function can reach nothing but the facts its
 * recording handle gives it.
 *
 * A stored reduce saves an answer and replays it while its recorded facts still match. Anything the
 * function reads without the handle is not among those facts, so the saved answer goes stale and
 * nothing notices. A zone is a subject module and everything it value-imports, followed through
 * relative imports and through workspace imports by the exact subpath. In a zone:
 *
 * - the only built-ins are `node:path` (outside `packages/resources`) and `createHash` of `node:crypto`;
 * - there is no npm package, no root barrel and no `utils/io` module: counted I/O is still I/O;
 * - the modules are exactly the listed ones, both ways;
 * - `module-purity.ts` finds no impure global, no locale-dependent member and no state that outlives
 *   a subject;
 * - in `packages/resources`, no path function that asks the host: synthetic paths go through
 *   `synthetic-root.ts`.
 *
 * The subject list is held to the code: every `ReduceName` has one row, the step imports the row's
 * function from the row's subject and only calls it, and nobody else imports it. What cannot be
 * followed (an unresolvable import, a missing file, an empty list) is a finding, never a pass.
 *
 * ## What it cannot see
 *
 * This reads source text, not values. It does not catch:
 * - what the handle or an argument is at run time: a function passed in, or a cast that reaches
 *   behind the handle's type (the recorded-calls and stored-against-cold tests own the handle);
 * - a member named by a computed key held in a variable (`x[name]`). A key spelled as a string
 *   anywhere in the zone, or built by joining text at the access, is caught;
 * - a write through a second name for a module constant (`const t = TABLE; t.x = 1`). The constant's
 *   type must be readonly all the way down, or its value a literal that is, so TypeScript refuses
 *   most such writes. It allows one through `any`, and through a type that drops a property's
 *   `readonly`: a function that takes `{ x: number }` accepts a `{ readonly x: number }`;
 * - a value that something else still holds as writable: a constant annotated readonly may be built by
 *   a call or be a second name for a writable value, and its annotation is believed;
 * - a method called `replace`, `replaceAll`, `matchAll` or `split` that is not the string's, handed a
 *   module-level regex;
 * - a host path function wrapped in a function of a listed utils module, which is reviewed like the
 *   next item;
 * - `path.resolve` or `path.relative` on a relative path, which read the working directory, inside a
 *   listed utils module: the module list is reviewed, and resources modules cannot call them;
 * - an answer that changes with the Node version (Unicode tables, `node:path` rules);
 * - the parser modules, and a stored result listed in {@link UNRECORDED_REDUCES}.
 */

import { builtinModules } from 'node:module';

import { appendAll, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import ts from 'typescript';

import { loadedSpecifier, nodesOf, sourceOf } from '../typescript-ast.cjs';

import { exportsFunction, impuritiesIn, type ModuleModel, moduleModel, stateIn, usesOtherThanCalls } from './module-purity.js';
import { type Origin, passedOnBy } from './re-exports.js';
import type { TypeScope } from './readonly-types.js';

/** One stored reduce, as `reduce-subjects.cjs` lists it. */
interface ReduceSubjectRow {
  readonly reduce: string;
  readonly step: string;
  readonly subject: string;
  readonly fn: string;
}

/** What the zones are judged over. Every field is required: one left out would be a check not run. */
export interface ZoneInputs {
  /** Every shipping source, repo-relative path to text. */
  readonly sources: ReadonlyMap<string, string>;
  /** Each workspace package's parsed `package.json`, by directory name under `packages/`. */
  readonly manifests: ReadonlyMap<string, { readonly exports?: unknown }>;
  readonly subjects: readonly ReduceSubjectRow[];
  /** Each subject module's listed zone: {@link REDUCE_ZONES} for the real tree. */
  readonly zones: Readonly<Record<string, readonly string[]>>;
  /** The text of `docs/contributing/debt.md`. */
  readonly debt: string;
}

const PROJECTION = 'packages/resources/src/projection';
const STORE_MODULE = `${PROJECTION}/store.ts`;
/** Decides synthetic paths but is in no zone: the step asks it for the handle's answers. */
const ROOT_ANSWERS_MODULE = `${PROJECTION}/root-answers.ts`;
const SUBJECT_FILE = /^packages\/resources\/src\/projection\/[^/]+-subject\.ts$/;
const UTILS_IO = /^packages\/utils\/src\/io(?:\/|\.ts$)/;
const VAT_ERROR = 'packages/utils/src/errors/vat-error.ts';
const UTILS_PATH = 'packages/utils/src/path.ts';
const UTILS_PATH_CORE = 'packages/utils/src/path-core.ts';
const UTILS_PATH_MODULES: ReadonlySet<string> = new Set([UTILS_PATH, UTILS_PATH_CORE]);
const WORKSPACE_SCOPE = '@vibe-agent-toolkit/';

/** The names of `utils/path` that compute from their arguments alone, never the host's separator or working directory. */
const HOST_FREE_PATH_NAMES: ReadonlySet<string> = new Set([
  'toForwardSlashAnyPlatform', 'toNfc', 'isAbsoluteAnyPlatform', 'hasParentTraversalSegment', 'relativeEscapesRoot', 'isSingleFsSegment',
]);

/** Stored results that record no calls, each with the `debt.md` heading that says why. */
const UNRECORDED_REDUCES: ReadonlyMap<string, string> = new Map([
  ['dataSchemaVerdict', 'Stored schema verdicts use their own key instead of recorded calls'],
]);

/** Each subject module's zone. A module joins or leaves it here, in review. */
export const REDUCE_ZONES: Readonly<Record<string, readonly string[]>> = {
  [`${PROJECTION}/tsconfig-subject.ts`]: [
    `${PROJECTION}/synthetic-root.ts`,
    `${PROJECTION}/ts-output-map.ts`,
    `${PROJECTION}/ts-stand-ins.ts`,
    `${PROJECTION}/tsconfig-options.ts`,
    `${PROJECTION}/tsconfig-subject.ts`,
    'packages/utils/src/compare-code-units.ts',
    VAT_ERROR,
    UTILS_PATH_CORE,
    UTILS_PATH,
    'packages/utils/src/text-content.ts',
    'packages/utils/src/text.ts',
  ],
  [`${PROJECTION}/ts-resolve-subject.ts`]: [
    `${PROJECTION}/bare-specifier.ts`,
    `${PROJECTION}/synthetic-root.ts`,
    `${PROJECTION}/ts-resolve-subject.ts`,
    `${PROJECTION}/ts-stand-ins.ts`,
    `${PROJECTION}/ts-variant.ts`,
    `${PROJECTION}/tsconfig-options.ts`,
    VAT_ERROR,
    UTILS_PATH_CORE,
    UTILS_PATH,
  ],
  [`${PROJECTION}/map-declaration-subject.ts`]: [`${PROJECTION}/map-declaration-subject.ts`],
};

type Load = ts.ImportDeclaration | ts.ExportDeclaration | ts.CallExpression;

/** One runtime load: the node, and the specifier it names. */
interface Loaded { readonly node: Load; readonly specifier: string }

/** What a specifier leads to: a source to follow, or why it cannot be. */
type Target = { readonly file: string } | { readonly finding: string };

/** Each parsed text's loads, found once: several checks ask, and `sourceOf` parses each text once. */
const loaded = new WeakMap<ts.SourceFile, readonly Loaded[]>();

function loadsOf(file: string, body: string): readonly Loaded[] {
  const source = sourceOf(body, file);
  const known = loaded.get(source);
  if (known !== undefined) return known;
  const loads = nodesOf(source).flatMap((node) => {
    const specifier = loadedSpecifier(node);
    return specifier === undefined ? [] : [{ node: node as Load, specifier }];
  });
  loaded.set(source, loads);
  return loads;
}

/** The names a load binds or passes on, or undefined when it takes the whole module. */
function namesLoaded(node: Load): string[] | undefined {
  if (ts.isCallExpression(node)) return undefined;
  const named = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : node.exportClause;
  if (named === undefined || (!ts.isNamedImports(named) && !ts.isNamedExports(named))) return undefined;
  if (ts.isImportDeclaration(node) && node.importClause?.name !== undefined) return undefined;
  return [...named.elements].filter((element) => !element.isTypeOnly).map((element) => (element.propertyName ?? element.name).text);
}

function isBuiltin(specifier: string): boolean {
  return specifier.startsWith('node:') || builtinModules.includes(specifier);
}

/** Why a built-in load is refused, or undefined. */
function builtinFinding(file: string, { node, specifier }: Loaded): string | undefined {
  const name = specifier.replace(/^node:/, '');
  if (name === 'path') return inResources(file) ? `value-imports '${specifier}'; every synthetic path goes through synthetic-root.ts` : undefined;
  if (name === 'crypto' && namesLoaded(node)?.every((each) => each === 'createHash') === true) return undefined;
  return `value-imports the built-in '${specifier}'; a zone may use only node:path and createHash of node:crypto`;
}

function inResources(file: string): boolean {
  return toForwardSlash(file).startsWith('packages/resources/');
}

/** Where a relative specifier lands among `sources`, `.js` read as its `.ts` source. */
function relativeTarget(from: string, specifier: string, sources: ZoneInputs['sources']): Target {
  const joined = safePath.join(from, '..', specifier).replace(/\.js$/, '.ts');
  return sources.has(joined) ? { file: joined } : { finding: `imports '${specifier}', which resolves to no source the closure can follow` };
}

/** The source behind each `exports` subpath of a package that names a built file. */
function exportedSources(packageName: string, manifest: { readonly exports?: unknown } | undefined): ReadonlyMap<string, string> {
  const out = new Map<string, string>();
  for (const [subpath, value] of Object.entries((manifest?.exports ?? {}) as Record<string, unknown>)) {
    const conditions = (typeof value === 'object' && value !== null ? value : {}) as { readonly import?: unknown; readonly default?: unknown };
    const target = conditions.import ?? conditions.default;
    const built = typeof target === 'string' ? /^\.\/dist\/(.+)\.js$/.exec(target)?.[1] : undefined;
    if (built !== undefined) out.set(subpath, `packages/${packageName}/src/${built}.ts`);
  }
  return out;
}

/** Where a workspace specifier lands by its exact subpath; the root barrel is refused, not followed. */
function workspaceTarget(specifier: string, { sources, manifests }: ZoneInputs): Target {
  const named = specifier.slice(WORKSPACE_SCOPE.length);
  const slash = named.indexOf('/');
  if (slash === -1) return { finding: `imports the root barrel '${specifier}', whose closure holds module state; import the subpath that owns the name` };
  const packageName = named.slice(0, slash);
  const file = exportedSources(packageName, manifests.get(packageName)).get(`.${named.slice(slash)}`);
  return file !== undefined && sources.has(file) ? { file } : { finding: `imports '${specifier}', which names no source the closure can follow` };
}

function targetOf(from: string, specifier: string, inputs: ZoneInputs): Target {
  if (specifier.startsWith('.')) return relativeTarget(from, specifier, inputs.sources);
  if (specifier.startsWith(WORKSPACE_SCOPE)) return workspaceTarget(specifier, inputs);
  return { finding: `value-imports the package '${specifier}'; a zone holds no code nobody here has checked` };
}

/** Why a load from `packages/resources` of a path function, from its own module or one that passes it on, is refused, or undefined. */
function hostPathFinding(from: string, target: string, load: Loaded, inputs: ZoneInputs): string | undefined {
  if (!inResources(from)) return undefined;
  const refused = (namesLoaded(load.node) ?? [undefined]).filter((name) => leadsToHostPath(target, name, inputs)).map((name) => name ?? 'every name');
  return refused.length === 0 ? undefined : `takes ${refused.join(', ')} from '${load.specifier}', which can ask the host; every synthetic path goes through synthetic-root.ts`;
}

/** Whether what `file` exports as `name` (undefined: anything it exports) is a path function that can ask the host. */
function leadsToHostPath(file: string, name: string | undefined, inputs: ZoneInputs, seen: ReadonlySet<string> = new Set()): boolean {
  if (UTILS_PATH_MODULES.has(file)) return name === undefined || !HOST_FREE_PATH_NAMES.has(name);
  const key = `${file} ${name ?? '*'}`;
  const body = inputs.sources.get(file);
  if (body === undefined || seen.has(key)) return false;
  const { names, stars } = passedOnBy(sourceOf(body, file));
  const starred = stars.map((specifier) => ({ specifier, name }));
  const follows = ({ specifier, name: there }: Origin): boolean => {
    if (/^(?:node:)?path(?:\/|$)/.test(specifier)) return true;
    if (isBuiltin(specifier)) return false;
    const target = targetOf(file, specifier, inputs);
    return 'file' in target && leadsToHostPath(target.file, there, inputs, new Set([...seen, key]));
  };
  if (name === undefined) return [...names.values(), ...starred].some((origin) => origin !== undefined && follows(origin));
  const origin = names.get(name);
  // A module's own name wins over one a star brings.
  return names.has(name) ? origin !== undefined && follows(origin) : starred.some((each) => follows(each));
}

/** One load, resolved: the file to follow, and why it is refused. */
function follow(from: string, load: Loaded, inputs: ZoneInputs): { readonly file?: string; readonly finding?: string | undefined } {
  if (isBuiltin(load.specifier)) return { finding: builtinFinding(from, load) };
  const target = targetOf(from, load.specifier, inputs);
  if ('finding' in target) return target;
  if (UTILS_IO.test(target.file)) return { finding: `imports '${load.specifier}', a utils/io module: counted I/O is still I/O` };
  return { file: target.file, finding: hostPathFinding(from, target.file, load, inputs) };
}

/** The file behind a specifier `from` names, for the types it declares. */
function typesFrom(from: string, inputs: ZoneInputs): TypeScope['imported'] {
  return (specifier) => {
    const target = targetOf(from, specifier, inputs);
    if (!('file' in target)) return undefined;
    return { source: sourceOf(inputs.sources.get(target.file) ?? '', target.file), imported: typesFrom(target.file, inputs) };
  };
}

function modelOf(file: string, body: string, inputs: ZoneInputs): ModuleModel {
  return moduleModel(file, body, typesFrom(file, inputs));
}

/** The modules reachable from `entry`, itself included, and what their imports violate. */
function closureOf(entry: string, inputs: ZoneInputs): { readonly modules: ReadonlySet<string>; readonly findings: readonly string[] } {
  const modules = new Set<string>();
  const findings: string[] = [];
  const queue = [entry];
  for (let file = queue.pop(); file !== undefined; file = queue.pop()) {
    const body = inputs.sources.get(file);
    if (body === undefined) findings.push(`${file}: is not a shipping source; renamed or moved?`);
    if (body === undefined || modules.has(file)) continue;
    modules.add(file);
    for (const load of loadsOf(file, body)) {
      const { file: next, finding } = follow(file, load, inputs);
      if (finding !== undefined) findings.push(`${file}: ${finding}`);
      if (next !== undefined) queue.push(next);
    }
  }
  return { modules, findings };
}

/** One subject's zone: its imports, its listing both ways, and each module's own purity. */
function zoneOf(entry: string, inputs: ZoneInputs): string[] {
  const { modules, findings } = closureOf(entry, inputs);
  const listed = inputs.zones[entry];
  const found = [...findings];
  if (listed === undefined) found.push(`${entry}: has no listed zone; add it to REDUCE_ZONES`);
  for (const file of modules) {
    if (listed?.includes(file) === false) found.push(`${file}: joined the zone of ${entry} unlisted; review it, then add it to REDUCE_ZONES`);
    const model = modelOf(file, inputs.sources.get(file) ?? '', inputs);
    appendAll(found, [...impuritiesIn(model), ...stateIn(model)].map((why) => `${file}: ${why}`));
  }
  appendAll(found, (listed ?? []).filter((file) => !modules.has(file)).map((file) => `${file}: is listed in the zone of ${entry} but no longer in it; remove the row`));
  return found;
}

/** The string members of a union type alias, following aliases in the same file; or the finding. */
function unionMembers(store: ts.SourceFile, name: string): { readonly members: ReadonlySet<string>; readonly findings: readonly string[] } {
  const members = new Set<string>();
  const findings: string[] = [];
  const read = (alias: string): void => {
    const declared = store.statements.find((statement): statement is ts.TypeAliasDeclaration => ts.isTypeAliasDeclaration(statement) && statement.name.text === alias);
    if (declared === undefined) findings.push(`${STORE_MODULE}: declares no type ${alias}, so the subject list cannot be held to it`);
    else for (const part of ts.isUnionTypeNode(declared.type) ? declared.type.types : [declared.type]) member(alias, part);
  };
  const member = (alias: string, part: ts.TypeNode): void => {
    if (ts.isLiteralTypeNode(part) && ts.isStringLiteral(part.literal)) members.add(part.literal.text);
    else if (ts.isTypeReferenceNode(part) && ts.isIdentifier(part.typeName) && part.typeName.text !== alias) read(part.typeName.text);
    else findings.push(`${STORE_MODULE}: ${alias} has a member that is not a string literal, so the subject list cannot be held to it`);
  };
  read(name);
  return { members, findings };
}

/** The stored reduces with no subject: each is a named exception with a debt heading, both ways. */
function unrecordedFindings(stored: ReadonlySet<string>, recorded: ReadonlySet<string>, debt: string): string[] {
  const headings = new Set(debt.split(/\r?\n/).filter((line) => line.startsWith('### ')).map((line) => line.slice('### '.length).trim()));
  const extra = [...stored].filter((name) => !recorded.has(name) && !UNRECORDED_REDUCES.has(name));
  return [
    ...extra.map((name) => `${STORE_MODULE}: StoredReduceName '${name}' records no calls and is no named exception; make it a ReduceName with a subject`),
    ...[...UNRECORDED_REDUCES.keys()].filter((name) => !stored.has(name) || recorded.has(name)).map((name) => `${STORE_MODULE}: '${name}' is a named exception but no unrecorded StoredReduceName; remove the exception`),
    ...[...UNRECORDED_REDUCES].filter(([, heading]) => !headings.has(heading)).map(([name, heading]) => `docs/contributing/debt.md: has no heading '${heading}', the reason '${name}' records no calls`),
  ];
}

/** The subject list against the reduce names in `store.ts`, both ways. */
function nameFindings({ sources, subjects, debt }: ZoneInputs): string[] {
  const body = sources.get(STORE_MODULE);
  if (body === undefined) return [`${STORE_MODULE}: is not a shipping source; the reduce names cannot be read`];
  const store = sourceOf(body, STORE_MODULE);
  const recorded = unionMembers(store, 'ReduceName');
  const stored = unionMembers(store, 'StoredReduceName');
  const rows = subjects.map(({ reduce }) => reduce);
  return [
    ...recorded.findings,
    ...stored.findings,
    ...[...recorded.members].filter((name) => !rows.includes(name)).map((name) => `reduce-subjects.cjs: ReduceName '${name}' has no row, so none of the zone checks run on it`),
    ...rows.filter((name) => !recorded.members.has(name)).map((name) => `reduce-subjects.cjs: '${name}' is no ReduceName`),
    ...rows.filter((name, index) => rows.indexOf(name) !== index).map((name) => `reduce-subjects.cjs: '${name}' has two rows`),
    ...unrecordedFindings(stored.members, recorded.members, debt),
  ];
}

/** Every local name a module's static imports give `fn` of `subject`. */
function localNamesOf(file: string, body: string, row: ReduceSubjectRow, inputs: ZoneInputs): string[] {
  return loadsOf(file, body).flatMap(({ node, specifier }) => {
    const target = targetOf(file, specifier, inputs);
    const bindings = ts.isImportDeclaration(node) ? node.importClause?.namedBindings : undefined;
    if (!('file' in target) || target.file !== row.subject || bindings === undefined || !ts.isNamedImports(bindings)) return [];
    return bindings.elements.filter((element) => !element.isTypeOnly && (element.propertyName ?? element.name).text === row.fn).map((element) => element.name.text);
  });
}

/** One row against its two modules: the function is where it says, and has one name in each. */
function rowFindings(row: ReduceSubjectRow, inputs: ZoneInputs): string[] {
  const { step, subject, fn } = row;
  const found: string[] = [];
  if (!SUBJECT_FILE.test(subject)) found.push(`${subject}: a subject module is ${PROJECTION}/<name>-subject.ts, so its importers can be found`);
  const subjectBody = inputs.sources.get(subject);
  if (subjectBody !== undefined) {
    const model = modelOf(subject, subjectBody, inputs);
    if (!exportsFunction(model.source, fn)) found.push(`${subject}: exports no function ${fn}`);
    if (usesOtherThanCalls(model, fn)) found.push(`${subject}: gives ${fn} a second name; only the step may reach it`);
  }
  const stepBody = inputs.sources.get(step);
  if (stepBody === undefined) return [...found, `${step}: is not a shipping source; renamed or moved?`];
  const locals = localNamesOf(step, stepBody, row, inputs);
  if (locals.length === 0) found.push(`${step}: does not import ${fn} from ${subject}`);
  const model = modelOf(step, stepBody, inputs);
  if (locals.some((local) => usesOtherThanCalls(model, local))) found.push(`${step}: passes ${fn} on instead of only calling it, so it can run without recording`);
  return found;
}

/** What one load of a subject module gets wrong, or undefined. */
function importerFinding(file: string, load: Loaded, inputs: ZoneInputs): string | undefined {
  const target = targetOf(file, load.specifier, inputs);
  if (!('file' in target) || !SUBJECT_FILE.test(target.file)) return undefined;
  const row = inputs.subjects.find(({ subject }) => subject === target.file);
  if (row === undefined) return `${file}: value-imports ${target.file}, which reduce-subjects.cjs does not list`;
  const names = namesLoaded(load.node);
  if (names === undefined) return `${file}: takes the whole of ${target.file}, ${row.fn} with it; import names`;
  const verb = ts.isExportDeclaration(load.node) ? 're-exports' : 'imports';
  return names.includes(row.fn) && (file !== row.step || verb === 're-exports') ? `${file}: ${verb} ${row.fn}; only ${row.step} runs it, under recording` : undefined;
}

/** What a call that is no `import()`, or an `import x = require()`, is handed. */
function handedTo(node: ts.Node): readonly ts.Expression[] {
  if (ts.isExternalModuleReference(node)) return [node.expression];
  return ts.isCallExpression(node) && node.expression.kind !== ts.SyntaxKind.ImportKeyword ? node.arguments : [];
}

/** Each subject module a file names in a `require`, or any call or `import x = ` that is no plain import. */
function otherLoadFindings(file: string, body: string, inputs: ZoneInputs): string[] {
  return nodesOf(sourceOf(body, file)).flatMap((node) => handedTo(node))
    .filter((each) => ts.isStringLiteralLike(each)).map((each) => targetOf(file, each.text, inputs))
    .flatMap((target) => ('file' in target && SUBJECT_FILE.test(target.file) ? [`${file}: names ${target.file} in a call; only a static import by the step may reach a subject`] : []));
}

/** Every module that reaches a subject module, held to the list. A specifier always spells the file's name. */
function importerFindings(inputs: ZoneInputs): string[] {
  const found: string[] = [];
  for (const [file, body] of inputs.sources) {
    if (!body.includes('-subject')) continue;
    appendAll(found, otherLoadFindings(file, body, inputs));
    for (const load of loadsOf(file, body)) {
      const finding = importerFinding(file, load, inputs);
      if (finding !== undefined) found.push(finding);
    }
  }
  for (const [name, manifest] of inputs.manifests) {
    for (const [subpath, file] of exportedSources(name, manifest)) if (SUBJECT_FILE.test(file)) found.push(`packages/${name}/package.json: exports ${file} as '${subpath}'; only the step may reach a subject`);
  }
  return found;
}

/** The path rule over the one synthetic-path module that is in no zone. */
function rootAnswersFindings(inputs: ZoneInputs): string[] {
  const { findings } = closureOf(ROOT_ANSWERS_MODULE, inputs);
  return findings.filter((finding) => finding.startsWith(`${ROOT_ANSWERS_MODULE}: is not`) || finding.endsWith('goes through synthetic-root.ts'));
}

/**
 * @param inputs - The sources, manifests, subject list and debt register to judge
 * @returns Every way the stored reduces can reach past their recording handles, sorted; empty when none
 */
export function zoneFindings(inputs: ZoneInputs): string[] {
  const { subjects, zones } = inputs;
  const found = [...nameFindings(inputs), ...importerFindings(inputs), ...rootAnswersFindings(inputs)];
  if (subjects.length === 0) found.push('reduce-subjects.cjs: lists no subject, so no zone is checked');
  for (const row of subjects) appendAll(found, [...rowFindings(row, inputs), ...zoneOf(row.subject, inputs)]);
  const entries = new Set(subjects.map(({ subject }) => subject));
  appendAll(found, Object.keys(zones).filter((entry) => !entries.has(entry)).map((entry) => `${entry}: has a listed zone but no row in reduce-subjects.cjs`));
  return [...new Set(found)].toSorted(compareCodeUnits);
}
