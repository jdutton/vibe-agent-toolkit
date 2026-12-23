/**
 * What the lab's io counter saw a real command do, held against the source scan and VAT's own
 * `io.*` counters. Pure, over the call sites of merged dumps: `test/system/io-lab-attribution.system.test.ts`
 * runs the commands.
 *
 * - {@link directIo}: a call from a VAT file outside the primitives needs an entry for the member it
 *   calls. Without one the scan has a blind spot. A library's call needs `io-set.ts` to say that
 *   library does I/O.
 * - {@link countReadings}: per operation, the calls the primitives made equal what they counted, or
 *   are at most that where a FileHandle hides some.
 * - {@link memberFindings}: {@link MEMBERS} names every node member the primitives call.
 *
 * The counter files a call under the first frame outside Node, so two kinds of row are not the
 * line's own call: what Node's loader reads at a line that loads a module ({@link isLoading}), and
 * what a node function calls inside itself ({@link INNER}). Both are listed as not compared.
 *
 * What it cannot see:
 * - a read by VAT itself, with one of {@link LOADER_METHODS}, on a line that also loads a module and
 *   does not spell the method;
 * - a direct `fs.openSync` on the same line as a listed `fs.readFileSync`: it reads as that call's own;
 * - which member an entry for a whole module (`node:fs#*`) meant: it excuses them all.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';
import ts from 'typescript';

import { nodesOf, sourceOf as parsed } from '../typescript-ast.js';
import { packageNameOf } from '../workspace-graph.js';

import { labelOf, type PermanentEntry, type TemporaryEntries } from './entries.js';
import { classifyModule } from './io-set.js';

/** Calls to one node function from one place in the built code. */
export interface CallSite {
  /** `<file>:<line>`, repo-relative with forward slashes; `node_modules/...` for a library. */
  readonly site: string;
  /** As the counter spells it: `fs.promises.lstat`, `child_process.spawn`. */
  readonly method: string;
  readonly count: number;
}

/** The text of one line (1-based) of the file a site names, a library's included; empty when it cannot be read. */
type BuiltLine = (file: string, line: number) => string;

/** What {@link directIo} compares. */
interface DirectIoInputs {
  readonly sites: readonly CallSite[];
  readonly builtLine: BuiltLine;
  readonly temporary: TemporaryEntries;
  readonly permanent: readonly PermanentEntry[];
}

/** The verdict on every call made outside the primitives. */
interface DirectIo {
  /** One per call nothing accounts for; empty when there is none. */
  readonly findings: readonly string[];
  /** Calls of the I/O libraries, module loading and node's inner calls. */
  readonly notCompared: readonly CallSite[];
}

/** What {@link countReadings} compares. */
interface CountInputs {
  readonly sites: readonly CallSite[];
  /** The summed work counters of the same processes, by name. */
  readonly counters: ReadonlyMap<string, number>;
  readonly builtLine: BuiltLine;
}

/** One operation's two numbers. */
interface CountReading {
  readonly op: string;
  /** What VAT counted; undefined when the dump lacks the counter. */
  readonly counted: number | undefined;
  /** The fewest calls that agree with what the lab saw. */
  readonly atLeast: number;
  /** The most; equal to `atLeast` unless the lab cannot see them all. */
  readonly atMost: number;
}

/** Every operation's numbers, and where they disagree. */
interface CountResult {
  readonly readings: readonly CountReading[];
  readonly findings: readonly string[];
}

const PRIMITIVES = /^packages\/utils\/dist\/io\/[^/]+\/primitives\.js$/;
const LIBRARY = 'node_modules/';
const GIT_LIBRARY = 'node_modules/@vibe-validate/git/';
const LOADS_A_MODULE = /\b(?:import|require|createRequire)\(/;
const OPEN_SYNC = 'fs.openSync';
const READ_SYNC = 'fs.readSync';
const WRITE_SYNC = 'fs.writeSync';
const CLOSE_SYNC = 'fs.closeSync';
const READ_FILE_SYNC = 'fs.readFileSync';
/** What Node's loader calls to read a module. */
const LOADER_METHODS: ReadonlySet<string> = new Set(['fs.realpathSync', READ_FILE_SYNC, OPEN_SYNC, READ_SYNC, CLOSE_SYNC]);
/** A library that is no row of `io-set.ts` because only another library depends on it, and that other. */
export const PART_OF: ReadonlyMap<string, string> = new Map([['isexe', 'which']]);

const READS_A_FILE = [OPEN_SYNC, READ_SYNC, CLOSE_SYNC];
const WRITES_A_FILE = [OPEN_SYNC, WRITE_SYNC, 'fs.fsyncSync', CLOSE_SYNC];
/** The public functions a node function calls inside itself, for the ones VAT's code calls. */
const INNER: Readonly<Record<string, readonly string[]>> = {
  [READ_FILE_SYNC]: READS_A_FILE,
  'fs.writeFileSync': WRITES_A_FILE,
  'fs.appendFileSync': ['fs.writeFileSync', ...WRITES_A_FILE],
  'fs.realpath': ['fs.lstat', 'fs.stat', 'fs.readlink'],
  'fs.rmSync': ['fs.lstatSync'],
  'fs.promises.rm': ['fs.lstat'],
};
/** A standard stream that is a file is written with `fs.writeSync`. */
const WRITES_A_STREAM = /\bprocess\.(?:stdout|stderr)\.write\(/;

/** A member called on a primitives file's `node:fs` or `node:child_process` object. */
const NODE_CALL = /\b(nodeFs|nodeChildProcess)\.([\w.]+)\(/g;

const READ_SPELLINGS = '`nodeFs.<member>(...)` or `nodeChildProcess.<member>(...)`';

const SPAWNS = 'io.process.spawns';
const OUTPUTS = 'io.process.outputs';
const HANDLE_OPENER = 'fs.promises.open';
/** What a primitive also does through a FileHandle, whose methods the counter does not patch. */
const HANDLE_OPS: ReadonlySet<string> = new Set(['io.fs.stat', 'io.fs.reads', 'io.fs.writes', 'io.fs.chmod']);

/** The node members behind each operation counter. */
const MEMBERS: Readonly<Record<string, readonly string[]>> = {
  'io.fs.stat': ['fs.statSync', 'fs.promises.stat', 'fs.fstatSync'],
  'io.fs.lstat': ['fs.lstatSync', 'fs.promises.lstat'],
  'io.fs.readdir': ['fs.readdirSync', 'fs.promises.readdir', 'fs.opendirSync'],
  'io.fs.realpath': ['fs.realpathSync', 'fs.realpathSync.native', 'fs.realpath', 'fs.realpath.native'],
  'io.fs.readlink': ['fs.readlinkSync', 'fs.promises.readlink'],
  'io.fs.access': ['fs.existsSync', 'fs.accessSync'],
  'io.fs.open': [OPEN_SYNC, HANDLE_OPENER],
  'io.fs.reads': [READ_FILE_SYNC, 'fs.promises.readFile', READ_SYNC],
  'io.fs.writes': ['fs.writeFileSync', 'fs.promises.writeFile'],
  'io.fs.mkdir': ['fs.mkdirSync', 'fs.promises.mkdir', 'fs.promises.mkdtemp'],
  'io.fs.remove': ['fs.rmSync', 'fs.promises.rm', 'fs.promises.rmdir', 'fs.promises.unlink', 'fs.unlinkSync'],
  'io.fs.rename': ['fs.promises.rename'],
  'io.fs.symlink': ['fs.symlinkSync', 'fs.promises.symlink'],
  'io.fs.chmod': ['fs.promises.chmod'],
  'io.fs.watch': ['fs.watch'],
  [SPAWNS]: ['child_process.spawn', 'child_process.spawnSync'],
  [OUTPUTS]: [WRITE_SYNC],
};

/** Closing a file is uncounted by design (`io/fs/primitives.ts`). */
const UNCOUNTED: ReadonlySet<string> = new Set([CLOSE_SYNC]);

const COUNTED: ReadonlySet<string> = new Set(Object.values(MEMBERS).flat());

/** The members `text` calls, spelled as the counter labels them. */
function nodeCallsIn(text: string): Set<string> {
  return new Set([...text.matchAll(NODE_CALL)].map(([, object, member]) => `${object === 'nodeFs' ? 'fs' : 'child_process'}.${member ?? ''}`));
}

/** A site's file and line. */
function placeOf({ site }: CallSite): { readonly file: string; readonly line: number } {
  const colon = site.lastIndexOf(':');
  return { file: site.slice(0, colon), line: Number(site.slice(colon + 1)) };
}

/** The source a built file is compiled from. */
function sourceOf(file: string): string {
  return file.replace(/^(packages\/[^/]+)\/dist\/(.+)\.([cm]?)js$/, '$1/src/$2.$3ts');
}

/** Whether `text` calls something by `method`'s own name. */
function spells(text: string, method: string): boolean {
  const name = method.slice(method.lastIndexOf('.') + 1);
  return text.split('(').slice(0, -1).some((before) => before.split(/\W/).at(-1) === name);
}

/** Whether a call at a line that loads a module is Node's loader's: one it makes, and the line does not spell. */
function isLoading(text: string, method: string): boolean {
  return LOADER_METHODS.has(method) && LOADS_A_MODULE.test(text) && !spells(text, method);
}

/** Every method called at each site: a node function's inner calls share the site of its own row. */
function methodsBySite(sites: readonly CallSite[]): ReadonlyMap<string, ReadonlySet<string>> {
  const bySite = new Map<string, Set<string>>();
  for (const { site, method } of sites) bySite.set(site, (bySite.get(site) ?? new Set()).add(method));
  return bySite;
}

/** Whether a call is one a node function called at the same site makes inside itself. */
function isInner(method: string, text: string, beside: ReadonlySet<string> | undefined): boolean {
  if (spells(text, method)) return false;
  if (method === WRITE_SYNC && WRITES_A_STREAM.test(text)) return true;
  return [...(beside ?? [])].some((outer) => INNER[outer]?.includes(method) === true);
}

/** The entry labels that account for a call to `method`: the member, the whole module, or `fs.promises`. */
function labelsFor(method: string): string[] {
  const [module, member = '', inner = ''] = method.split('.');
  if (module === 'child_process') return [`node:child_process#${member}`, 'node:child_process#*'];
  const own = member === 'promises' ? [`node:fs/promises#${inner}`, 'node:fs/promises#*'] : [];
  return [`node:fs#${member}`, 'node:fs#*', ...own];
}

/** Whether one of `source`'s entries, of either list, accounts for a call to `method`. */
function hasEntry(source: string, method: string, { temporary, permanent }: DirectIoInputs): boolean {
  const listed = new Set([...(temporary[source] ?? []), ...permanent.filter((entry) => entry.file === source).map(labelOf)]);
  return labelsFor(method).some((member) => listed.has(labelOf({ kind: 'builtin', member })));
}

/** What a library's call gets wrong, or undefined when `io-set.ts` says the library does I/O. */
function libraryFinding({ site, method, count }: CallSite): string | undefined {
  const name = packageNameOf(site.slice(LIBRARY.length));
  const { rule } = classifyModule(PART_OF.get(name) ?? name);
  if (rule !== undefined && rule !== 'pure') return undefined;
  return `${site}: the library '${name}' called ${method} ${String(count)} time(s), and io-set.ts does not say it does I/O; move it to \`io\``;
}

function total(sites: readonly CallSite[]): number {
  return sites.reduce((sum, { count }) => sum + count, 0);
}

/** Judge every call made outside the primitives; see the module header. */
export function directIo(inputs: DirectIoInputs): DirectIo {
  const findings: string[] = [];
  const notCompared: CallSite[] = [];
  const bySite = methodsBySite(inputs.sites);
  for (const call of inputs.sites) {
    const { method, site, count } = call;
    const { file, line } = placeOf(call);
    if (PRIMITIVES.test(file)) continue;
    const text = inputs.builtLine(file, line);
    const loading = isLoading(text, method);
    const refused = site.startsWith(LIBRARY) && !loading ? libraryFinding(call) : undefined;
    if (refused !== undefined) findings.push(refused);
    else if (loading || site.startsWith(LIBRARY) || isInner(method, text, bySite.get(site))) notCompared.push(call);
    else if (!hasEntry(sourceOf(file), method, inputs)) {
      findings.push(`${sourceOf(file)}: called ${method} ${String(count)} time(s) at ${site} and has no entry for it; the scan does not see how, so fix the scan, or do it through @vibe-agent-toolkit/utils/io`);
    }
  }
  if (notCompared.length === inputs.sites.length) findings.push('attribution: no call from VAT was seen, so nothing was checked; pass the call sites of a command that ran');
  return { findings, notCompared };
}

/** The operation's bounds, from the primitives' own calls and the git library's. */
function readingOf(op: string, members: readonly string[], own: readonly CallSite[], { sites, counters }: CountInputs): CountReading {
  const seen = total(own.filter(({ method }) => members.includes(method)));
  let hidden = 0;
  if (HANDLE_OPS.has(op) && own.some(({ method }) => method === HANDLE_OPENER)) hidden = Infinity;
  // One git call the library makes for VAT is one count, however many processes it starts.
  if (op === SPAWNS) hidden = total(sites.filter((call) => call.site.startsWith(GIT_LIBRARY) && call.method.startsWith('child_process.')));
  // One document is one count, however many writes a full pipe cut it into.
  return { op, counted: counters.get(op), atLeast: op === OUTPUTS ? Math.min(seen, 1) : seen, atMost: seen + hidden };
}

function readingFinding({ op, counted, atLeast, atMost }: CountReading): string[] {
  if (counted === undefined) return [`${op}: the work dump does not carry it`];
  if (counted >= atLeast && counted <= atMost) return [];
  const made = [String(atLeast)];
  if (atMost === Infinity) made.push('or more');
  else if (atMost !== atLeast) made.push('to', String(atMost));
  return [`${op}: counted ${String(counted)}, but the primitives made ${made.join(' ')} such call(s)`];
}

/** Compare each operation's counter with the calls the primitives made; see the module header. */
export function countReadings(inputs: CountInputs): CountResult {
  const bySite = methodsBySite(inputs.sites);
  const own: CallSite[] = [];
  const unread: CallSite[] = [];
  for (const call of inputs.sites) {
    const { file, line } = placeOf(call);
    if (!PRIMITIVES.test(file)) continue;
    const text = inputs.builtLine(file, line);
    if (nodeCallsIn(text).has(call.method)) own.push(call);
    else if (!isLoading(text, call.method) && !isInner(call.method, text, bySite.get(call.site))) unread.push(call);
  }
  const readings = Object.entries(MEMBERS).map(([op, members]) => readingOf(op, members, own, inputs));
  const unstated = own.filter(({ method }) => !COUNTED.has(method) && !UNCOUNTED.has(method));
  return {
    readings,
    findings: [
      ...readings.flatMap(readingFinding),
      ...unstated.map(({ method, site }) => `${site}: calls ${method}, which attribution.ts gives no counter; add it to MEMBERS`),
      ...unread.map(({ method, site, count }) => `${site}: called ${method} ${String(count)} time(s) in a spelling attribution.ts does not read; call it as ${READ_SPELLINGS}`),
    ],
  };
}

/** The identifier a chain of members starts from. */
function rootOf(node: ts.Expression): ts.Expression {
  return ts.isPropertyAccessExpression(node) ? rootOf(node.expression) : node;
}

const NODE_MODULE = /^(?:node:)?(?:fs|fs\/promises|child_process)$/;
/** The name a primitives file gives each module it calls. */
const OBJECTS: ReadonlyMap<string, string> = new Map([['nodeFs', 'node:fs'], ['nodeChildProcess', 'node:child_process']]);

/** Whether an import of a node module binds its one read name, and otherwise only types. */
function isReadImport({ importClause }: ts.ImportDeclaration, specifier: string): boolean {
  if (importClause?.phaseModifier === ts.SyntaxKind.TypeKeyword) return true;
  const bindings = importClause?.namedBindings;
  const typesOnly = bindings === undefined || (ts.isNamedImports(bindings) && bindings.elements.every((each) => each.isTypeOnly));
  return typesOnly && OBJECTS.get(importClause?.name?.text ?? '') === specifier;
}

/** Why one import of a primitives file hides calls from {@link nodeCallsIn}, or undefined. */
function importFinding(node: ts.ImportDeclaration): string | undefined {
  const specifier = (node.moduleSpecifier as ts.StringLiteral).text;
  if (!NODE_MODULE.test(specifier) || isReadImport(node, specifier)) return undefined;
  return `imports from '${specifier}' something attribution.ts does not follow; import only \`nodeFs\` or \`nodeChildProcess\`, and types`;
}

/** The identifiers under `node` whose use is read: a called member's root, `constants`' owner, an import's name. */
function readNames(node: ts.Node): ts.Node[] {
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) return [rootOf(node.expression)];
  if (ts.isPropertyAccessExpression(node) && node.name.text === 'constants') return [node.expression];
  return ts.isImportClause(node) && node.name !== undefined ? [node.name] : [];
}

/** Each way one primitives file reaches a node module that {@link nodeCallsIn} cannot read. */
function unreadSpellings(file: string, text: string): string[] {
  const nodes = nodesOf(parsed(text, file));
  const read = new Set(nodes.flatMap((node) => readNames(node)));
  const imports = nodes.filter((node) => ts.isImportDeclaration(node)).map((node) => importFinding(node));
  const uses = nodes.filter((node) => ts.isIdentifier(node)).filter((node) => OBJECTS.has(node.text) && !read.has(node))
    .map(({ text: name }) => `uses \`${name}\` other than to call a member of it; call it as ${READ_SPELLINGS}`);
  return [...imports, ...uses].filter((why) => why !== undefined).map((why) => `${file}: ${why}`);
}

/**
 * Where {@link MEMBERS} and the primitives' sources disagree on which node members they call.
 *
 * @param primitives - Every `io/<area>/primitives.ts`, repo-relative path to text
 * @returns One finding per member on one side only, and per call it cannot read; empty when they agree
 */
export function memberFindings(primitives: ReadonlyMap<string, string>): string[] {
  const calls = [...primitives].flatMap(([file, text]) => [...nodeCallsIn(text)].map((member) => ({ file, member })));
  const called = new Set(calls.map(({ member }) => member));
  const known = new Set([...COUNTED, ...UNCOUNTED]);
  return [
    ...[...primitives].flatMap(([file, text]) => unreadSpellings(file, text)),
    ...calls.filter(({ member }) => !known.has(member)).map(({ file, member }) => `${file}: calls ${member}, which attribution.ts gives no counter; add it to MEMBERS`),
    ...[...known].filter((member) => !called.has(member)).map((member) => `attribution.ts: no primitive calls ${member}; delete it from MEMBERS`),
  ].toSorted(compareCodeUnits);
}
