/**
 * Which of an adopter's maps and reduces some statements reach, by config alone: those they name a table of, then those
 * the statements of each such reduce name, all the way down. The one walk everything that follows from reach goes by:
 * what a run loads, fills and refuses, what no check uses, and in what order the reduces run.
 */

import { ownersNamedBy } from './statement-relations.js';

type DeclaredReduces = Readonly<Record<string, { readonly rows: Readonly<Record<string, string>> }>>;

/** What `resources` of a config declares, as far as reach goes. */
interface DeclaredAdopters {
  readonly maps?: Readonly<Record<string, unknown>> | undefined;
  readonly reduces?: DeclaredReduces | undefined;
}

export interface Reach {
  /** In the order of config. */
  readonly maps: readonly string[];
  /** In the order they run: each after all it reads, and otherwise in the order of config. */
  readonly reduces: readonly string[];
  /** The statements given, then those of each reduce reached. */
  readonly statements: readonly string[];
}

const statementsOf = (reduces: DeclaredReduces, name: string): readonly string[] => Object.values(reduces[name]?.rows ?? {});

const namesIn = (statements: readonly string[], owners: readonly string[]): string[] => [...new Set(statements.flatMap((sql) => ownersNamedBy(sql, owners)))];

/** The reduces in `starts` and all below them, each after those it reads, and the first loop met, whose first name is its last. */
function walk(starts: readonly string[], reduces: DeclaredReduces): { readonly order: readonly string[]; readonly loop: readonly string[] | undefined } {
  const names = Object.keys(reduces);
  const done = new Set<string>();
  const open: string[] = [];
  let loop: readonly string[] | undefined;
  const visit = (name: string): void => {
    if (done.has(name)) return;
    if (open.includes(name)) {
      loop ??= [...open.slice(open.indexOf(name)), name];
      return;
    }
    open.push(name);
    for (const below of namesIn(statementsOf(reduces, name), names)) visit(below);
    open.pop();
    done.add(name);
  };
  for (const name of starts) visit(name);
  return { order: [...done], loop };
}

/** A loop of reduces that read one another, each named before the one it reads, or undefined when there is none. */
export function reduceLoop(reduces: DeclaredReduces): readonly string[] | undefined {
  return walk(Object.keys(reduces), reduces).loop;
}

export function reachOf(statements: readonly string[], { maps = {}, reduces = {} }: DeclaredAdopters): Reach {
  const all = Object.keys(reduces);
  const { order } = walk(all, reduces);
  const below = new Set(walk(namesIn(statements, all), reduces).order);
  const reached = order.filter((name) => below.has(name));
  const every = [...statements, ...reached.flatMap((name) => statementsOf(reduces, name))];
  const named = new Set(namesIn(every, Object.keys(maps)));
  return { maps: Object.keys(maps).filter((name) => named.has(name)), reduces: reached, statements: every };
}
