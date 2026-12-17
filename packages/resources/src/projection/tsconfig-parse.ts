/**
 * The tsconfig parse: a parse-pool job kind that runs TypeScript's own config parser over one
 * analysis root's demanded configs, in the parse worker, and answers plain data.
 *
 * ## Why in the worker
 *
 * TypeScript's JSON reader recurses, and a config rebuilt from `jsonc` rows may nest as deep as
 * `outputDepth`, which overflows the main thread's stack. So `parseJsonText`,
 * `parseJsonSourceFileConfigFileContent` and `matchFiles` run only here, under the worker's limits.
 * This module is the worker's tsconfig importer of `vendored-typescript.ts` (the `ts` extractor and the
 * main thread's resolve step are the others), and `parser-loader.ts` is the one importer of this module (`parser-import-boundary.test.ts`, both ways). The main-thread step
 * (`tsconfig-step.ts`) imports its types only.
 *
 * ## The handle
 *
 * Each demanded config is a subject (`tsconfig-subject.ts`). The job makes one recording handle per
 * subject over the root's tree (`root-answers.ts`) and runs the subject through it: every question the
 * subject asks, and the answer it was told, is recorded (`@vibe-agent-toolkit/utils/recorded-calls`), so
 * the same record serves a computed answer and validates a stored one. TypeScript sees the synthetic root
 * (`synthetic-root.ts`), never the real one: the job holds no real path.
 *
 * ## The host
 *
 * It answers from the root's git-content listing and its workspace link table alone: a file exists
 * when it is listed; a directory exists when a listed file lies beneath it; a directory's entries
 * are its listed files and the directories holding them. It never calls `readdir` or `stat`, so
 * nothing gitignored exists, and the only `node_modules` paths are the links an isolated install of
 * the root's workspace presents (`workspace-links.ts`): `<D>/node_modules/<name>` where the manifest
 * in `D` declares the member `<name>`. A path through a link is answered as the member's own path
 * (`fileExists`, `readFile`, a directory's entries), `<D>/node_modules` and `<D>/node_modules/@scope`
 * list the links' directories, and `realpath` maps through the link; anything else is the identity
 * (a tracked symlink is one listed name). A path below a link that itself names `node_modules` is
 * not a link. `readFile` answers a HELD text (JSON rebuilt from the path's `jsonc` rows); a listed
 * path whose text is not held is recorded as a request, under the member's path, and answered
 * `undefined`. A job that recorded a request answers the requests instead of results: the step
 * reads them and dispatches the next wave.
 *
 * ## What it answers, and what it never does
 *
 * Every path it answers is canonical: a path through a link is answered, and recorded as asked, as
 * the member's git-content path, never a `node_modules` spelling.
 *
 * Per config, a `TsconfigDocument`: `options` (`configFile` reduced to `{ fileName }`, every path option root-relative),
 * root-relative `fileNames` (git content only), `projectReferences`, the `extends` chain in
 * TypeScript's order, the error codes and categories, every path outside the root the host was asked
 * about with its call and phase (`chain` while the config and its bases resolve, `inputs` while its files are
 * walked), the literal `files`/`include` entries that name a path outside git content, and the output map. It never
 * answers a diagnostic's message text: nothing reads it, and an outside-root path is classified from
 * the recorded paths alone (a root-relative form that begins with a `..` segment).
 *
 * ## Limits
 *
 * Each text TypeScript is handed is first held to the document limits, as a data file is:
 * `inputBytes`, and depth through the data instance's nesting pre-scan (`gateJsonDepth`). A breach
 * answers the job `defective` with the data instance's code. The output is NOT held to the fixed
 * `outputRows`/`outputBytes` caps: every config's `fileNames` is a subset of the listing, so the
 * job's output is bounded by the listing's size times the config count, by construction: the
 * `fileNames` filter in the subject keeps only entries the listing holds.
 */

import { Buffer } from 'node:buffer';

import { createCallRecorder, encodeCalls, type CallAnswers, type CallAnswer, type CallRecorder } from '@vibe-agent-toolkit/utils/recorded-calls';
import { ROOT_DEPENDENCE_ORDER } from '@vibe-agent-toolkit/utils/reduce-outcomes';
import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';

import { inputBytesBreach, type OutputLimitName, type ParseLimits } from '../parse-limits.js';
import type { RootDependence } from '../schemas/reduce-outcomes.js';
import type { TsconfigDocument } from '../schemas/stored-reduce.js';
import { tsFacadeOver, type TsFacade } from '../ts-facade.js';
import type ts from '../vendor/typescript.cjs';
import { loadVendoredTypeScript, vendoredTypeScriptVersion } from '../vendored-typescript.js';

import { gateJsonDepth } from './data-extractor.js';
import { rootTreeOf, type RootFacts, type RootTree } from './root-answers.js';
import type { StoredDocument, SubjectCounts, TsconfigCall, TsconfigHandle, TsconfigSubjectHost } from './subject-handle.js';
import { SYNTHETIC_ROOT, syntheticPathsOf, type SyntheticPaths } from './synthetic-root.js';
import { parseTsconfigSubject, tsconfigLimitsText } from './tsconfig-subject.js';

/** The limits a job holds each text to. */
export type TsconfigTextLimits = Pick<ParseLimits, 'inputBytes' | OutputLimitName>;

/**
 * One tsconfig job: one analysis root's demanded configs and what the root's tree answers from. It holds
 * no real path: the worker never sees the root.
 */
export interface TsconfigJobInput {
  /** The root's tree: git content, workspace links and the recorded case rule. */
  readonly facts: RootFacts;
  /** Root-relative paths of the demanded configs, answered in this order. */
  readonly subjects: readonly string[];
  /** Root-relative path (listed spelling) to the JSON text rebuilt from that path's `jsonc` rows (shadowed nodes included: TypeScript reads every occurrence of a repeated key). */
  readonly texts: Readonly<Record<string, string>>;
  /** Root-relative path to the identity of that text's rows (its row-set id text): the recorded `text` answer. */
  readonly textIds: Readonly<Record<string, string>>;
  /** The document limits each text is held to: the recorded `limits` answer. The caller names them (the step passes the run's), so validating a stored config and computing one read one value. */
  readonly limits: TsconfigTextLimits;
}

/** Which part of a config's parse asked the host: resolving the config and its bases, or walking its files. */
type TsconfigPhase = 'chain' | 'inputs';

/** The host call that asked about a path; `files` is a literal `files` entry, which TypeScript never asks about. */
type TsconfigHostCall = 'fileExists' | 'directoryExists' | 'getFileSystemEntries' | 'readFile' | 'realpath' | 'files';

/** A path outside the root the host was asked about, root-relative (`..`-prefixed, or rooted for another root). */
export interface TsconfigAskedPath {
  readonly path: string;
  readonly call: TsconfigHostCall;
  readonly phase: TsconfigPhase;
}

/** One of `parsed.errors`: its code and `ts.DiagnosticCategory`, never its message text. */
export interface TsconfigDiagnostic {
  readonly code: number;
  readonly category: number;
}

/** A literal entry naming a path outside git content, filtered from the members. */
export interface TsconfigReachOutsideGit {
  readonly kind: 'files-entry' | 'include-entry';
  /** The entry as written (before `${configDir}` substitution). */
  readonly entry: string;
  /** The path it names, root-relative. */
  readonly path: string;
}

/** One `references` entry, its path root-relative. */
export interface TsconfigProjectReference {
  readonly path: string;
  readonly originalPath: string;
  readonly circular: boolean;
}

/** The compiler options of one parsed config: path options root-relative, `configFile` reduced. */
export type TsconfigOptions = Omit<ts.CompilerOptions, 'configFile'> & { readonly configFile?: { readonly fileName: string } };

/** A held text past a document limit: defective with the data instance's code. */
export interface TsconfigTextDefect {
  readonly path: string;
  readonly code: 'PARSE_LIMIT_EXCEEDED' | 'DATA_PARSE_ERROR';
  readonly limit?: 'inputBytes' | OutputLimitName;
  readonly found?: number;
}

/** One subject, computed: its document and the record that validates it, with what it counted. */
export interface TsconfigSubjectAnswer {
  readonly subject: string;
  readonly document: StoredDocument<TsconfigDocument>;
  /** The subject's recorded calls, encoded (`encodeCalls`). */
  readonly calls: string;
  readonly rootDependent: readonly RootDependence[];
  readonly counts: SubjectCounts;
  /** The `references` paths of the document that leave the root, decided here by TypeScript's own rule so the main thread needs none. */
  readonly leavingReferences: readonly string[];
}

/**
 * What one job answers: a text past a limit (final), else the held-text misses to read for the next wave,
 * else every demanded config computed. It carries no TypeScript version: `vendoredTypeScriptVersion()` is the one source.
 */
export type TsconfigJobAnswer =
  | { readonly outcome: 'defective'; readonly defect: TsconfigTextDefect }
  | { readonly outcome: 'requests'; readonly texts: readonly string[] }
  | { readonly outcome: 'parsed'; readonly subjects: readonly TsconfigSubjectAnswer[] };

/** The job, with TypeScript loaded. */
export type TsconfigParse = (input: TsconfigJobInput) => TsconfigJobAnswer;

/**
 * Load the vendored TypeScript and return the job bound to it. Refuses rather than guesses when an
 * internal the job needs is missing.
 *
 * @returns The job
 * @throws {ParserUnavailableError} If TypeScript cannot be loaded, or lacks an admitted member
 */
export async function loadTsconfigParse(): Promise<TsconfigParse> {
  const typescript = await loadVendoredTypeScript();
  const facade = tsFacadeOver(typescript);
  return (input) => parseTsconfigs(facade, input);
}

/**
 * Compute one root's demanded configs: the job, in-process. The worker calls it through
 * {@link loadTsconfigParse}; a unit test calls it directly with the facade over the loaded TypeScript.
 *
 * @param typescript - The facade
 * @param input - The root's tree, the demanded configs, the held texts and their identities, the limits
 * @returns The answer
 */
export function parseTsconfigs(typescript: TsFacade, input: TsconfigJobInput): TsconfigJobAnswer {
  const tree = rootTreeOf(input.facts);
  const paths = syntheticPathsOf(typescript.internals, input.facts.foldsCase);
  const texts = new HeldTexts(input);
  const answers = input.subjects.map((subject) => computeSubject(typescript, tree, paths, texts, input, subject));
  const [defect] = texts.defects;
  if (defect !== undefined) return { outcome: 'defective', defect };
  if (texts.requests.size > 0) return { outcome: 'requests', texts: [...texts.requests].sort(compareCodeUnits) };
  return { outcome: 'parsed', subjects: answers.filter((answer) => answer !== undefined) };
}

/** What the recorder is told, beside the tree's own answers. */
function answersOf(tree: RootTree, input: TsconfigJobInput): CallAnswers<TsconfigCall> {
  return {
    ...tree.answers,
    text: (question) => input.textIds[question] ?? null,
    limits: () => tsconfigLimitsText(input.limits),
    tsVersion: () => vendoredTypeScriptVersion(),
  };
}

/** One subject, through its own handle. */
function computeSubject(typescript: TsFacade, tree: RootTree, paths: SyntheticPaths, texts: HeldTexts, input: TsconfigJobInput, subject: string): TsconfigSubjectAnswer | undefined {
  const recorder = createCallRecorder<TsconfigCall>(answersOf(tree, input));
  const reasons = new Set<RootDependence>();
  const handle = handleOf({ typescript, tree, paths, texts, recorder, subject, dependsOn: (reason) => reasons.add(reason) });
  const { document, counts } = parseTsconfigSubject(handle);
  if (texts.unavailable(subject)) return undefined;
  const stored = { document, text: JSON.stringify(document) };
  return {
    subject,
    document: stored,
    calls: encodeCalls(recorder.calls()),
    rootDependent: ROOT_DEPENDENCE_ORDER.filter((reason) => reasons.has(reason)),
    counts,
    leavingReferences: document.projectReferences.map((reference) => reference.path).filter((path) => paths.leavesRoot(path)),
  };
}

/** What a handle is made of. */
interface HandleParts {
  readonly typescript: TsFacade;
  readonly tree: RootTree;
  readonly paths: SyntheticPaths;
  readonly texts: HeldTexts;
  readonly recorder: CallRecorder<TsconfigCall>;
  readonly subject: string;
  readonly dependsOn: (reason: RootDependence) => void;
}

/** @returns The text the recorder was told, as a string or null */
function asked(recorder: CallRecorder<TsconfigCall>, kind: TsconfigCall, question: string): string | boolean | null {
  const answer: CallAnswer = recorder.ask(kind, question);
  return answer;
}

/** The job's held texts: each gated once, the misses and the defects collected across every subject. */
class HeldTexts {
  readonly requests = new Set<string>();
  readonly defects: TsconfigTextDefect[] = [];
  readonly #input: TsconfigJobInput;
  readonly #gated = new Map<string, string | undefined>();
  readonly #unavailable = new Set<string>();

  constructor(input: TsconfigJobInput) {
    this.#input = input;
  }

  /** @returns Whether a subject's own text was a miss or a defect: the job answers requests or the defect instead of its document */
  unavailable(subject: string): boolean {
    return this.#unavailable.has(subject);
  }

  /**
   * A held text, gated; a listed path not held is requested.
   *
   * @param key - The root-relative listed spelling
   * @param identity - The text's recorded identity, or null when it is not held
   * @param subject - The subject asking, marked unavailable when it is its own text
   * @returns The text TypeScript reads, or undefined for a miss or a defect
   */
  read(key: string, identity: string | boolean | null, subject: string): string | undefined {
    if (this.#gated.has(key)) return this.#gated.get(key);
    const text = identity === null ? undefined : this.#input.texts[key];
    if (text === undefined) {
      this.requests.add(key);
      if (key === subject) this.#unavailable.add(subject);
      return undefined;
    }
    const gated = this.#gate(key, text);
    if (gated === undefined && key === subject) this.#unavailable.add(subject);
    this.#gated.set(key, gated);
    return gated;
  }

  #gate(path: string, text: string): string | undefined {
    const limits = this.#input.limits;
    const bytes = Buffer.byteLength(text, 'utf8');
    if (inputBytesBreach(bytes, limits.inputBytes) !== undefined) {
      this.defects.push({ path, code: 'PARSE_LIMIT_EXCEEDED', limit: 'inputBytes', found: bytes });
      return undefined;
    }
    const gate = gateJsonDepth(text, limits);
    if (gate.outcome === 'depth') return text;
    this.defects.push(gate.outcome === 'breach'
      ? { path, code: 'PARSE_LIMIT_EXCEEDED', limit: gate.limit, found: gate.found }
      : { path, code: gate.code });
    return undefined;
  }
}

/** Joins an asked path's key parts: NUL, which no path holds. */
const KEY_SEPARATOR = String.fromCodePoint(0);

/**
 * The recording handle of one subject.
 *
 * @param parts - The tree, the path rules, the texts, the recorder and the subject
 * @returns The handle
 */
function handleOf(parts: HandleParts): TsconfigHandle {
  const { typescript, tree, paths, texts, recorder, subject } = parts;
  // Recorded once when the handle is made: TypeScript reads the case rule as a property, which no call sees.
  const foldsCase = asked(recorder, 'caseRule', '') === true;
  asked(recorder, 'limits', '');
  asked(recorder, 'tsVersion', '');
  const outside = new Map<string, TsconfigAskedPath>();
  let phase: TsconfigPhase = 'chain';
  const noteOutside = (path: string, call: TsconfigHostCall): void => {
    recorder.outside();
    const relative = paths.isRooted(path) ? paths.relative(path) : path;
    const key = [phase, call, relative].join(KEY_SEPARATOR);
    if (!outside.has(key)) outside.set(key, { path: relative, call, phase });
  };
  const realpath = (path: string): string => {
    const inside = paths.inside(path);
    if (inside === undefined) {
      noteOutside(path, 'realpath');
      return path;
    }
    return paths.synthetic(String(asked(recorder, 'realpath', inside)));
  };
  const contentPath = (relative: string): string | undefined => {
    if (paths.leavesRoot(relative)) {
      recorder.outside();
      return undefined;
    }
    const listed = asked(recorder, 'contentPath', relative);
    return typeof listed === 'string' ? listed : undefined;
  };
  const configText = (path: string): string | undefined => {
    const listed = contentPath(path);
    if (listed === undefined && path !== subject) return undefined;
    const key = listed ?? path;
    return texts.read(key, asked(recorder, 'text', key), subject);
  };
  const host: TsconfigSubjectHost = {
    useCaseSensitiveFileNames: !foldsCase,
    fileExists(path) {
      const inside = paths.inside(path);
      if (inside === undefined) return noteOutsideAnswer(noteOutside, path, 'fileExists', false);
      return asked(recorder, 'fileExists', inside) === true;
    },
    directoryExists(path) {
      const inside = paths.inside(path);
      if (inside === undefined) return noteOutsideAnswer(noteOutside, path, 'directoryExists', false);
      return asked(recorder, 'directoryExists', inside) === true;
    },
    readFile(path) {
      const inside = paths.inside(path);
      if (inside === undefined) {
        noteOutside(path, 'readFile');
        return undefined;
      }
      return configText(inside);
    },
    realpath,
    readDirectory(rootDir, extensions, excludes, includes, depth) {
      phase = 'inputs';
      try {
        return typescript.internals.matchFiles(
          rootDir, extensions, excludes, includes, !foldsCase, SYNTHETIC_ROOT, depth,
          (path) => {
            const inside = paths.inside(path);
            if (inside === undefined) {
              noteOutside(path, 'getFileSystemEntries');
              return { files: [], directories: [] };
            }
            asked(recorder, 'entries', inside);
            return tree.entriesOf(inside);
          },
          realpath,
        );
      } finally {
        phase = 'chain';
      }
    },
  };
  return {
    subject,
    ts: typescript,
    dependsOnRoot: parts.dependsOn,
    host,
    configText,
    listed: (path) => {
      if (contentPath(path) !== undefined) return true;
      return !paths.leavesRoot(path) && asked(recorder, 'directoryExists', path) === true;
    },
    contentPath,
    askedOutside: () => [...outside.values()],
  };
}

/** Record an outside ask and answer it. */
function noteOutsideAnswer(note: (path: string, call: TsconfigHostCall) => void, path: string, call: TsconfigHostCall, answer: boolean): boolean {
  note(path, call);
  return answer;
}
