/**
 * Finds, by rule and not by name, what one map could change under the next in a syntax tree: whatever a property leads
 * to, and whatever a function answers with twice, must be frozen.
 */

import { types } from 'node:util';

import { attempt } from '../../src/modules/thrown.js';

type Holder = Readonly<Record<PropertyKey, unknown>>;
type Callable = (this: unknown, ...given: readonly unknown[]) => unknown;

const isHolder = (value: unknown): value is Holder => (typeof value === 'object' && value !== null) || typeof value === 'function';
/** What stays open when it is frozen. */
const staysOpen = (value: Holder): boolean => [types.isMap, types.isSet, types.isWeakMap, types.isWeakSet].some((is) => is(value));
const isNode = (value: Holder): boolean => typeof value['kind'] === 'number' && typeof value['forEachChild'] === 'function';

/** What a method of a node may be called with. */
const WAYS = (tree: unknown): readonly (readonly unknown[])[] => [[], [tree], [0], [0, 0], [(each: unknown) => each]];

/** What `holder` leads to with no call, each beside how it is reached. */
function ledTo(holder: Holder, name: string): [at: string, value: unknown][] {
  const own = Reflect.ownKeys(holder).flatMap((key): [string, unknown][] => {
    const { value, get, set } = Object.getOwnPropertyDescriptor(holder, key) as PropertyDescriptor;
    const at = `${name}.${Array.isArray(holder) && /^\d+$/.test(String(key)) ? 'n' : String(key)}`;
    return [[at, value], [at, get], [at, set]];
  });
  return [...own, [`the prototype of ${name}`, Object.getPrototypeOf(holder)]];
}

/** Everything `root` leads to that is not `known`, itself among it. */
function reached(root: unknown, known: ReadonlySet<unknown>): Set<unknown> {
  const found = new Set<unknown>([root]);
  for (const each of found) if (isHolder(each)) for (const [, value] of ledTo(each, '')) if (isHolder(value) && !known.has(value)) found.add(value);
  return found;
}

/** The names of the methods `holder` inherits. */
function methodsOf(holder: Holder): Set<string> {
  const names = new Set<string>();
  for (let proto = Object.getPrototypeOf(holder) as object | null; proto !== null; proto = Object.getPrototypeOf(proto) as object | null) {
    for (const name of Object.getOwnPropertyNames(proto)) if (name !== 'constructor' && !name.startsWith('__') && typeof holder[name] === 'function') names.add(name);
  }
  return names;
}

/** What two calls with the same arguments both lead to, by what they answer or throw: a map keeps what one gives it, and the next is given the same. */
function sharedBy(call: () => unknown, known: ReadonlySet<unknown>): unknown[] {
  const answers = [attempt(call), attempt(call)].map((each) => (each.ok ? each.value : each.thrown));
  if (!answers.every((each) => isHolder(each) && !known.has(each))) return [];
  const [first, second] = answers.map((each) => reached(each, known)) as [Set<unknown>, Set<unknown>];
  return [...second].filter((each) => first.has(each));
}

function nameOf(value: Holder): string {
  if (Array.isArray(value)) return 'a list';
  return isNode(value) ? 'a node' : typeof value;
}

/**
 * @param tree - The syntax tree
 * @param api - What a map is given beside it
 * @returns How each thing that is not frozen is reached, once, in order, and every kind of node that was looked at
 */
export function unfrozenIn(tree: unknown, api: Holder): { readonly open: readonly string[]; readonly kinds: ReadonlySet<number> } {
  const found = new Set<string>();
  const seen = new Set<unknown>();
  const waiting: Holder[] = [];
  const visit = (at: string, value: unknown): void => {
    if (!isHolder(value) || seen.has(value)) return;
    seen.add(value);
    if (!Object.isFrozen(value) || staysOpen(value)) found.add(at);
    waiting.push(value);
  };
  visit('the tree', tree);
  visit('ts', api);
  const functions = Object.entries(api).filter((entry): entry is [string, Callable] => typeof entry[1] === 'function');
  // Of one node of each kind, every method and every function of `ts` is asked; of the rest, what makes more nodes.
  const kinds = new Set<number>();
  const { text } = tree as { readonly text: string };

  for (let holder = waiting.pop(); holder !== undefined; holder = waiting.pop()) {
    const node = holder;
    for (const [at, value] of ledTo(node, nameOf(node))) visit(at, value);
    if (!isNode(node)) continue;
    const kind = node['kind'] as number;
    const isNew = !kinds.has(kind);
    const asked = [
      ...(isNew ? [...methodsOf(node)] : ['getChildren']).flatMap((method) => (isNew ? WAYS(tree) : [[]]).map((given): [string, () => unknown] => [method, () => (node[method] as Callable).apply(node, [...given])])),
      ...(isNew ? functions : []).flatMap(([method, ask]) => [[node], [text, node['pos']]].map((given): [string, () => unknown] => [`ts.${method}`, () => ask(...given)])),
    ];
    kinds.add(kind);
    for (const [method, call] of asked) for (const value of sharedBy(call, seen)) visit(`${method}()`, value);
  }
  return { open: [...found].toSorted((a, b) => (a < b ? -1 : 1)), kinds };
}
