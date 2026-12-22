/**
 * What the lab's io counter saw a real command do, held against the source scan and VAT's own
 * `io.*` counters. Pure, over the call sites of merged dumps: `test/system/io-lab-attribution.system.test.ts`
 * runs the commands.
 *
 * - {@link directIo}: a call from a VAT file outside the primitives needs an entry for the module
 *   it calls. Without one the scan has a blind spot.
 * - {@link countReadings}: per operation, the calls the primitives made equal what they counted.
 * - {@link memberFindings}: {@link MEMBERS} names every node member the primitives call.
 *
 * The counter files a call under the first frame outside Node, so two kinds of row are not the
 * line's own call: what Node's loader reads at a line that loads a module, and what a node function
 * calls inside itself (`readFileSync` opens, reads and closes). The built line tells them apart: it
 * does not name the function.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';

import { labelOf, type PermanentEntry, type TemporaryEntries } from './entries.js';

/** Calls to one node function from one place in the built code. */
export interface CallSite {
  /** `<file>:<line>`, repo-relative with forward slashes; `node_modules/...` for a library. */
  readonly site: string;
  /** As the counter spells it: `fs.promises.lstat`, `child_process.spawn`. */
  readonly method: string;
  readonly count: number;
}

/** The text of one line (1-based) of a built file. */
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
  /** One per call from a file with no entry for it; empty when there is none. */
  readonly findings: readonly string[];
  /** Library calls and module loading: listed, never judged. */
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
/** A member called on a primitives file's `node:fs` or `node:child_process` object. */
const NODE_CALL = /\b(nodeFs|nodeChildProcess)\.([\w.]+)\(/g;

const SPAWNS = 'io.process.spawns';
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
  'io.fs.access': ['fs.existsSync'],
  'io.fs.open': ['fs.openSync', HANDLE_OPENER],
  'io.fs.reads': ['fs.readFileSync', 'fs.readSync'],
  'io.fs.writes': ['fs.writeFileSync', 'fs.promises.writeFile'],
  'io.fs.mkdir': ['fs.mkdirSync', 'fs.promises.mkdir', 'fs.promises.mkdtemp'],
  'io.fs.remove': ['fs.rmSync', 'fs.promises.rm', 'fs.promises.rmdir', 'fs.promises.unlink'],
  'io.fs.rename': ['fs.promises.rename'],
  'io.fs.symlink': ['fs.symlinkSync', 'fs.promises.symlink'],
  'io.fs.chmod': ['fs.promises.chmod'],
  [SPAWNS]: ['child_process.spawn', 'child_process.spawnSync'],
};

/** Closing a file is uncounted by design (`io/fs/primitives.ts`). */
const UNCOUNTED: ReadonlySet<string> = new Set(['fs.closeSync']);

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

/** Whether `text` loads a module and does not itself call `method`: the call is Node's loader's. */
function isLoading(text: string, method: string): boolean {
  const name = method.slice(method.lastIndexOf('.') + 1);
  return LOADS_A_MODULE.test(text) && !text.split('(').some((before) => before.split(/\W/).at(-1) === name);
}

/** Whether one of `source`'s entries, of either list, is a use of `module`. */
function hasEntry(source: string, module: string, { temporary, permanent }: DirectIoInputs): boolean {
  const labels = [...(temporary[source] ?? []), ...permanent.filter((entry) => entry.file === source).map(labelOf)];
  return labels.some((label) => label.startsWith(`builtin ${module}#`) || label.startsWith(`builtin ${module}/`));
}

function total(sites: readonly CallSite[]): number {
  return sites.reduce((sum, { count }) => sum + count, 0);
}

/** Judge every call made outside the primitives; see the module header. */
export function directIo(inputs: DirectIoInputs): DirectIo {
  const findings: string[] = [];
  const notCompared: CallSite[] = [];
  for (const call of inputs.sites) {
    const { method, site, count } = call;
    const { file, line } = placeOf(call);
    if (PRIMITIVES.test(file)) continue;
    if (site.startsWith(LIBRARY) || isLoading(inputs.builtLine(file, line), method)) {
      notCompared.push(call);
      continue;
    }
    const source = sourceOf(file);
    const module = method.startsWith('child_process.') ? 'node:child_process' : 'node:fs';
    if (hasEntry(source, module, inputs)) continue;
    findings.push(`${source}: called ${method} ${String(count)} time(s) at ${site} and has no ${module} entry; the scan does not see how, so fix the scan, or do it through @vibe-agent-toolkit/utils/io`);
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
  return { op, counted: counters.get(op), atLeast: seen, atMost: seen + hidden };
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
  const own = inputs.sites.filter((call) => {
    const { file, line } = placeOf(call);
    return PRIMITIVES.test(file) && nodeCallsIn(inputs.builtLine(file, line)).has(call.method);
  });
  const readings = Object.entries(MEMBERS).map(([op, members]) => readingOf(op, members, own, inputs));
  const unstated = own.filter(({ method }) => !COUNTED.has(method) && !UNCOUNTED.has(method));
  return {
    readings,
    findings: [
      ...readings.flatMap(readingFinding),
      ...unstated.map(({ method, site }) => `${site}: calls ${method}, which attribution.ts gives no counter; add it to MEMBERS`),
    ],
  };
}

/**
 * Where {@link MEMBERS} and the primitives' sources disagree on which node members they call.
 *
 * @param primitives - Every `io/<area>/primitives.ts`, repo-relative path to text
 * @returns One finding per member on one side only; empty when they agree
 */
export function memberFindings(primitives: ReadonlyMap<string, string>): string[] {
  const calls = [...primitives].flatMap(([file, text]) => [...nodeCallsIn(text)].map((member) => ({ file, member })));
  const called = new Set(calls.map(({ member }) => member));
  const known = new Set([...COUNTED, ...UNCOUNTED]);
  return [
    ...calls.filter(({ member }) => !known.has(member)).map(({ file, member }) => `${file}: calls ${member}, which attribution.ts gives no counter; add it to MEMBERS`),
    ...[...known].filter((member) => !called.has(member)).map((member) => `attribution.ts: no primitive calls ${member}; delete it from MEMBERS`),
  ].toSorted(compareCodeUnits);
}
