/**
 * The one loader and compiler for config-supplied JSON Schemas and every file
 * their `$ref`s reach.
 *
 * Every place VAT reads a schema an adopter names (a collection's
 * `frontmatterSchema`, the CLI's `--frontmatter-schema`, the packager's
 * frontmatter rewriter, and `vat doctor`) goes through {@link loadSchema}, and
 * a schema held in memory through {@link compileSchema}. Loading and compiling
 * are one step, so nothing can load a closure under one set of options and
 * compile it under another. A collection's options come from
 * {@link collectionCompileOptions}, the one place their defaults live.
 *
 * ## Which files load: every `$ref` a loaded file holds
 *
 * Each file is mapped once, from its parsed schema and its real path alone:
 * every `$ref` (and `$dynamicRef`, `$recursiveRef`) it holds, with the base in
 * effect where it is written, and every key its nested `$id`s give a schema
 * inside it. The walk reads every keyword but instance data (`const`, `enum`,
 * `default`, `examples`), so a schema under an unknown keyword counts. It reaches
 * further than Ajv's own `$id` walk, which skips `prefixItems` and arrays under
 * an unknown keyword (and reads an object under `examples`): a key the walk finds
 * there still takes part in the one-owner check, and a `$ref` to one Ajv never
 * registered is refused, saying so. Starting from the root, every `$ref` to another
 * file is located and that file loaded, until no file adds one. A `$ref` that
 * names no file is refused wherever it sits, used by the root or not.
 *
 * Only then are the keys checked, the files handed to Ajv, and the root
 * compiled, once. Nothing depends on the order keys are written in.
 *
 * ## Where a file is found: one rule
 *
 * A `$ref` to another file is found from the REAL folder of the file that wrote
 * it, by the `$ref`'s own text (its fragment dropped, percent-decoded): first as
 * a path relative to that folder, then as an npm bare specifier through
 * `resolveAssetReference` from that folder (honouring the package's
 * `exports`). Nothing else locates a file: an `$id` (top-level or nested,
 * relative or absolute) names a schema, never a place on disk, and VAT never
 * fetches. A `$ref` written as an absolute URI resolves only to a key some file
 * of the closure holds (a file a path reached, or an `$id` one declares) or to
 * a dialect meta-schema Ajv holds; otherwise it is refused. A relative `$ref`
 * whose path names no file resolves only to a key an `$id` in the closure
 * declares.
 *
 * ## One key, one file
 *
 * Every file is handed to Ajv first under the `file:` URL of its real path;
 * every other key a `$ref` reached it by (a bare specifier's spelling, another
 * case, a URI under an `https:` `$id`) is an alias of that one entry. A
 * top-level `$id` that is relative is resolved against that real URL before
 * Ajv sees it (as JSON Schema resolves it against the retrieval URI), so two
 * files in different folders with relative `$id`s never resolve their `$ref`s
 * to one key. With every file loaded, the key table is built: two files never
 * share a key, nor does a file share one with a schema a nested `$id` names in
 * another; a `$ref` whose key is held by anything other than the whole file the
 * rule above finds is refused too. Each refusal names both.
 *
 * The root specifier is config's: it resolves through `resolveAssetReference`
 * (bare specifier first), as every config-supplied file reference does.
 *
 * A reference whose text is a network or device path (`//host/share`, `\\?\...`,
 * `\\.\...`) is refused on every platform, before anything is resolved: Windows
 * would open an SMB session to that host and offer the operator's credentials.
 * A bare specifier Node resolves onto a share is refused unread. Every file is
 * located through the guarded link-following seam (`realpathNativeSync`), which
 * reads each link's text before the kernel follows it, so a link to a network
 * path is refused too.
 *
 * A closure that does not compile names the file that holds the fault: each
 * file is compiled alone from its top, its references dropped, then each schema
 * a reference enters a file at (by JSON Pointer or nested `$id`), and the first
 * that fails is named.
 *
 * Every message is built with each path relative to the base directory when it
 * is under it, else as `.../<basename>` (`schema-message-paths.ts`), before the
 * error is constructed, so neither its message nor its stack carries the home
 * directory. The reference text the adopter wrote is shown as written.
 *
 * Synchronous on purpose: schema files are few and small, and `vat doctor` and
 * the packager are synchronous.
 *
 * ## The set digest
 *
 * A compiled closure carries {@link CompiledSchema.schemaSetDigest}: the compile
 * options; for every file read, its location relative to the root's real folder
 * and the digest of the text read ({@link SchemaFile.bytesDigest}); and for every
 * `$ref` located by path, the referrer, the ref text and the file it reached. A
 * stored verdict is keyed by it, so an edit to any file of the closure misses, as
 * does a `$ref` that now reaches another file (a link retargeted, a package's
 * `exports` remapped), and a schema folder moved whole, or a root named by another
 * spelling, does not.
 * Each file read is counted (`schema.files.read`).
 */

import { createHash } from 'node:crypto';
import { basename, dirname, extname } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { compareCodeUnits, countWork, fsFaultOf, isUnresolvableLinkError, isVatError, safePath, toForwardSlash, VatError } from '@vibe-agent-toolkit/utils';
import { homeDirectory, readTextContentSync, isLinkChainRefusedError, realpathNativeSync, untrustedTextRefusal, ASSET_REFERENCE_UNREADABLE_CODE, resolveAssetReference, ASSET_REFERENCE_UNRESOLVED_CODE } from '@vibe-agent-toolkit/utils/io';
import { parse as parseYaml } from '@vibe-agent-toolkit/utils/yaml';
import { Ajv, type Options as AjvOptions, type ValidateFunction } from 'ajv';

import { createAjvWithUriFormats } from './ajv-factory.js';
import { ajvKey, normalizeId, resolveRef, type UriResolver } from './ajv-keys.js';
import { quotableParserError } from './parser-error.js';
import { type ResolvedPlace, resolvePlace } from './projection/identity.js';
import { decideFile, isWithheld, wayOffCredentialsList } from './projection/router.js';
import { sanitizePaths, showPath } from './schema-message-paths.js';
import { makeSchemaPermissive } from './schema-permissive.js';
import type { CollectionValidation, ValidationMode } from './schemas/project-config.js';
import { decodeJsonPointerSegment, encodeJsonPointerSegment } from './utils.js';

/** A JSON Schema: an object, or (from draft-06) `true` or `false`. */
type SchemaBody = object | boolean;

/** Why a schema, or a file in its `$ref` closure, did not load. */
export type SchemaLoadFailure =
  /** The reference names nothing: no file there, no package, or an absolute URI no loaded schema is. */
  | 'unresolved'
  /** The reference names something VAT will not or cannot read: a network or device path, an OS refusal, or an installed package Node cannot read. */
  | 'unreadable'
  /** The file's extension is neither JSON (`.json`) nor YAML (`.yaml`, `.yml`). */
  | 'unsupported'
  /** The file was read but is not a usable schema: it does not parse, does not hold an object or boolean, or the closure does not compile. */
  | 'invalid';

const SCHEMA_LOAD_FAILED_CODE = 'SCHEMA_LOAD_FAILED';

/** A file holding a `$ref`, as an error names it. */
interface Referrer {
  /** Its absolute path, or how messages show it when it has none. */
  readonly path: string;
  /** As messages show it. */
  readonly shown: string;
}

/** Where a reference was written: by config (no referrer) or by a `$ref` in a loaded schema. */
interface RefSite {
  /** The reference as written: the configured specifier for the root, the `$ref` value otherwise. */
  readonly ref: string;
  /** The file holding the `$ref`; undefined for the root. */
  readonly referrer: Referrer | undefined;
}

/**
 * A schema, or a file its `$ref`s reach, that did not load or compile.
 *
 * The message names the reference as written and the file holding it, and
 * shows every other path relative to the loader's base directory. Test for one
 * with {@link isSchemaLoadError}, which reads the code rather than the
 * prototype, so a `dist` copy still matches.
 */
class SchemaLoadError extends VatError {
  readonly reason: SchemaLoadFailure;
  /** The reference as written: the configured specifier for the root, the `$ref` value otherwise. */
  readonly ref: string;
  /** The schema file holding the `$ref`; undefined for the root. */
  readonly referrer: string | undefined;
  /** Absolute path the reference resolved to, when it resolved that far. */
  readonly path: string | undefined;
  /**
   * The message as a caller that already names the root schema shows it: the
   * detail alone for the root, the whole message for a `$ref` in its closure.
   */
  readonly withinSchema: string;

  /** @param detail - What went wrong, every path in it already shown as messages show paths */
  constructor(reason: SchemaLoadFailure, at: RefSite & { readonly path?: string | undefined }, detail: string, cause?: unknown) {
    const subject = at.referrer === undefined ? `schema '${at.ref}'` : `$ref '${at.ref}' in ${at.referrer.shown}`;
    super(SCHEMA_LOAD_FAILED_CODE, `${subject}: ${detail}`, cause === undefined ? undefined : { cause });
    this.reason = reason;
    this.ref = at.ref;
    this.referrer = at.referrer?.path;
    this.path = at.path;
    this.withinSchema = at.referrer === undefined ? detail : this.message;
  }
}

export type { SchemaLoadError };

/** Whether `error` is a {@link SchemaLoadError}, by its code and fields — never its prototype. */
export function isSchemaLoadError(error: unknown): error is SchemaLoadError {
  return isVatError(error, SCHEMA_LOAD_FAILED_CODE) && typeof (error as { reason?: unknown }).reason === 'string';
}

/** One schema in a closure: a loaded file, or the root held in memory. */
export interface SchemaFile {
  /**
   * Absolute path the file was reached at; undefined for a schema held in
   * memory. Machine-specific: anything stored across machines must key on the
   * path relative to the project root, never on this.
   */
  readonly path: string | undefined;
  /** The schema as messages show it: the configured specifier for the root, else its path relative to the base directory. */
  readonly shown: string;
  /** The parsed schema, as written. */
  readonly schema: SchemaBody;
  /** SHA-256 of the text the loader parsed it from; of its JSON for a schema held in memory. */
  readonly bytesDigest: string;
}

/** A schema as one read gave it: the parsed body and the digest of the text it was parsed from. */
interface ReadSchema {
  readonly schema: SchemaBody;
  readonly bytesDigest: string;
}

/** SHA-256 of `text`, hex. */
function textDigest(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

/** A schema node a `$ref` resolved to, with the base in effect at it. */
export interface ResolvedSchemaNode {
  readonly node: unknown;
  readonly base: string;
}

/** How to follow `$ref`s through one compiled closure, by the keys Ajv registered. */
export interface ClosureRefs {
  /** The root schema as Ajv compiled it. */
  readonly rootNode: unknown;
  /** The base in effect at the root schema. */
  readonly rootBase: string;
  /** The base in effect inside `node`, a subschema entered from `base`. */
  enter(base: string, node: unknown): string;
  /** The node `ref`, written where `base` is in effect, names in the closure; undefined when it names nothing in it. */
  resolve(base: string, ref: string): ResolvedSchemaNode | undefined;
  /** The schema resource (its key) that `base` is in, so a walk can name the resources on its dynamic scope. */
  resourceOf(base: string): string;
}

/** A root schema and every file its `$ref`s reach. */
export interface SchemaClosure {
  readonly root: SchemaFile;
  /** Every other file in the closure, in load order, each once. */
  readonly referenced: readonly SchemaFile[];
  /** How `$ref`s resolve through it, by Ajv's own keys. */
  readonly refs: ClosureRefs;
}

/** What a schema is compiled under. Both are required: no caller inherits a default by accident. */
export interface SchemaCompileOptions {
  /** `permissive` lets object schemas admit properties they do not name, for schema layering; see `schema-permissive.ts`. */
  readonly mode: ValidationMode;
  /** Ajv's `strictSchema`: an unknown keyword or `format` is a compile error. Ajv's other strict checks stay off. */
  readonly strictSchema: boolean;
}

/**
 * A schema closure compiled once for repeated validation.
 *
 * The compiled validator is a pure function of (closure, options): a cache of
 * compiled schemas must key on both, never on the source alone.
 */
export interface CompiledSchema {
  readonly closure: SchemaClosure;
  /** The options the validator was compiled under. */
  readonly options: SchemaCompileOptions;
  /** Ajv validator for the effective (mode-adjusted) root schema. */
  readonly validate: ValidateFunction;
  /**
   * SHA-256 over the options, the root's location, every file of the closure (its location relative
   * to the root's real folder and its {@link SchemaFile.bytesDigest}) and every `$ref` located by
   * path (referrer location, ref text, resolved location): equal exactly when the same options
   * compile the same files from the same root, laid out and linked alike, wherever the folder sits.
   * No absolute path is in it, except a file on another Windows drive than the root's, whose
   * relative location is its absolute path (it costs sharing across checkouts, never a wrong verdict).
   */
  readonly schemaSetDigest: string;
}

/**
 * The compile options a collection's `validation` block asks for. The one place
 * their defaults live (`mode` permissive, `strictSchema` false): every collection
 * schema is compiled under what this returns.
 */
export function collectionCompileOptions(validation: Pick<CollectionValidation, 'mode' | 'strictSchema'>): SchemaCompileOptions {
  return { mode: validation.mode ?? 'permissive', strictSchema: validation.strictSchema ?? false };
}

/** The parser for each schema file extension. */
const SCHEMA_PARSERS: ReadonlyMap<string, (text: string) => unknown> = new Map<string, (text: string) => unknown>([
  ['.json', (text) => JSON.parse(text) as unknown],
  ['.yaml', (text) => parseYaml(text) as unknown],
  ['.yml', (text) => parseYaml(text) as unknown],
]);

/** A path that encodes a path separator: as a URI it is one segment, as a path it is two. */
const ENCODED_SEPARATOR = /%(?:2f|5c)/i;

/** Pointer segments across which Ajv's JSON Pointer resolution does not move the base. */
const PREVENT_SCOPE_CHANGE: ReadonlySet<string> = new Set(['properties', 'patternProperties', 'enum', 'dependencies', 'definitions']);

/** Keywords whose value is instance data, never a schema: an `$id` or `$ref` inside one is data. */
const DATA_KEYWORDS: ReadonlySet<string> = new Set(['const', 'enum', 'default', 'examples']);

/** Keywords whose value maps names to subschemas: every entry is a schema, whatever its name. */
const NAMED_SUBSCHEMAS: ReadonlySet<string> = new Set(['$defs', 'definitions', 'properties', 'patternProperties', 'dependencies', 'dependentSchemas']);

/** Keywords whose value is a reference Ajv resolves. */
const REF_KEYWORDS: ReadonlySet<string> = new Set(['$ref', '$dynamicRef', '$recursiveRef']);

/** JSON Pointer segment decoding as Ajv's `unescapeFragment` does, but a malformed escape reads as written. */
function unescapeSegment(segment: string): string {
  let decoded = segment;
  try {
    decoded = decodeURIComponent(segment);
  } catch (error) {
    if (!(error instanceof URIError)) throw error;
  }
  return decodeJsonPointerSegment(decoded);
}

/** The `$id` a schema object declares at its top, if any. */
function declaredId(schema: unknown): string | undefined {
  const id = typeof schema === 'object' && schema !== null ? (schema as { $id?: unknown }).$id : undefined;
  return typeof id === 'string' ? id : undefined;
}

/** Whether a schema node declares `name` as its `$anchor` or `$dynamicAnchor`. */
function declaresAnchor(node: unknown, name: string): boolean {
  if (typeof node !== 'object' || node === null) return false;
  const { $anchor, $dynamicAnchor } = node as { $anchor?: unknown; $dynamicAnchor?: unknown };
  return $anchor === name || $dynamicAnchor === name;
}

/** Walk the JSON Pointer `fragment` from `start`, moving the base through every `$id` on the way as Ajv does. */
function followPointer(resolver: UriResolver, start: ResolvedSchemaNode, fragment: string): ResolvedSchemaNode | undefined {
  let { node, base } = start;
  // eslint-disable-next-line local/no-hardcoded-path-split -- RFC 6901 JSON Pointer segment splitting, not a file path
  for (const part of fragment.slice(1).split('/')) {
    if (typeof node !== 'object' || node === null) return undefined;
    node = (node as Record<string, unknown>)[unescapeSegment(part)];
    if (node === undefined) return undefined;
    const id = declaredId(node);
    if (!PREVENT_SCOPE_CHANGE.has(part) && id !== undefined) base = normalizeId(resolveRef(resolver, base, id));
  }
  return { node, base };
}

/** The subschemas directly beneath the keyword `key` whose value is `value`, each with its JSON Pointer. */
function subschemasOf(key: string, value: object, pointer: string): Array<[string, unknown]> {
  const at = `${pointer}/${encodeJsonPointerSegment(key)}`;
  if (!Array.isArray(value) && !NAMED_SUBSCHEMAS.has(key)) return [[at, value]];
  return Object.entries(value).map(([name, child]): [string, unknown] => [`${at}/${encodeJsonPointerSegment(name)}`, child]);
}

/**
 * Call `visit` with every schema object in `node` (itself first), the base in
 * effect at it and its JSON Pointer, `base` being in effect at `node`. It walks
 * every keyword but instance data, as Ajv does when it registers `$id`s, so a
 * schema under an unknown keyword is visited; every entry of a map of named
 * subschemas is visited whatever its name; each nested `$id` moves the base.
 */
function visitSchemas(
  resolver: UriResolver,
  node: unknown,
  base: string,
  pointer: string,
  visit: (node: object, base: string, pointer: string) => void,
): void {
  if (typeof node !== 'object' || node === null || Array.isArray(node)) return;
  visit(node, base, pointer);
  for (const [key, value] of Object.entries(node)) {
    if (DATA_KEYWORDS.has(key) || typeof value !== 'object' || value === null) continue;
    for (const [childPointer, child] of subschemasOf(key, value as object, pointer)) {
      const id = declaredId(child);
      visitSchemas(resolver, child, id === undefined ? base : normalizeId(resolveRef(resolver, base, id)), childPointer, visit);
    }
  }
}

/** A reference one schema file holds: its text as written, and the base in effect where it is written. */
interface RefFact {
  readonly ref: string;
  readonly base: string;
  /** The nested `$id`, as written, that set {@link base}; undefined when the file's own top sets it. */
  readonly id: string | undefined;
}

/** A key a nested `$id` gives a schema inside a file, and the JSON Pointer to that schema. */
interface NestedKey {
  readonly key: string;
  readonly pointer: string;
}

/** What one schema file refers to and declares: a function of its schema and the base it starts from alone. */
interface FileFacts {
  readonly refs: readonly RefFact[];
  readonly nested: readonly NestedKey[];
  /** The JSON Pointer of every schema in it that declares a truthy `$async`, which the loader refuses. */
  readonly asyncAt: readonly string[];
}

/** Map one schema: every reference it holds, every key its nested `$id`s declare and every `$async` schema, `base` being in effect at its top. */
function mapSchemaFile(resolver: UriResolver, schema: SchemaBody, base: string): FileFacts {
  const refs: RefFact[] = [];
  const nested: NestedKey[] = [];
  const asyncAt: string[] = [];
  /** Each base a nested `$id` sets, to that `$id` as written (the first, when two set one base). */
  const written = new Map<string, string>();
  visitSchemas(resolver, schema, base, '', (node, at, pointer) => {
    // Ajv reads `$async` as truthy, so any truthy value makes its validator return a Promise.
    if ((node as { $async?: unknown }).$async) asyncAt.push(pointer);
    const id = declaredId(node);
    if (pointer !== '' && id !== undefined) {
      nested.push({ key: ajvKey(resolver, at), pointer });
      if (!written.has(at)) written.set(at, id);
    }
    for (const [keyword, ref] of Object.entries(node)) {
      if (REF_KEYWORDS.has(keyword) && typeof ref === 'string') refs.push({ ref, base: at, id: written.get(at) });
    }
  });
  return { refs, nested, asyncAt };
}

/** `schema` with every reference keyword dropped: what compiling one file alone, without the files it names, still checks. */
function withoutRefs(schema: SchemaBody): SchemaBody {
  return JSON.parse(JSON.stringify(schema, (key, value: unknown) => (REF_KEYWORDS.has(key) ? undefined : value))) as SchemaBody;
}

/** The URI part of a `$ref`: everything before `#`. */
function uriPartOf(ref: string): string {
  return ref.split('#', 1)[0] ?? '';
}

/** A message for `error`, whatever it is. */
function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/**
 * Put every schema Ajv holds into `put` under its key (and each anchor Ajv keeps
 * on a schema with no base), and return the entries that are JSON Pointers into
 * another schema, for the caller to follow once every file is indexed.
 */
function indexAjvTables(
  tables: ReadonlyArray<Ajv['schemas'] | Ajv['refs']>,
  put: (key: string, value: ResolvedSchemaNode) => void,
): Array<[string, string]> {
  const pointers: Array<[string, string]> = [];
  for (const table of tables) {
    for (const [key, value] of Object.entries(table)) {
      if (typeof value === 'string') {
        pointers.push([key, value]);
        continue;
      }
      if (value === undefined) continue;
      put(key, { node: value.schema, base: value.baseId });
      for (const [anchor, node] of Object.entries(value.localRefs ?? {})) put(anchor, { node, base: value.baseId });
    }
  }
  return pointers;
}

/** A file being loaded: its aliases still growing, what it was mapped to, and the object Ajv compiles for it. */
type LoadingFile = SchemaFile & {
  /** The `file:` URL of its real path: the key Ajv holds it under first. Undefined for a schema held in memory. */
  readonly uri: string | undefined;
  /** Every further key a `$ref` reached it by, registered as an alias of {@link uri}. */
  readonly aliases: string[];
  /** Its real path; undefined for a schema held in memory. */
  readonly real: string | undefined;
  /** What Ajv compiles: permissive in permissive mode, a relative top-level `$id` resolved against {@link uri}. */
  readonly effective: SchemaBody;
  /** The key its own top-level `$id` gives it, if it declares one. */
  readonly idKey: string | undefined;
  /** Every reference it holds and every key its nested `$id`s declare. */
  readonly facts: FileFacts;
  /** The reference that first reached it: config's for the root. */
  readonly site: RefSite;
};

/** What holds a key: a whole file (by its real URL, its top-level `$id`, or a `$ref` that reached it), or a schema a nested `$id` names in one. */
interface KeyOwner {
  readonly file: LoadingFile;
  readonly by: 'file' | 'id' | 'alias' | 'nested';
  /** For a nested `$id`, the JSON Pointer to the schema that declares it. */
  readonly pointer?: string;
}

/** A key's owner as a message names it. */
function describeOwner(owner: KeyOwner): string {
  return owner.by === 'nested' ? `the nested $id at '#${owner.pointer ?? ''}' in ${owner.file.shown}` : owner.file.shown;
}

/** Reads schema files under one base directory, and builds every message with paths shown relative to it. */
class SchemaReader {
  private realBaseDir: string | undefined;
  /** Folders of paths this loader produced: a message quoting one shows only its basename, spaces and all. */
  private readonly producedFolders = new Set<string>();

  constructor(readonly baseDir: string | undefined) {}

  /** `path` as messages show it: relative to the base directory under it, else `.../<basename>`; never absolute. */
  shown(path: string): string {
    return showPath(path, this.roots());
  }

  /** The base directory as written and as its real path (they differ under a linked temp dir). */
  private roots(): string[] {
    if (this.baseDir === undefined) return [];
    if (this.realBaseDir === undefined) {
      try {
        this.realBaseDir = realpathNativeSync(this.baseDir, this.baseDir);
      } catch (error) {
        if (fsFaultOf(error) === undefined && !isUnresolvableLinkError(error) && !isLinkChainRefusedError(error)) throw error;
        this.realBaseDir = toForwardSlash(this.baseDir);
      }
    }
    return [...new Set([toForwardSlash(this.baseDir), this.realBaseDir])];
  }

  /** Record that this loader produced `path`, so a message quoting it never shows its folders. */
  produced(path: string): string {
    this.producedFolders.add(dirname(path));
    return path;
  }

  /**
   * The error for one failure, its detail shown through the one sanitizer
   * before the error is built, so neither message nor stack holds a raw path.
   */
  fail(reason: SchemaLoadFailure, at: RefSite & { readonly path?: string | undefined }, detail: string, cause?: unknown): SchemaLoadError {
    return new SchemaLoadError(reason, at, this.sanitize(detail), cause);
  }

  /** `text` with every absolute path and `file:` URL in it shown as messages show paths: the one sanitizer. */
  sanitize(text: string): string {
    return sanitizePaths(text, this.roots(), [homeDirectory(), ...this.producedFolders]);
  }

  /** Refuse a reference whose text names a network or device path under either platform's rules. */
  refuseNetworkText(text: string, site: RefSite, what = 'names a network or device path'): void {
    if (untrustedTextRefusal(text) === 'network') {
      throw this.fail('unreadable', site, `${what}; VAT never reads a schema from one`);
    }
  }

  /** Resolve a reference through the one asset resolver, its refusals as {@link SchemaLoadError}. */
  resolveAsset(specifier: string, fromDir: string, site: RefSite): string {
    let resolved: string;
    try {
      resolved = resolveAssetReference(specifier, fromDir);
    } catch (error) {
      if (isVatError(error, ASSET_REFERENCE_UNRESOLVED_CODE)) throw this.fail('unresolved', site, error.message, error);
      if (isVatError(error, ASSET_REFERENCE_UNREADABLE_CODE)) throw this.fail('unreadable', site, error.message, error);
      throw error;
    }
    // Node follows a `node_modules` junction to wherever it points, a share
    // included: refuse what it resolved to before anything reads it.
    this.refuseNetworkText(resolved, site, `resolves to a network or device path (${basename(resolved)})`);
    return this.produced(resolved);
  }

  /**
   * The file at `path` and its real path, located through the guarded seam (every
   * link's text read, under the host's rules, before the kernel follows it), or
   * undefined when nothing is there.
   */
  realFile(path: string, site: RefSite): ResolvedPlace | undefined {
    const at = { ...site, path };
    try {
      const place = resolvePlace(this.produced(path), this.baseDir ?? dirname(path));
      this.produced(place.real);
      return place;
    } catch (error) {
      if (isLinkChainRefusedError(error)) {
        throw this.fail('unreadable', at, `${this.shown(path)} is reached through a link to a network or device path; VAT never reads a schema from one`, error);
      }
      if (isUnresolvableLinkError(error)) return undefined;
      if (fsFaultOf(error) === undefined) throw error;
      throw this.fail('unreadable', at, `cannot be read: ${messageOf(error)}`, error);
    }
  }

  /** {@link realFile} of a `path` that must be there. */
  requireFile(path: string, site: RefSite): ResolvedPlace {
    const place = this.realFile(path, site);
    if (place === undefined) throw this.fail('unresolved', { ...site, path }, `names no file: ${this.shown(path)}`);
    return place;
  }

  /**
   * Read, decode (BOM-safe, through the one decoder) and parse one schema file,
   * parsed by the extension it was named by. A message about the root names no
   * file: the root's message already names it. A file on the credentials list is not opened:
   * a schema's values are quoted by what it refuses, and are in the key of what it is stored for.
   */
  readSchema(place: ResolvedPlace, site: RefSite): ReadSchema {
    const { path, real } = place;
    const at = { ...site, path };
    const file = site.referrer === undefined ? '' : `${this.shown(path)} `;
    if (isWithheld(decideFile(path, null, undefined, place))) {
      throw this.fail('unreadable', at, `${file}is on the list of files that hold credentials, so VAT reads no schema from it. ${wayOffCredentialsList(path)}`);
    }
    const parse = SCHEMA_PARSERS.get(extname(path).toLowerCase());
    if (parse === undefined) {
      throw this.fail('unsupported', at, `${file}is neither JSON (.json) nor YAML (.yaml, .yml)`);
    }
    let text: string;
    try {
      ({ text } = readTextContentSync(real));
    } catch (error) {
      // Not a file (a directory): the reference names no file. Any other
      // filesystem fault is a refusal to read; anything else is not about this reference.
      const fault = fsFaultOf(error);
      if (fault === undefined) throw error;
      if (fault.faultClass === 'absent' || fault.faultClass === 'wrong-type') {
        throw this.fail('unresolved', at, `names no file: ${this.shown(path)}`, error);
      }
      throw this.fail('unreadable', at, `cannot be read: ${messageOf(error)}`, error);
    }
    countWork('schema.files.read', 1);

    let parsed: unknown;
    try {
      parsed = parse(text);
    } catch (error) {
      const quotable = quotableParserError(error, path);
      throw this.fail('invalid', at, `${file}does not parse: ${quotable.message}`, quotable);
    }
    if (typeof parsed === 'boolean' || (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed))) {
      return { schema: parsed, bytesDigest: textDigest(text) };
    }
    throw this.fail('invalid', at, `${file}must hold a schema object or boolean`);
  }
}


/** A relative `$ref` the location rule found a file for. */
interface ReachedByPath {
  readonly key: string;
  readonly site: RefSite;
  readonly writer: LoadingFile;
  readonly file: LoadingFile;
}

/**
 * One load-and-compile. Load every file the closure's `$ref`s name (map each,
 * locate what it names, repeat until nothing new loads), then build the key
 * table and refuse any key two owners claim, then hand every file to Ajv and
 * compile the root once.
 */
class ClosureCompile extends SchemaReader {
  readonly files: LoadingFile[] = [];
  readonly byRealPath = new Map<string, LoadingFile>();
  /** Every key a schema of the closure is known by, to what holds it. */
  readonly keys = new Map<string, KeyOwner>();
  /** Every relative `$ref` with the file the location rule found for it. */
  readonly byPath: ReachedByPath[] = [];
  /** Every relative `$ref` whose path names no file (or written in a schema held in memory): it resolves only to a key an `$id` declares. */
  readonly unlocated: Array<{ readonly key: string; readonly site: RefSite; readonly error: SchemaLoadError }> = [];
  /** Every `$ref` written as an absolute URI: it resolves only to a key the closure holds. */
  readonly byName: Array<{ readonly key: string; readonly site: RefSite }> = [];
  /** Where each resolved reference was written, so a reference Ajv cannot resolve is named as written. */
  readonly sites = new Map<string, RefSite>();
  /** Where the location rule found each `$ref` text from each folder. */
  readonly locations = new Map<string, ResolvedPlace>();
  readonly ajv: Ajv;
  /** Ajv's own URI resolver, so every key here is the key Ajv computes. */
  readonly uri: UriResolver;
  /** The root as compiled: it picks the Ajv build. */
  private readonly rootEffective: object;
  /** Ajv warnings already printed: Ajv prints some twice for one schema (an unknown `format`). */
  private readonly warned = new Set<string>();

  constructor(
    baseDir: string | undefined,
    readonly options: SchemaCompileOptions,
    rootSchema: SchemaBody,
  ) {
    super(baseDir);
    const effectiveRoot = this.effective(rootSchema);
    this.rootEffective = typeof effectiveRoot === 'object' ? effectiveRoot : {};
    this.ajv = createAjvWithUriFormats(this.rootEffective, {
      ...this.ajvOptions(),
      logger: {
        log: (...args: unknown[]) => console.log(...args),
        warn: (...args: unknown[]) => this.warnOnce(args),
        error: (...args: unknown[]) => console.error(...args),
      },
    });
    this.uri = this.ajv.opts.uriResolver;
  }

  /** Print an Ajv warning the first time this load sees it. */
  private warnOnce(args: unknown[]): void {
    const text = args.map(String).join(' ');
    if (this.warned.has(text)) return;
    this.warned.add(text);
    console.warn(...args);
  }

  /**
   * strictSchema alone, never Ajv's umbrella `strict` (older drafts compile);
   * allErrors so every issue is reported; allowUnionTypes for the union types
   * later drafts allow. The effective root picks the build: the clone must
   * compile under the dialect it declares.
   */
  private ajvOptions(): AjvOptions {
    return { strict: false, strictSchema: this.options.strictSchema, allErrors: true, allowUnionTypes: true };
  }

  /** In permissive mode, an opened clone; else the schema itself. */
  effective(schema: SchemaBody): SchemaBody {
    return this.options.mode === 'permissive' && typeof schema === 'object' ? makeSchemaPermissive(schema) : schema;
  }

  /** The root's dialect as a message names it. */
  rootDialect(): string {
    const root = this.files[0]?.schema;
    const declared = typeof root === 'object' ? (root as { $schema?: unknown }).$schema : undefined;
    return typeof declared === 'string' ? `'${declared}'` : 'draft-07, the default for a root that declares no $schema';
  }

  /**
   * Map `schema` and add it to the closure as one file. Every file of every
   * closure, in memory or read, enters here: the one place an `$async` schema is
   * refused, since Ajv's validator for one returns a Promise that every
   * synchronous caller would read as a pass.
   */
  private enter(file: Omit<LoadingFile, 'facts' | 'aliases'>, base: string): LoadingFile {
    const facts = mapSchemaFile(this.uri, file.effective, base);
    const [asyncAt] = facts.asyncAt;
    if (asyncAt !== undefined) {
      throw this.fail(
        'invalid',
        { ...file.site, path: file.path },
        `${file.shown} declares $async at '#${asyncAt}'; VAT validates synchronously and never compiles an $async schema`,
      );
    }
    const entered: LoadingFile = { ...file, aliases: [], facts };
    this.files.push(entered);
    return entered;
  }

  /** Add the root held in memory, known by `key` (its `$id`, or `''`). */
  enterMemory(schema: SchemaBody, key: string): LoadingFile {
    const shown = 'in-memory schema';
    const declared = declaredId(schema) === undefined ? undefined : key;
    const bytesDigest = textDigest(JSON.stringify(schema));
    const file = { uri: undefined, path: undefined, real: undefined, shown, schema, bytesDigest, effective: this.effective(schema), idKey: declared };
    return this.enter({ ...file, site: { ref: shown, referrer: undefined } }, key);
  }

  /**
   * Read the file at `located` into the closure, once: a file already read is
   * the same file. `root` is the root as {@link loadSchema} already read it, so
   * one read both picks the Ajv build and enters the closure.
   */
  admit(located: ResolvedPlace, site: RefSite, root?: ReadSchema & { readonly shown: string }): LoadingFile {
    const known = this.byRealPath.get(located.real);
    if (known !== undefined) return known;
    const { schema, bytesDigest } = root ?? this.readSchema(located, site);
    const shown = root?.shown;
    const uri = ajvKey(this.uri, pathToFileURL(located.real).href);
    const id = declaredId(schema);
    // A relative top-level `$id` resolves against where the file is, so the
    // `$ref`s of two files in two folders never resolve to one key.
    const relativeId = id !== undefined && this.uri.parse(id).scheme === undefined;
    const resolvedId = relativeId ? resolveRef(this.uri, uri, id) : id;
    const idKey = resolvedId === undefined ? undefined : normalizeId(resolvedId);
    const opened = this.effective(schema);
    const effective = relativeId && typeof opened === 'object' ? { ...opened, $id: idKey } : opened;
    const file = this.enter(
      { uri, path: located.path, real: located.real, shown: shown ?? this.shown(located.path), schema, bytesDigest, effective, idKey, site },
      idKey ?? uri,
    );
    this.byRealPath.set(located.real, file);
    return file;
  }

  /** Follow every reference of every file in the closure, loading each file one names, until no file adds one. */
  private load(): void {
    // A for-of over an array sees what is pushed while it runs: each admitted file is followed in turn.
    for (const writer of this.files) {
      for (const fact of writer.facts.refs) this.follow(writer, fact);
    }
  }

  /** Record what one reference names: a node in its own file, a key by absolute URI, or a file found by its path. */
  private follow(writer: LoadingFile, fact: RefFact): void {
    const site: RefSite = { ref: fact.ref, referrer: { path: writer.path ?? writer.shown, shown: writer.shown } };
    const uriPart = uriPartOf(fact.ref);
    this.refuseNetworkText(uriPart, site);
    let resolved: string;
    try {
      resolved = resolveRef(this.uri, fact.base, fact.ref);
    } catch (error) {
      throw this.fail('invalid', site, `is no URI: ${messageOf(error)}`, error);
    }
    if (!this.sites.has(resolved)) this.sites.set(resolved, site);
    // A fragment-only reference names a node in its own resource: Ajv decides it, no path does.
    if (uriPart === '') return;
    const key = ajvKey(this.uri, resolved);
    if (this.uri.parse(uriPart).scheme === undefined) this.followPath(writer, fact, uriPart, key, site);
    else this.byName.push({ key, site });
  }

  /**
   * Locate the file the relative reference `uriPart` names from the folder of
   * `writer`, and load it. A schema held in memory has no folder: its relative
   * reference resolves only to a key an `$id` declares, as one no path locates.
   */
  private followPath(writer: LoadingFile, fact: RefFact, uriPart: string, key: string, site: RefSite): void {
    if (writer.real === undefined) {
      const error = this.fail('unresolved', site, 'a schema held in memory has no file to resolve a reference to another schema from');
      this.unlocated.push({ key, site, error });
      return;
    }
    const folder = toForwardSlash(dirname(writer.real));
    this.refuseIdRedirect(writer, folder, fact, key, site);
    let located: ResolvedPlace;
    try {
      located = this.locate(folder, uriPart, site);
    } catch (error) {
      if (!isSchemaLoadError(error) || error.reason !== 'unresolved') throw error;
      this.unlocated.push({ key, site, error });
      return;
    }
    this.byPath.push({ key, site, writer, file: this.admit(located, site) });
  }

  /** The refusal for a reference no path from the file that wrote it reaches. */
  notLocatable(key: string, site: RefSite): SchemaLoadError {
    return this.fail(
      'unresolved',
      site,
      `names no schema VAT has loaded ('${key}'). A $ref to another file is found only by a path from the folder of the file that wrote it, ` +
        `relative or an npm package path; an $id names a schema but never locates a file, and VAT never fetches`,
    );
  }

  /**
   * The location rule: the file the relative `$ref` text `uriPart` names, found
   * from `folder` (the real folder of the file that wrote it), as a relative
   * path first, then as an npm bare specifier.
   *
   * @throws {SchemaLoadError} when the text names no file or one VAT will not read
   */
  locate(folder: string, uriPart: string, site: RefSite): ResolvedPlace {
    const memo = `${folder}\n${uriPart}`;
    const known = this.locations.get(memo);
    if (known !== undefined) return known;
    const { path, beside } = this.besidePath(folder, uriPart, site);
    const located = this.realFile(beside, site) ?? this.requireFile(this.resolveAsset(path, folder, site), site);
    this.locations.set(memo, located);
    return located;
  }

  /**
   * The `$ref` text `uriPart` (relative) as a path: percent-decoded, and that
   * path resolved from `folder`; refused when it can name no file or names a
   * network or device path.
   */
  private besidePath(folder: string, uriPart: string, site: RefSite): { path: string; beside: string } {
    if (uriPart.includes('?')) throw this.fail('unresolved', site, 'carries a query, and a file has none, so it names no file');
    if (ENCODED_SEPARATOR.test(uriPart)) throw this.fail('unresolved', site, 'encodes a path separator inside one segment, so it names no file');
    let path: string;
    try {
      path = decodeURIComponent(uriPart);
    } catch (error) {
      if (!(error instanceof URIError)) throw error;
      throw this.fail('invalid', site, 'holds a percent-escape that decodes to no text, so it names no file', error);
    }
    this.refuseNetworkText(path, site);
    return { path, beside: safePath.resolve(folder, path) };
  }

  /**
   * Refuse a `$ref` an `$id` points at a file other than the one its own path
   * names from the folder of the file that wrote it: every JSON Schema tool
   * would read the file the `$id` names, VAT the one the path names, and
   * neither should be picked silently. Only a `file:` key names a place; an
   * `https:` or other key names a schema, and the path rule alone applies.
   */
  private refuseIdRedirect(writer: LoadingFile, folder: string, { base, id }: RefFact, key: string, site: RefSite): void {
    if (!key.startsWith('file:') || base === writer.uri) return;
    let keyPath: string;
    try {
      keyPath = toForwardSlash(fileURLToPath(key));
    } catch (error) {
      // A key that names no local path (a host, a bad escape): the path rule refuses it.
      if (error instanceof TypeError || error instanceof URIError) return;
      throw error;
    }
    const { beside } = this.besidePath(folder, uriPartOf(site.ref), site);
    if (keyPath === beside) return;
    const top = base === writer.idKey;
    throw this.fail(
      'unresolved',
      site,
      `${top ? '$id' : 'nested $id'} '${(top ? declaredId(writer.schema) : id) ?? base}' points it to ${keyPath}; VAT finds a $ref from the folder of the file that wrote it (${beside}). ` +
        `Remove the $id or write the path from the file's folder`,
    );
  }

  /** Record that `owner` holds `key`, refusing a key a different file holds already, naming both. */
  private own(key: string, owner: KeyOwner): void {
    const held = this.keys.get(key);
    if (held === undefined) {
      this.keys.set(key, owner);
      return;
    }
    if (held.file === owner.file) return;
    throw this.fail(
      'invalid',
      { ...owner.file.site, path: owner.file.path },
      `${describeOwner(held)} and ${describeOwner(owner)} are both known by '${key}'; two files never share one key`,
    );
  }

  /**
   * Build the key table over the whole closure and refuse every reference it
   * contradicts: whole-file keys first, then nested `$id`s, then the keys
   * relative `$ref`s reached a file by; then every reference no path located
   * must name a key the table holds.
   */
  private checkKeys(): void {
    for (const file of this.files) {
      if (file.uri !== undefined) this.own(file.uri, { file, by: 'file' });
      if (file.idKey !== undefined) this.own(file.idKey, { file, by: 'id' });
    }
    for (const file of this.files) {
      for (const { key, pointer } of file.facts.nested) this.own(key, { file, by: 'nested', pointer });
    }
    for (const reached of this.byPath) this.alias(reached);
    this.checkUnlocated();
  }

  /** Refuse every reference no path located whose key the complete table does not hold as it must. */
  private checkUnlocated(): void {
    for (const { key, site, error } of this.unlocated) {
      const held = this.keys.get(key);
      if (held?.by !== 'id' && held?.by !== 'nested') throw error;
      this.refuseIdOverFile(key, held, site);
    }
    for (const { key, site } of this.byName) {
      const held = this.keys.get(key);
      if (held === undefined && this.ajv.schemas[key] === undefined && this.ajv.refs[key] === undefined) throw this.notLocatable(key, site);
      if (held?.by === 'id' || held?.by === 'nested') this.refuseIdOverFile(key, held, site);
    }
  }

  /**
   * Refuse a `file:` key an `$id` holds while a different real file sits at the
   * path it names: Ajv would follow the `$id`, a reader of the path the file,
   * and neither should be picked silently.
   */
  private refuseIdOverFile(key: string, held: KeyOwner, site: RefSite): void {
    if (!key.startsWith('file:')) return;
    let keyPath: string;
    try {
      keyPath = fileURLToPath(key);
    } catch (error) {
      // A key that names no local path (a host, a bad escape) names no file either.
      if (error instanceof TypeError || error instanceof URIError) return;
      throw error;
    }
    const real = this.realFile(keyPath, site)?.real;
    if (real === undefined || real === held.file.real) return;
    const holder = held.by === 'id' ? 'the $id of ' + held.file.shown : describeOwner(held);
    throw this.fail(
      'invalid',
      { ...site, path: keyPath },
      `resolves to '${key}', which ${holder} holds, but the file at that path is ${this.shown(real)}; two files never share one key`,
    );
  }

  /**
   * Make the key a relative `$ref` resolves to one more key of the file the
   * location rule found, refusing it when anything else holds that key: Ajv
   * would follow the key, the rule the path, and one closure would disagree
   * with itself.
   */
  private alias({ key, site, writer, file }: ReachedByPath): void {
    const held = this.keys.get(key);
    if (held === undefined) {
      this.keys.set(key, { file, by: 'alias' });
      file.aliases.push(key);
      return;
    }
    if (held.file === file && held.by !== 'nested') return;
    throw this.fail(
      'invalid',
      site,
      `resolves to '${key}', which ${describeOwner(held)} holds, but from ${writer.shown} its path names ${file.shown}; two files never share one key`,
    );
  }

  /** Hand a file to Ajv under `key`, refusing a `$schema` the root's Ajv build cannot compile. */
  private register(file: LoadingFile, key: string): void {
    const declared = typeof file.schema === 'object' ? (file.schema as { $schema?: unknown }).$schema : undefined;
    if (typeof declared === 'string' && file !== this.files[0] && this.ajv.getSchema(declared) === undefined) {
      throw this.fail(
        'invalid',
        { ...file.site, path: file.path },
        `${file.shown} declares $schema '${declared}', but the root schema uses ${this.rootDialect()}; ` +
          `every file in one schema's $ref closure is compiled under the root's draft`,
      );
    }
    try {
      this.ajv.addSchema(file.effective as object, key);
    } catch (error) {
      throw this.doesNotCompile(file, error);
    }
  }

  /** The refusal for `file`, which does not compile for `error`. */
  private doesNotCompile(file: LoadingFile, error: unknown): SchemaLoadError {
    const what = file === this.files[0] ? 'does not compile' : `${file.shown} does not compile`;
    return this.fail('invalid', { ...file.site, path: file.path }, `${what}: ${messageOf(error)}`, error);
  }

  /** Why `schema` alone, its references dropped, does not compile; undefined when it does. */
  private faultOf(schema: unknown): unknown {
    if (typeof schema !== 'object' || schema === null) return undefined;
    const alone = createAjvWithUriFormats(this.rootEffective, { ...this.ajvOptions(), logger: false });
    try {
      alone.compile(withoutRefs(schema));
      return undefined;
    } catch (error) {
      return error;
    }
  }

  /**
   * Every schema inside a file that a reference of the closure enters by JSON
   * Pointer or by a nested `$id`, with the file holding it: what compiling each
   * file from its top, its references dropped, never reaches.
   */
  private *refTargets(): Generator<{ readonly file: LoadingFile; readonly node: unknown }> {
    for (const writer of this.files) {
      for (const fact of writer.facts.refs) {
        const target = this.refTarget(fact);
        if (target !== undefined) yield target;
      }
    }
  }

  /** The schema inside a file that `fact` enters by JSON Pointer or nested `$id`; undefined when it names a file's top or nothing. */
  private refTarget({ ref, base }: RefFact): { readonly file: LoadingFile; readonly node: unknown } | undefined {
    const full = resolveRef(this.uri, base, ref);
    const key = ajvKey(this.uri, full);
    // The in-memory root with no `$id` holds the empty key, which the key table does not list.
    const owner: KeyOwner | undefined = this.keys.get(key) ?? (key === '' && this.files[0] !== undefined ? { file: this.files[0], by: 'file' } : undefined);
    const fragment = full.slice(full.indexOf('#') + 1);
    const pointer = (owner?.pointer ?? '') + (full.includes('#') && fragment.startsWith('/') ? fragment : '');
    if (owner === undefined || pointer === '') return undefined;
    const { file } = owner;
    const target = followPointer(this.uri, { node: file.effective, base: file.idKey ?? file.uri ?? '' }, pointer);
    return target === undefined ? undefined : { file, node: target.node };
  }

  /**
   * The refusal for a closure that does not compile for `error`, naming the
   * first file that does not compile alone: each file from its top, then each
   * schema a reference enters it at.
   */
  private notCompiling(error: unknown): SchemaLoadError {
    for (const file of this.files) {
      const fault = this.faultOf(file.effective);
      if (fault !== undefined) return this.doesNotCompile(file, fault);
    }
    for (const { file, node } of this.refTargets()) {
      const fault = this.faultOf(node);
      if (fault !== undefined) return this.doesNotCompile(file, fault);
    }
    const [root] = this.files;
    if (root === undefined) throw new Error('a compiled closure has a root');
    return this.doesNotCompile(root, error);
  }

  /** The schema Ajv names `key` as a message shows it. */
  private holderShown(key: string): string {
    const holder = this.keys.get(key);
    if (holder !== undefined) return describeOwner(holder);
    return key === '' ? (this.files[0]?.shown ?? 'the root schema') : key;
  }

  /** The refusal for a reference Ajv found nothing at. */
  private missing(error: InstanceType<typeof Ajv.MissingRefError>): SchemaLoadError {
    const key = error.missingSchema;
    const root = this.files[0];
    const site = this.sites.get(error.missingRef) ?? { ref: error.missingRef, referrer: root && { path: root.path ?? root.shown, shown: root.shown } };
    if (this.keys.has(key) || this.ajv.schemas[key] !== undefined || this.ajv.refs[key] !== undefined) {
      const { missingRef } = error;
      if (missingRef.includes('#')) {
        return this.fail('invalid', site, `${this.holderShown(key)} holds nothing at '#${missingRef.slice(missingRef.indexOf('#') + 1)}'`);
      }
      // A key only a nested `$id` gives, which Ajv never registered: its schema walk does not reach where that `$id` is written.
      return this.fail(
        'invalid',
        site,
        `${this.holderShown(key)} declares '${key}', but Ajv does not register an $id written there ` +
          `(under prefixItems, or in an array under an unknown keyword); reach that schema by a JSON Pointer instead`,
      );
    }
    return this.notLocatable(key, site);
  }

  /** Load the closure, check its keys, hand every file to Ajv, and compile the root under `rootKey` once. */
  compile(rootKey: string): ValidateFunction {
    this.load();
    this.checkKeys();
    for (const file of this.files) this.register(file, file.uri ?? rootKey);
    for (const file of this.files) {
      for (const alias of file.aliases) this.register(file, alias);
    }
    let validate: ValidateFunction | undefined;
    try {
      validate = this.ajv.getSchema(rootKey);
    } catch (error) {
      throw error instanceof Ajv.MissingRefError ? this.missing(error) : this.notCompiling(error);
    }
    if (validate === undefined) throw new Error(`Ajv did not register the schema it was given under '${rootKey}'`);
    return validate;
  }

  /** How `$ref`s resolve through the compiled closure: Ajv's own key table, snapshotted. */
  refs(rootKey: string): ClosureRefs {
    const { uri: resolver } = this;
    const index = new Map<string, ResolvedSchemaNode>();
    const put = (key: string, value: ResolvedSchemaNode): void => {
      if (!index.has(key)) index.set(key, value);
    };
    const pointers = indexAjvTables([this.ajv.schemas, this.ajv.refs], put);
    // A nested `$id` or an anchor: Ajv stored the JSON Pointer to it from its file.
    for (const [key, pointer] of pointers) {
      const hash = pointer.indexOf('#');
      const file = index.get(normalizeId(hash === -1 ? pointer : pointer.slice(0, hash)));
      const fragment = hash === -1 ? '' : pointer.slice(hash + 1);
      const target = file === undefined || fragment === '' ? file : followPointer(resolver, file, fragment);
      if (target !== undefined) put(key, target);
    }
    const root = index.get(rootKey);
    return {
      rootNode: root?.node,
      rootBase: root?.base ?? '',
      enter(base, node) {
        const id = declaredId(node);
        return id === undefined ? base : normalizeId(resolveRef(resolver, base, id));
      },
      resolve(base, ref) {
        const full = resolveRef(resolver, base, ref);
        const hash = full.indexOf('#');
        const key = ajvKey(resolver, full);
        const fragment = hash === -1 ? '' : full.slice(hash + 1);
        const target = index.get(key);
        if (fragment === '') return target;
        if (fragment.startsWith('/')) return target === undefined ? undefined : followPointer(resolver, target, fragment);
        // Ajv indexes no anchor declared on a resource's own root: that root is the anchor's node.
        return index.get(`${key}#${fragment}`) ?? (target !== undefined && declaresAnchor(target.node, fragment) ? target : undefined);
      },
      resourceOf(base) {
        return ajvKey(resolver, base);
      },
    };
  }

  /** The compiled schema, its closure listing every file it loaded. */
  result(rootKey: string, validate: ValidateFunction): CompiledSchema {
    const [root, ...referenced] = this.files.map(({ path, shown, schema, bytesDigest }): SchemaFile => ({ path, shown, schema, bytesDigest }));
    if (root === undefined) throw new Error('a compiled closure has a root');
    return { closure: { root, referenced, refs: this.refs(rootKey) }, options: this.options, validate, schemaSetDigest: this.setDigest() };
  }

  /**
   * {@link CompiledSchema.schemaSetDigest}: the canonical serialization of the whole compile input.
   * Locations are relative to the root's real folder (forward slashes; empty for a schema held in
   * memory), so the digest holds no absolute path but a file on another Windows drive than the
   * root's. What the load reads, and where each is held:
   *
   * - `mode` and `strictSchema`: fields of their own. They pick the permissive clone and Ajv's
   *   `strictSchema`. Ajv's other options (`strict: false`, `allErrors`, `allowUnionTypes`, the
   *   URI resolver, the formats) are this build's constants: the cache namespace (the VAT version)
   *   holds them.
   * - Which file is the root: a field of its own, its location. Two schemas that `$ref` each other
   *   load the same files and edges from either; only the root tells them apart.
   * - Each file read: its location and the digest of the text parsed (`bytesDigest`), as `nodes`.
   *   The bytes hold the root's `$schema` (which picks the Ajv build), every `$id`, anchor and `$ref`
   *   text, so every key and every `$ref` resolved by key (a fragment, an absolute URI, a relative
   *   `$ref` no path locates, met by an `$id`) is decided by the nodes' bytes and locations.
   * - Each `$ref` a path located: (referrer location, ref text, resolved location), as `edges`. The
   *   resolution reads what is in no file of the closure: a link's target (`realpath`), the
   *   relative-path-first then npm-package rule, a package's `package.json` `exports` and the
   *   `node_modules` folders above the referrer; the resolved location records what it decided.
   * - Need not be in it: the configured specifier and base directory (they decide only which file
   *   is the root, held by its location, and how messages show paths, rendered at report time);
   *   the extension a file was reached by, which picks JSON or YAML. Locations are real paths, so
   *   that name is not held: a root reached through a `.yaml` link to a `.json` file (YAML parsed
   *   it) digests as the `.json` file reached directly (JSON parsed it). It need not be: where both
   *   parsers read a file they read it to the same value, and a file only one reads, such as a
   *   repeated key, fails the other's load, never a verdict. The absence of a file at a path no `$ref` located (a file
   *   appearing there turns the load into a key conflict, a failure); the home folder (messages
   *   only).
   */
  private setDigest(): string {
    const rootReal = this.files[0]?.real;
    const folder = rootReal === undefined ? undefined : dirname(rootReal);
    const locationOf = (real: string | undefined): string => (real === undefined || folder === undefined ? '' : safePath.relative(folder, real));
    const nodes = this.files.map(({ real, bytesDigest }) => [locationOf(real), bytesDigest]);
    const edges = this.byPath.map(({ writer, site, file }) => [locationOf(writer.real), site.ref, locationOf(file.real)]);
    const sorted = (rows: string[][]): string[] => [...new Set(rows.map((row) => JSON.stringify(row)))].toSorted(compareCodeUnits);
    const set = JSON.stringify({ mode: this.options.mode, strictSchema: this.options.strictSchema, root: locationOf(rootReal), nodes: sorted(nodes), edges: sorted(edges) });
    return createHash('sha256').update(`vat-data-schema-set\0${set}`).digest('hex');
  }
}

/**
 * Load a schema file and every file its `$ref`s reach, and compile it.
 *
 * @param specifier - The configured reference: a path (relative to `baseDir`, or absolute) or an npm bare specifier
 * @param baseDir - Absolute directory the root specifier resolves against, and messages show paths relative to
 * @param options - What to compile under; for a collection, {@link collectionCompileOptions}
 * @returns The compiled schema, its closure listing every file loaded
 * @throws {SchemaLoadError} when the root or any file its `$ref`s reach does not resolve, read, parse or compile
 */
export function loadSchema(specifier: string, baseDir: string, options: SchemaCompileOptions): CompiledSchema {
  const rootSite: RefSite = { ref: specifier, referrer: undefined };
  // The root is read before the Ajv build is chosen: its `$schema` picks the build.
  const reader = new SchemaReader(baseDir);
  reader.refuseNetworkText(specifier, rootSite);
  const path = reader.resolveAsset(specifier, baseDir, rootSite);
  const located = reader.requireFile(path, rootSite);
  const rootRead = reader.readSchema(located, rootSite);
  const compile = new ClosureCompile(baseDir, options, rootRead.schema);
  const key = compile.admit(located, rootSite, { ...rootRead, shown: specifier }).uri ?? '';
  return compile.result(key, compile.compile(key));
}

/** A schema load as a value: the compiled schema, or the {@link SchemaLoadError} that stopped it. */
export type LoadedSchema =
  | { readonly ok: true; readonly compiled: CompiledSchema }
  | { readonly ok: false; readonly error: SchemaLoadError };

/**
 * {@link loadSchema}, with a schema load failure answered as a value, so a caller reporting one
 * finding per file the schema covers can hold the failure once. Only a {@link SchemaLoadError}
 * becomes a value; anything else is rethrown.
 *
 * @param specifier - The configured reference
 * @param baseDir - Absolute directory the specifier resolves against
 * @param options - What to compile under
 * @returns The compiled schema, or the load failure
 */
export function tryLoadSchema(specifier: string, baseDir: string, options: SchemaCompileOptions): LoadedSchema {
  try {
    return { ok: true, compiled: loadSchema(specifier, baseDir, options) };
  } catch (error) {
    if (isSchemaLoadError(error)) return { ok: false, error };
    throw error;
  }
}

/**
 * Compile a schema held in memory. It has no file, so a relative `$ref` resolves
 * only to a schema one of its own `$id`s names, never to another file.
 *
 * @throws {SchemaLoadError} when the schema does not compile
 */
export function compileSchema(schema: SchemaBody, options: SchemaCompileOptions): CompiledSchema {
  const compile = new ClosureCompile(undefined, options, schema);
  const id = declaredId(schema);
  // With no `$id` the root is registered under the empty key: Ajv allows one
  // schema per instance with neither key nor `$id`, and `#...` refs resolve
  // against it.
  const key = id === undefined ? '' : normalizeId(id);
  compile.enterMemory(schema, key);
  return compile.result(key, compile.compile(key));
}
