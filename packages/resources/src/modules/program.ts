/**
 * An adopter's module, compiled: what the run's thread hands a parse thread, and what comes back.
 * Every path in it is relative to the repository, so nothing a module can reach names the host.
 */

import { createHash } from 'node:crypto';

import type { ParameterValue } from '@vibe-agent-toolkit/schema/module-parameters';
import type { TableSpecs } from '@vibe-agent-toolkit/schema/module-types';
import { decodeTextContent } from '@vibe-agent-toolkit/utils';

/** The one specifier a module may import values from. The loader answers it, so nothing need be installed. */
export const AUTHORING_SPECIFIER = 'vibe-agent-toolkit/authoring';

/** What every name begins with that VAT adds to a module. A module may use none. */
export const OWN_NAMES = 'vat$';
/** The name by which compiled code calls the function that throws a stack overflow again. */
export const PASS_ON = `${OWN_NAMES}passOn`;
/** The name by which compiled code calls the function that names a default export written with no name. */
export const NAMED = `${OWN_NAMES}named`;
/** What such a default export is declared as. */
export const DEFAULT_NAME = `${OWN_NAMES}default`;

/** One imported file: which, the names asked of it, and the line that asks. */
export interface ModuleImport {
  readonly specifier: string;
  readonly names: readonly string[];
  readonly line: number;
}

/** One name a module exports: of its own, or `as` what another module exports it (`*` for that module whole). */
export interface ModuleExport {
  readonly name: string;
  /** The other module's specifier, or null for a name of its own. */
  readonly from: string | null;
  readonly as: string;
}

export interface CompiledModule {
  /**
   * The body of a function of {@link PASS_ON} and {@link NAMED}, which returns a generator function. Given the namespaces of what the module imports, by specifier, a generator first
   * yields a getter for each name of the module's own, then runs its top level.
   */
  readonly code: string;
  /** The `mappings` of a source map from `code` to the text the author wrote. */
  readonly mappings: string;
  /** What it imports, in order, {@link AUTHORING_SPECIFIER} included. */
  readonly specifiers: readonly string[];
  /** The files among them. */
  readonly imports: readonly ModuleImport[];
  readonly exports: readonly ModuleExport[];
  /** The specifiers of its `export * from`. */
  readonly stars: readonly string[];
}

/** A place in a module. A null line means that VAT cannot tell it. */
export interface ModulePlace {
  readonly path: string;
  readonly line: number | null;
}

export function spelledPlace({ path, line }: ModulePlace): string {
  return line === null ? path : `${path}:${String(line)}`;
}

export type CompileAnswer =
  | { readonly ok: true; readonly compiled: CompiledModule }
  /** `threw`: TypeScript did, and not as VAT has it refuse a module, so its thread reads nothing more. */
  | { readonly ok: false; readonly line: number | null; readonly problem: string; readonly threw: boolean };

/** Where an exported name is really declared. */
export interface Declared {
  /** The declaring file, or null for {@link AUTHORING_SPECIFIER}. */
  readonly path: string | null;
  /** Its name there; `*` for the file whole. */
  readonly as: string;
}

export type ProgramFile =
  | { readonly kind: 'json'; readonly path: string; readonly text: string }
  | {
    readonly kind: 'code';
    readonly path: string;
    readonly code: string;
    readonly mappings: string;
    /** The path behind each specifier, or null for {@link AUTHORING_SPECIFIER}. */
    readonly dependencies: readonly (readonly [specifier: string, path: string | null])[];
    /** Every name it exports, those of `export * from` among them, sorted. */
    readonly exports: readonly (readonly [name: string, declared: Declared])[];
  };

export interface Program {
  readonly entry: string;
  /** In the order they run: what a file imports before it, but for a circle. */
  readonly files: readonly ProgramFile[];
  readonly tables: TableSpecs;
  readonly parameters: Readonly<Record<string, ParameterValue>>;
}

/** A {@link Program} in shared memory: a job that carries it copies nothing, however many files are mapped. */
export interface PackedProgram {
  /** A digest of the program, so a thread that has opened it need not read it again. */
  readonly id: string;
  readonly bytes: SharedArrayBuffer;
}

export function packProgram(program: Program): PackedProgram {
  const encoded = Buffer.from(JSON.stringify(program));
  const bytes = new SharedArrayBuffer(encoded.byteLength);
  new Uint8Array(bytes).set(encoded);
  return { id: createHash('sha256').update(encoded).digest('hex'), bytes };
}

export function unpackProgram({ bytes }: PackedProgram): Program {
  return JSON.parse(decodeTextContent(new Uint8Array(bytes)).text) as Program;
}
