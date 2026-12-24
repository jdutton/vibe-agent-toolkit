/**
 * `tsconfig_invocations`: the TypeScript projects a repository's `package.json` scripts compile.
 * Pure: it reads one `package.json`'s `data__nodes` rows and a git-content membership predicate,
 * never the disk.
 *
 * ## Tokenisation (the guard's), then tsc's command line
 *
 * Each script value is split into commands and words by {@link segmentsOf}: on `&&`, `||`, `;`, `&`,
 * `|`, `|&` and a newline, never inside quotes. A segment compiles when one of its tokens has a
 * basename (the text after the last `/`) in the compiler set (`resources.typescript.compilers`,
 * default {@link DEFAULT_TSCONFIG_COMPILERS}), so `node_modules/.bin/tsc` and `npx tsc` both compile.
 * The arguments after that token are read as tsc reads its command line (`executeCommandLine`):
 *
 * - Option names are case-insensitive (`-P`, `--Project`), with one or two dashes, and no option
 *   takes `=value`: `--project=x` is TS5023, so the segment compiles nothing and has no row.
 * - `-b` or `--build` counts only as the FIRST argument (build mode). Its positionals are projects,
 *   a `.json` one a file and any other a directory; none means `.`. `-b --clean` and `-b -p` produce no row.
 * - Outside build mode `-p`/`--project` (the last wins) names a file or a directory as tsc decides,
 *   by what exists: a path that is git content, or ends in `.json`, is a file, anything else a
 *   directory holding `tsconfig.json`. With source files beside it tsc refuses (TS5042): no row.
 * - Outside build mode, with no `-p`, source files on the command line mean no config is read
 *   (TS5112 if one exists): no row. With none, a bare `tsc` walks UP from the package directory to
 *   the nearest `tsconfig.json` (`findConfigFile`); the row names that file, and when none exists
 *   inside the analysis root the walk may continue above it, which the reader cannot see.
 * - `--version`, `-v`, `--init`, `--help`, `-h`, `-?`, `--all`, `--showConfig` and `--ignoreConfig`
 *   compile no config: no row.
 *
 * ## What the reader cannot know, and says so
 *
 * A segment whose project depends on something the script text does not settle is a
 * `TSCONFIG_INVOKED_UNKNOWN` condition at the `package.json`, with no invocation row and no
 * `TSCONFIG_INVOKED_MISSING`: a `cd`, `pushd` or `popd` earlier in the script, one the shell would
 * confine to a subshell (parentheses, a pipe, `&`) included; a launcher option
 * that changes the working directory (`-C`, `--dir`, `--cwd`, `--prefix`, `-w`, `--workspace`,
 * `--filter`, `-F`); an argument the shell expands (`*`, `?`, `[`, `{`, `$`, a backtick) or a
 * response file (`@args`); a bare `tsc` whose walk finds no `tsconfig.json` inside the root. So is a
 * compiler named where commands are not read: inside a word that holds more than a name
 * (`concurrently "tsc -p a"`, `sh -c 'tsc;eslint'`, `--exec=tsc`, a command substitution), or the text
 * from a here-document, a here-string, a process substitution or a quote that never closes. So a script
 * naming a compiler gives a row or a condition, unless the arguments show that tsc compiles no project;
 * they show it only when they are tsc's own: after a launcher the reader does not know to pass them on
 * (`concurrently "tsc" "node a.js"`), or beside an argument with a blank in it, they do not. After such
 * a launcher a second word naming a compiler (`concurrently -n tsc "tsc -p a"`) leaves the project unsettled too.
 * The condition's `kind` tells the cases apart: `unsettled-project` for a segment that runs a compiler,
 * `unread-command` for one named in text, `printed-text` when that text is an argument of `echo` or
 * `printf` in a script with no pipe, which could hand it to a shell. A name that is part of a longer one (`npm run build:tsc`) names no compiler.
 * Known limits: whether a bare positional is a source file is read from its extension
 * (`.ts`, `.tsx`, `.mts`, `.cts`, `.js`, `.jsx`, `.mjs`, `.cjs`, `.json`), after skipping the value
 * of the common value-taking options; an uncommon option's value that has such an extension is read
 * as a source file. Build-mode option values are read as projects.
 *
 * ## The columns this module defines
 *
 * - `script`: the script's name; a repeated name contributes its last occurrence only (the
 *   unshadowed node, `shadowed = 0`).
 * - `segment`: the 0-based position of the compiling segment among the script's segments, counting
 *   segments that run no compiler and not empty ones (a blank line, a trailing `;`).
 * - `ordinal`: the 0-based position among the projects that segment names (always 0 outside build mode).
 * - `project`: the project as named, normalised and relative to the root; a `..` first segment
 *   leaves the root.
 * - `config`: the tsconfig file, or null when it is not git content or the project leaves the root.
 * - `line`: the line of the script's value in the `package.json`, from its `data__nodes` row.
 *
 * ## Conditions and marks
 *
 * A named file that is not git content is a `TSCONFIG_INVOKED_MISSING` condition and a null `config`
 * (never a refusal); a project the reader cannot determine is a `TSCONFIG_INVOKED_UNKNOWN` condition. A project leaving the root is returned in `outsideRoot`, which the resolve step
 * refuses on (`TSCONFIG_INVOKED_OUTSIDE_ROOT`); it has a null `config` and no missing condition.
 *
 * ## Where the compiler set comes from
 *
 * `resources.typescript.compilers` in the project config; callers pass
 * {@link compilersFromConfig}`(config)`, which falls back to the default.
 */

import { toForwardSlashAnyPlatform } from '@vibe-agent-toolkit/utils';

import type { ProjectConfig } from '../schemas/project-config.js';
import type { DataNodeRow } from '../schemas/projection-data.js';
import {
  DEFAULT_TSCONFIG_COMPILERS,
  type TsconfigConditionRow,
  type TsconfigInvocationRow,
} from '../schemas/projection-tsconfig.js';

import { segmentsOf, type ScriptSegment } from './script-segments.js';
import { leavesRootWithoutTypeScript, normalizedKeepingClimbs } from './synthetic-root.js';

const TSCONFIG = 'tsconfig.json';
/** What makes a word more than a path to a command: text that is not read as commands. */
const HOLDS_MORE = /[\s;&|()<>'"`=\\]/u;
/** What a command name ends at inside such text, a variable's default (`${TSC:-tsc}`) included. */
const NAME_BREAK = /\$\{\w+:?[-+?=]|[\s;&|()<>'"`=\\${}]/u;
/**
 * The words before a compiler that, with options and assignments, leave the arguments after it the compiler's own. After any other
 * (`concurrently tsc "node a.js"`) they may be another command's, so they never show that nothing compiles,
 * nor, when another word names a compiler too (`concurrently -n tsc "tsc -p a"`), which one does.
 */
const PASSES_ARGUMENTS = new Set(['npx', 'bunx', 'npm', 'pnpm', 'yarn', 'bun', 'node', 'exec', 'dlx', 'run', 'x', 'env', 'cross-env', 'time', 'typescript']);
/** The commands that only print their arguments, unless a pipe hands them on. */
const PRINTS = new Set(['echo', 'printf']);

/** What the invocation tokeniser reads for one `package.json`. */
export interface InvocationInput {
  /** The id of the root the file is under */
  readonly root: string;
  /** The `package.json`, relative to the root */
  readonly path: string;
  /** The file's `data__nodes` rows; shadowed nodes and documents after the first are ignored */
  readonly nodes: readonly DataNodeRow[];
  /** The command basenames read as the compiler */
  readonly compilers: readonly string[];
  /** Whether a root-relative path is git content */
  readonly isGitContent: (path: string) => boolean;
}

/** What one `package.json` contributes. */
interface InvocationResult {
  readonly invocations: readonly TsconfigInvocationRow[];
  readonly conditions: readonly TsconfigConditionRow[];
  /** The invocations whose project leaves the root: the step refuses on them */
  readonly outsideRoot: readonly TsconfigInvocationRow[];
}

/** @returns The configured compiler set, or the default when the config names none */
export function compilersFromConfig(config: ProjectConfig | undefined): readonly string[] {
  return config?.resources?.typescript?.compilers ?? DEFAULT_TSCONFIG_COMPILERS;
}

/** @returns `segments` joined and normalised (`.` and `..` resolved), `..` kept when it climbs above the start; `.` for the start itself */
function normalise(parts: readonly string[]): string {
  return normalizedKeepingClimbs(parts) || '.';
}

/** What a compiling segment's arguments come to. */
type Reading =
  | { readonly kind: 'none' }
  | { readonly kind: 'unknown'; readonly why: string }
  | { readonly kind: 'build'; readonly projects: readonly string[] }
  | { readonly kind: 'project'; readonly written: string }
  | { readonly kind: 'walk' };

const NONE: Reading = { kind: 'none' };
/** Options after which tsc compiles no config. */
const NO_COMPILE_OPTIONS = new Set(['version', 'init', 'help', 'h', '?', 'all', 'showconfig', 'ignoreconfig']);
/** The common options that take a value, whose value is not a source file whatever its extension. */
const VALUE_OPTIONS = new Set([
  'outfile', 'outdir', 'rootdir', 'rootdirs', 'declarationdir', 'tsbuildinfofile', 'baseurl', 'target', 't', 'module', 'm', 'lib',
  'types', 'typeroots', 'jsx', 'moduleresolution', 'moduledetection', 'jsxfactory', 'jsxfragmentfactory', 'jsximportsource',
  'newline', 'locale', 'maproot', 'sourceroot', 'watchfile', 'watchdirectory', 'fallbackpolling', 'generatecpuprofile', 'maxnodemodulejsdepth',
]);
/** A source file's extension: what makes a bare argument a file rather than an option's value. */
const SOURCE_FILE = /\.(?:[cm]?[jt]s|[jt]sx|json)$/iu;
/** A token the shell expands, or a response file. */
const SHELL_EXPANDED = /[*?[{$`]|^@/u;
/** A launcher option that changes the working directory the compiler runs in. */
const CHANGES_DIRECTORY = new Set(['-C', '--dir', '--cwd', '--prefix', '-w', '--workspace', '-F', '--filter']);
const DIRECTORY_COMMANDS = new Set(['cd', 'pushd', 'popd']);

/** @returns The option's lower-cased name without its dashes, or undefined for a positional */
function optionName(token: string): string | undefined {
  if (!token.startsWith('-') || token === '-') return undefined;
  return token.slice(token.startsWith('--') ? 2 : 1).toLowerCase();
}

/** What one option does to the reading of a command line. */
type OptionEffect = 'none' | 'project' | 'value' | 'plain' | 'build-position';

/** @returns What `name` does outside or inside build mode */
function optionEffect(name: string, build: boolean): OptionEffect {
  if (name.includes('=') || NO_COMPILE_OPTIONS.has(name)) return 'none';
  if ((name === 'v' && !build) || (name === 'clean' && build)) return 'none';
  if (name === 'b' || name === 'build') return 'build-position';
  if (name === 'p' || name === 'project') return build ? 'none' : 'project';
  return VALUE_OPTIONS.has(name) ? 'value' : 'plain';
}

/** The options and positionals of a command line, or undefined when tsc compiles no config for it. */
function scanArguments(args: readonly string[], build: boolean): { readonly project: string | undefined; readonly positionals: readonly string[] } | undefined {
  let project: string | undefined;
  const positionals: string[] = [];
  for (let index = build ? 1 : 0; index < args.length; index++) {
    const token = args[index] ?? '';
    const name = optionName(token);
    if (name === undefined) {
      positionals.push(token);
      continue;
    }
    const effect = optionEffect(name, build);
    if (effect === 'none' || effect === 'build-position') return undefined;
    if (effect === 'project') {
      if (args[index + 1] === undefined) return undefined;
      project = args[++index];
    } else if (effect === 'value') {
      index++;
    }
  }
  return { project, positionals };
}

/** @returns What tsc does with `tokens` (the tokens after the compiler), as `executeCommandLine` reads them */
function readArguments(args: readonly string[]): Reading {
  if (args.some((token) => SHELL_EXPANDED.test(token))) return { kind: 'unknown', why: 'an argument is expanded by the shell or is a response file' };
  const build = ['b', 'build'].includes(optionName(args[0] ?? '') ?? '');
  const scanned = scanArguments(args, build);
  if (scanned === undefined) return NONE;
  const { project, positionals } = scanned;
  if (build) return { kind: 'build', projects: positionals.length > 0 ? positionals : [''] };
  if (positionals.some((token) => SOURCE_FILE.test(token))) {
    return positionals.some((token) => /\s/u.test(token)) ? { kind: 'unknown', why: 'an argument with a blank in it may be another command' } : NONE;
  }
  return project === undefined ? { kind: 'walk' } : { kind: 'project', written: project };
}

/** One script: its name, command text, whether that holds a lone `|` anywhere, and the line of its value. */
interface Script {
  readonly name: string;
  readonly command: string;
  readonly piped: boolean;
  readonly line: number;
}

/** @returns The package's name and the unshadowed string scripts of its first document, in file order */
function readPackage(nodes: readonly DataNodeRow[]): { readonly name: string | null; readonly scripts: readonly Script[] } {
  const live = nodes.filter((node) => node.doc === 0 && !node.shadowed);
  const rootNode = live.find((node) => node.pointer === '');
  const member = (parent: number | null, key: string): DataNodeRow | undefined =>
    live.find((node) => node.parent === parent && node.key === key);
  const nameNode = rootNode === undefined ? undefined : member(rootNode.ordinal, 'name');
  const scriptsNode = rootNode === undefined ? undefined : member(rootNode.ordinal, 'scripts');
  const scripts = scriptsNode?.type === 'object'
    ? live
      .filter((node) => node.parent === scriptsNode.ordinal && node.type === 'string' && typeof node.value === 'string' && node.key !== null)
      .map((node) => ({ name: node.key ?? '', command: String(node.value), piped: /(?<!\|)\|(?!\|)/u.test(String(node.value)), line: node.line }))
    : [];
  return { name: nameNode?.type === 'string' && typeof nameNode.value === 'string' ? nameNode.value : null, scripts };
}

/** @returns The slash-separated parts of a root-relative or authored path */
function partsOf(text: string): string[] {
  return toForwardSlashAnyPlatform(text).split('/');
}

/** One project a segment names, resolved against the package directory. */
interface Resolved {
  readonly project: string;
  readonly named: string;
  readonly leaves: boolean;
}

/** @returns The normalised project, the file it names, and whether it leaves the root */
function resolveProject(written: string, packageDir: string, isFile: (project: string) => boolean): Resolved {
  const absolute = written.startsWith('/');
  const base = packageDir === '.' ? [] : partsOf(packageDir);
  if (written === '') return { project: normalise([...base, TSCONFIG]), named: normalise([...base, TSCONFIG]), leaves: false };
  const project = normalise(absolute ? ['..'] : [...base, ...partsOf(written)]);
  return { project, named: isFile(project) ? project : directoryConfig(project), leaves: absolute || leavesRootWithoutTypeScript(project) };
}

/** @returns The `tsconfig.json` a project directory holds */
function directoryConfig(project: string): string {
  return normalise([project, TSCONFIG]);
}

/**
 * The config a `-p` project names, as tsc decides by what exists: a project that ends in `.json` or
 * is git content is a file, anything else a directory holding `tsconfig.json` (`.` names the root's).
 * The one rule for a script's `-p` argument and a `resources.typescript.configs` entry alike.
 *
 * @param project - A root-relative project, normalised (`.` for the root)
 * @param isGitContent - Whether a root-relative path is git content
 * @returns The root-relative config path
 */
export function configOfProject(project: string, isGitContent: (path: string) => boolean): string {
  return isProjectFile(project, isGitContent) ? project : directoryConfig(project);
}

/** @returns Whether a `-p` project is a file rather than a directory */
function isProjectFile(project: string, isGitContent: (path: string) => boolean): boolean {
  return project.endsWith('.json') || isGitContent(project);
}

/** @returns The nearest `tsconfig.json` at or above `packageDir` that is git content, as tsc's `findConfigFile` walks */
function nearestConfig(packageDir: string, isGitContent: (path: string) => boolean): string | undefined {
  const parts = packageDir === '.' ? [] : partsOf(packageDir);
  for (let depth = parts.length; depth >= 0; depth--) {
    const candidate = normalise([...parts.slice(0, depth), TSCONFIG]);
    if (isGitContent(candidate)) return candidate;
  }
  return undefined;
}

/** @returns Whether a word is a path to a compiler and nothing more */
function isCompiler(token: string, compilers: readonly string[]): boolean {
  return !HOLDS_MORE.test(token) && compilers.includes(basenameOf(token));
}

/** @returns The compiler token of a segment's tokens, the tokens before it (its launcher) and after it, or undefined when it runs none */
function compilerIn(tokens: readonly string[], compilers: readonly string[]): { readonly compiler: string; readonly launcher: readonly string[]; readonly args: readonly string[] } | undefined {
  const at = tokens.findIndex((token) => isCompiler(token, compilers));
  return at < 0 ? undefined : { compiler: basenameOf(tokens[at] ?? ''), launcher: tokens.slice(0, at), args: tokens.slice(at + 1) };
}

/** @returns The text after the last `/` */
function basenameOf(token: string): string {
  return token.slice(token.lastIndexOf('/') + 1);
}

/** What a package.json's invocations accumulate into. */
interface Sink {
  readonly invocations: TsconfigInvocationRow[];
  readonly conditions: TsconfigConditionRow[];
  readonly outsideRoot: TsconfigInvocationRow[];
  /** How many conditions of each code there are */
  readonly counts: Map<TsconfigConditionRow['code'], number>;
}

/** One package.json's fixed context while its scripts are read. */
interface Context extends InvocationInput {
  readonly packageDir: string;
  readonly name: string | null;
}

/** @returns The token without the parentheses of a subshell at either edge */
function stripParentheses(token: string): string {
  let start = 0;
  let end = token.length;
  while (start < end && token[start] === '(') start++;
  while (end > start && token[end - 1] === ')') end--;
  return token.slice(start, end);
}

/** @returns The tokens of a segment, the edge parentheses of a subshell removed */
function tokensOf(segment: ScriptSegment): string[] {
  return segment.map((word) => stripParentheses(word)).filter((token) => token !== '');
}

/** @returns The compiler a text names */
function compilerNamedIn(text: string, compilers: readonly string[]): string | undefined {
  return text.split(NAME_BREAK).map((name) => basenameOf(name)).find((name) => compilers.includes(name));
}

/** Report the compiler a text names when the text is not read as commands: at most one condition a text. */
function reportUnread(context: Context, script: Script, text: string, where: string, kind: TsconfigConditionRow['kind'], sink: Sink): void {
  const compiler = compilerNamedIn(text, context.compilers);
  if (compiler === undefined) return;
  addCondition(context, sink, 'TSCONFIG_INVOKED_UNKNOWN', `script "${script.name}" names ${compiler} in ${where}, which is not read as commands, so whether it compiles a project is not known`, kind);
}

/** Report the words of a segment that name a compiler without being one that {@link readSegment} reads. */
function reportArguments(context: Context, script: Script, segment: number, tokens: readonly string[], sink: Sink): void {
  const prints = PRINTS.has(tokens[0] ?? '');
  const printed = prints && !script.piped;
  for (const token of tokens.filter((word) => prints || !isCompiler(word, context.compilers))) {
    const kind = printed && !/\$\(|`/u.test(token) ? 'printed-text' : 'unread-command';
    reportUnread(context, script, token, `an argument of segment ${String(segment)}`, kind, sink);
  }
}

/** Add a condition, its `seq` the position among this package.json's conditions of its code. */
function addCondition(context: Context, sink: Sink, code: TsconfigConditionRow['code'], message: string, kind: TsconfigConditionRow['kind'] = null): void {
  const seq = sink.counts.get(code) ?? 0;
  sink.counts.set(code, seq + 1);
  sink.conditions.push({ root: context.root, path: context.path, code, seq, message, kind, reached: null });
}

/** The projects a reading names, as `[written, how to tell a file from a directory]`; undefined when it names none. */
function projectsOfReading(reading: Reading, context: Context): Resolved[] | undefined {
  const { packageDir, isGitContent } = context;
  if (reading.kind === 'build') return reading.projects.map((written) => resolveProject(written, packageDir, (project) => project.endsWith('.json')));
  if (reading.kind === 'project') return [resolveProject(reading.written, packageDir, (project) => isProjectFile(project, isGitContent))];
  if (reading.kind === 'walk') {
    const found = nearestConfig(packageDir, isGitContent);
    return found === undefined ? undefined : [{ project: found, named: found, leaves: false }];
  }
  return undefined;
}

/** @returns Why the working directory is not the package's, or undefined when it is */
function directoryChanged(launcher: readonly string[], directoryKnown: boolean): string | undefined {
  if (directoryKnown && !launcher.some((token) => CHANGES_DIRECTORY.has(token.split('=')[0] ?? ''))) return undefined;
  return 'the working directory it runs in is changed by the script (`cd`) or its launcher, so a relative project cannot be resolved';
}

/** @returns Whether a word before a compiler (`npx`, `-y`, `CI=1`, `typescript@5`) leaves the arguments after it the compiler's own */
function passesArguments(token: string): boolean {
  return token.startsWith('-') || token.includes('=') || PASSES_ARGUMENTS.has(basenameOf(token).split('@')[0] ?? '');
}

/**
 * @returns The word that says a compiler's arguments may not be its own: a launcher not known to pass
 *   them on, when they compile nothing or another word names a compiler; or a compiler among arguments that compile nothing
 */
function otherCommand({ launcher, args }: { readonly launcher: readonly string[]; readonly args: readonly string[] }, none: boolean, compilers: readonly string[]): string | undefined {
  const named = [...launcher, ...args].find((token) => compilerNamedIn(token, compilers) !== undefined);
  if (!none && named === undefined) return undefined;
  return launcher.find((token) => !passesArguments(token)) ?? (none ? named : undefined);
}

/** @returns Why the arguments do not settle the project, or undefined when they do; `other` is a word they may belong to */
function whyUnknown(reading: Reading, other: string | undefined): string | undefined {
  if (reading.kind === 'unknown') return reading.why;
  return other === undefined ? undefined : `the arguments after it may belong to '${other}' or to another command it runs`;
}

/** Read one compiling segment's projects into the sink; `directoryKnown` is false after a `cd`. */
function readSegment(context: Context, script: Script, segment: number, tokens: readonly string[], directoryKnown: boolean, sink: Sink): void {
  const found = compilerIn(tokens, context.compilers);
  if (found === undefined) return;
  const reading = readArguments(found.args);
  const other = otherCommand(found, reading.kind === 'none', context.compilers);
  if (reading.kind === 'none' && other === undefined) return;
  const unknown = whyUnknown(reading, other) ?? directoryChanged(found.launcher, directoryKnown);
  const resolved = unknown === undefined ? projectsOfReading(reading, context) : undefined;
  if (unknown !== undefined || resolved === undefined) {
    const why = unknown ?? `no tsconfig.json exists at or above '${context.packageDir}' inside the analysis root, where its walk upward may continue`;
    addCondition(context, sink, 'TSCONFIG_INVOKED_UNKNOWN', `script "${script.name}" runs ${found.compiler} in segment ${String(segment)}, and ${why}`, 'unsettled-project');
    return;
  }
  for (const [ordinal, { project, named, leaves }] of resolved.entries()) {
    const config = leaves || !context.isGitContent(named) ? null : named;
    const row: TsconfigInvocationRow = {
      root: context.root, path: context.path, script: script.name, segment, ordinal,
      package: context.name, packageDir: context.packageDir,
      compiler: found.compiler, project, config, buildMode: reading.kind === 'build', line: script.line,
    };
    sink.invocations.push(row);
    if (leaves) sink.outsideRoot.push(row);
    else if (config === null) addCondition(context, sink, 'TSCONFIG_INVOKED_MISSING', `script "${script.name}" names ${named}, which is not git content`);
  }
}

/**
 * @param input - One `package.json`'s rows, the compiler set and git membership
 * @returns Its invocation rows, `TSCONFIG_INVOKED_MISSING` conditions and outside-root marks
 */
export function invocationsOf(input: InvocationInput): InvocationResult {
  const slash = input.path.lastIndexOf('/');
  const { name, scripts } = readPackage(input.nodes);
  const context: Context = { ...input, packageDir: slash < 0 ? '.' : input.path.slice(0, slash), name };
  const sink: Sink = { invocations: [], conditions: [], outsideRoot: [], counts: new Map() };
  for (const script of scripts) {
    let directoryKnown = true;
    const { segments, unread } = segmentsOf(script.command);
    for (const [segment, words] of segments.entries()) {
      const tokens = tokensOf(words);
      if (!PRINTS.has(tokens[0] ?? '')) readSegment(context, script, segment, tokens, directoryKnown, sink);
      reportArguments(context, script, segment, tokens, sink);
      if (DIRECTORY_COMMANDS.has(tokens[0] ?? '')) directoryKnown = false;
    }
    reportUnread(context, script, unread, 'or after a here-document, a process substitution or a quote that never closes', 'unread-command', sink);
  }
  return sink;
}
