/** Ties the files of a module together: what each name is in the end, and the order the files run in. */

import { compareCodeUnits, safePath } from '@vibe-agent-toolkit/utils';

import { AUTHORING_SPECIFIER, type CompiledModule, type Declared, type ModuleImport, type ProgramFile } from './program.js';

/** A file of a module that has been read, and compiled unless it is JSON. */
export type ModuleFile = { readonly path: string } & ({ readonly text: string } | { readonly compiled: CompiledModule });

export const pathOf = (importer: string, specifier: string): string => safePath.join(safePath.join(importer, '..'), specifier);

/** A name some import asks for that its file does not give, or gives from two files. */
interface MissingName {
  readonly path: string;
  readonly wanted: ModuleImport;
  readonly name: string;
  readonly twice: boolean;
}

export class Linker {
  readonly #files: ReadonlyMap<string, ModuleFile>;

  /** @param files - By path, with every file that one of them imports */
  constructor(files: ReadonlyMap<string, ModuleFile>) {
    this.#files = files;
  }

  /** The first import that cannot be met, in the order the files were read. */
  missing(): MissingName | undefined {
    for (const file of this.#files.values()) {
      for (const wanted of 'compiled' in file ? file.compiled.imports : []) {
        for (const name of wanted.names) {
          const declared = this.#declared(pathOf(file.path, wanted.specifier), name);
          if (declared.length !== 1) return { path: file.path, wanted, name, twice: declared.length > 1 };
        }
      }
    }
    return undefined;
  }

  /** Every file `entry` reaches, in the order the language runs them. */
  program(entry: string): ProgramFile[] {
    const seen = new Set<string>();
    const ordered: ProgramFile[] = [];
    const visit = (path: string): void => {
      const file = this.#files.get(path);
      if (file === undefined || seen.has(path)) return;
      seen.add(path);
      if (!('compiled' in file)) {
        ordered.push({ kind: 'json', path, text: file.text });
        return;
      }
      const { code, mappings, specifiers } = file.compiled;
      const dependencies = specifiers.map((each) => [each, each === AUTHORING_SPECIFIER ? null : pathOf(path, each)] as const);
      for (const [, dependency] of dependencies) if (dependency !== null) visit(dependency);
      const exports = [...this.#names(path, new Set())].toSorted(compareCodeUnits).flatMap((name) => {
        const [declared, second] = this.#declared(path, name);
        // The language leaves out a name that two files give.
        return declared === undefined || second !== undefined ? [] : [[name, declared] as const];
      });
      ordered.push({ kind: 'code', path, code, mappings, dependencies, exports });
    };
    visit(entry);
    return ordered;
  }

  #names(path: string, asked: Set<string>): ReadonlySet<string> {
    const file = this.#files.get(path);
    if (file === undefined || !('compiled' in file) || asked.has(path)) return new Set();
    asked.add(path);
    const { exports, stars } = file.compiled;
    const others = stars.flatMap((specifier) => [...this.#names(pathOf(path, specifier), asked)]).filter((name) => name !== 'default');
    return new Set([...exports.map(({ name }) => name), ...others]);
  }

  /**
   * @param asked - What a circle of exports has asked already
   * @returns Where a name of a file is declared: nowhere, in one place, or by `export * from` in several
   */
  #declared(path: string, name: string, asked = new Set<string>()): readonly Declared[] {
    const file = this.#files.get(path);
    const question = `${path}\0${name}`;
    if (file === undefined || asked.has(question)) return [];
    asked.add(question);
    if (!('compiled' in file)) return name === 'default' ? [{ path, as: name }] : [];
    const own = file.compiled.exports.find((each) => each.name === name);
    if (own !== undefined) {
      if (own.from === null) return [{ path, as: name }];
      if (own.from === AUTHORING_SPECIFIER) return [{ path: null, as: own.as }];
      const from = pathOf(path, own.from);
      return own.as === '*' ? [{ path: from, as: '*' }] : this.#declared(from, own.as, asked);
    }
    if (name === 'default') return [];
    const found = file.compiled.stars.flatMap((specifier) => this.#declared(pathOf(path, specifier), name, asked));
    return found.filter((each, index) => found.findIndex((other) => other.path === each.path && other.as === each.as) === index);
  }
}
