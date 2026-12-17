/**
 * The output map (output path to source) from TypeScript's own `getOutputFileNames`.
 *
 * A workspace member's `exports` name built output (`./dist/index.js`), which is never git content.
 * The resolve step's host answers such a path as present when it is a key of this map, and the step
 * maps a resolved key back to its source. Every rule of what a config emits where (`rootDir`'s
 * default, `outDir`, `declarationDir`, `emitDeclarationOnly`, `declaration`, `jsx: preserve`,
 * `.json` under `resolveJsonModule`, `.mts`/`.cts`, declaration inputs emitting nothing) is
 * TypeScript's: this module restates none of them.
 *
 * ## Linear, not quadratic
 *
 * Called as is, each `getOutputFileNames(parsed, input)` asserts the input is in `parsed.fileNames`
 * with a linear scan and may recompute the common source directory over every input, so a config
 * costs inputs squared. Instead the common source directory is computed once
 * (`getCommonSourceDirectoryOfConfig`, an internal absent from the public typings), and each input
 * is asked on a SHADOW command line: `parsed.options` with `rootDir` set to that directory, and
 * `fileNames: [input]`. With `rootDir` set TypeScript uses it directly, so the outputs are the plain
 * call's; `ts-output-map.test.ts` proves the equality over every fixture.
 *
 * ## Emitting configs
 *
 * Only a config without `noEmit` (which `getOutputFileNames` does not consult) and without `outFile`
 * (a bundle has no per-file outputs) has a map.
 *
 * ## Ambiguity
 *
 * One output key with two distinct sources (two of the run's configs, or `x.ts` and `x.tsx` in one)
 * is ambiguous: the step answers such a target `unresolved` with a `TS_OUTPUT_REDIRECT_AMBIGUOUS`
 * condition naming both. Two configs mapping one output from the SAME source are not ambiguous.
 *
 * ## Loading
 *
 * TypeScript arrives as a parameter, the facade (type-only import): this module never imports the loader
 * and counts nothing itself, so it is in a subject's closure.
 */

import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';

import type { TsFacade } from '../ts-facade.js';
import type ts from '../vendor/typescript.cjs';

import type { SubjectCounts } from './subject-handle.js';
import { foldedBy } from './synthetic-root.js';

/** What the map reads of a parsed config: its options (absolute, with `configFilePath`) and inputs. */
export type OutputMapConfig = Pick<ts.ParsedCommandLine, 'options' | 'fileNames'>;

/** What {@link combineOutputMaps} reads of one emitting config's map. */
interface OutputMapEntries {
  /** The config's `configFilePath`, as TypeScript holds it. */
  readonly config: string;
  /** Each output path TypeScript names, to its distinct inputs (sorted; two or more is ambiguous). */
  readonly entries: ReadonlyMap<string, readonly string[]>;
}

/** One emitting config's map, as {@link outputMapOf} builds it. */
interface ConfigOutputMap extends OutputMapEntries {
  /** What building it counted (`resolve.ts.outputMapBuilds`, `.outputMapEntries`): the caller counts it. */
  readonly counts: SubjectCounts;
}

/** What a path is in the run's combined map. */
export type OutputLookup =
  | { readonly kind: 'source'; readonly source: string }
  | { readonly kind: 'ambiguous'; readonly sources: readonly string[] };

/** An output key with two or more distinct sources across the run's configs. */
export interface AmbiguousOutput {
  readonly output: string;
  readonly sources: readonly string[];
}

/** The run's map over all its emitting demanded configs: what the host and the mapping back read. */
export interface RunOutputMap {
  /** The number of distinct output keys. */
  readonly size: number;
  /** Whether `path` is an output key (case-folded when the run ignores case). */
  has(path: string): boolean;
  /** `path`'s source, or both sources when ambiguous; `undefined` when `path` is no output. */
  lookup(path: string): OutputLookup | undefined;
  /** Every output key as TypeScript spelled it, sorted (for `directoryExists` and listings). */
  outputs(): readonly string[];
  /** Every ambiguous key, sorted by output. */
  readonly ambiguities: readonly AmbiguousOutput[];
}

/**
 * @param config - A parsed config
 * @returns Whether it emits per-file outputs (no `noEmit`, no `outFile`)
 */
export function isEmittingConfig(config: OutputMapConfig): boolean {
  return config.options.noEmit !== true && (config.options.outFile ?? '') === '';
}

/**
 * @param config - A parsed config
 * @returns Its `configFilePath`
 * @throws {Error} If it has none: every config the tsconfig job parses carries one, and TypeScript's
 *   own functions assert it
 */
function configPathOf(config: OutputMapConfig): string {
  const path = config.options['configFilePath'];
  if (typeof path !== 'string') throw new Error('the output map needs a parsed config carrying configFilePath');
  return path;
}

/**
 * Build one config's map: `getCommonSourceDirectoryOfConfig` once, then `getOutputFileNames` per
 * input on the shadow command line. Counts `resolve.ts.outputMapBuilds` and `.outputMapEntries` in the
 * map it returns.
 *
 * @param typescript - The facade
 * @param config - The parsed config, options absolute (synthetic)
 * @param ignoreCase - Whether the file system ignores case (TypeScript's own argument; the recorded case rule)
 * @returns The map, or `undefined` for a config that does not emit
 */
export function outputMapOf(typescript: TsFacade, config: OutputMapConfig, ignoreCase: boolean): ConfigOutputMap | undefined {
  if (!isEmittingConfig(config)) return undefined;
  const rootDir = typescript.internals.getCommonSourceDirectoryOfConfig(config, ignoreCase);
  const options: ts.CompilerOptions = { ...config.options, rootDir };
  const sources = new Map<string, Set<string>>();
  for (const input of config.fileNames) {
    for (const output of typescript.getOutputFileNames({ options, fileNames: [input], errors: [] }, input, ignoreCase)) {
      const held = sources.get(output) ?? new Set<string>();
      held.add(input);
      sources.set(output, held);
    }
  }
  const entries = new Map([...sources].map(([output, inputs]) => [output, [...inputs].sort(compareCodeUnits)] as const));
  return { config: configPathOf(config), entries, counts: { 'resolve.ts.outputMapBuilds': 1, 'resolve.ts.outputMapEntries': entries.size } };
}

/** The combined map: keys folded by case when the run ignores it, each to its spelling and sources. */
class CombinedOutputMap implements RunOutputMap {
  readonly #fold: (path: string) => string;
  readonly #keys = new Map<string, { readonly output: string; readonly sources: Set<string> }>();
  readonly ambiguities: readonly AmbiguousOutput[];

  constructor(maps: readonly (OutputMapEntries | undefined)[], ignoreCase: boolean) {
    this.#fold = foldedBy(ignoreCase);
    for (const map of maps) {
      for (const [output, inputs] of map?.entries ?? []) {
        const key = this.#fold(output);
        const held = this.#keys.get(key) ?? { output, sources: new Set<string>() };
        for (const input of inputs) held.sources.add(input);
        this.#keys.set(key, held);
      }
    }
    this.ambiguities = [...this.#keys.values()]
      .filter((held) => held.sources.size > 1)
      .map((held) => ({ output: held.output, sources: [...held.sources].sort(compareCodeUnits) }))
      .sort((left, right) => compareCodeUnits(left.output, right.output));
  }

  get size(): number {
    return this.#keys.size;
  }

  has(path: string): boolean {
    return this.#keys.has(this.#fold(path));
  }

  lookup(path: string): OutputLookup | undefined {
    const held = this.#keys.get(this.#fold(path));
    if (held === undefined) return undefined;
    const sources = [...held.sources].sort(compareCodeUnits);
    const [source] = sources;
    return sources.length === 1 && source !== undefined ? { kind: 'source', source } : { kind: 'ambiguous', sources };
  }

  outputs(): readonly string[] {
    return [...this.#keys.values()].map((held) => held.output).sort(compareCodeUnits);
  }
}

/**
 * Combine configs' maps into the run's: a key's sources are the union across them.
 *
 * @param maps - Each config's map (`undefined` for a non-emitting config, skipped)
 * @param ignoreCase - Whether keys match regardless of case
 * @returns The run's map
 */
export function combineOutputMaps(maps: readonly (OutputMapEntries | undefined)[], ignoreCase: boolean): RunOutputMap {
  return new CombinedOutputMap(maps, ignoreCase);
}
