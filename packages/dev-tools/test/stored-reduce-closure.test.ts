/**
 * A stored reduce is replayable only when its subject functions are pure over their recording
 * handle: the code they run, transitively, reads no disk, holds no state between subjects, and
 * decides nothing about a synthetic path except through the one module that owns them.
 *
 * The check follows the VALUE closure of a subject module (type-only imports are erased and loaded
 * nothing), through relative imports and through workspace imports into the other package's source
 * by the exact subpath imported (`@vibe-agent-toolkit/utils/text` reaches `text.ts` and what it
 * imports, never the package's other subpaths). In that closure it holds:
 *
 * - no I/O built-in (`node:path` is allowed: it does no I/O);
 * - no module-level mutable state: a `let` or `var`, a `new` instance (a `Map` memo, a `TsStandIns`
 *   held across subjects) unless annotated `Readonly*`, an empty array or object literal;
 * - no import of a workspace package's root barrel: the utils barrel's closure holds the work
 *   counters' module state;
 * - in `packages/resources`, no `node:path` and no `safePath` member call: every synthetic path
 *   goes through `synthetic-root.ts`.
 *
 * The closure is also listed, both ways: a module in it that is not allowed fails, and an allowed
 * module no longer in it fails, so a dependency cannot arrive or leave unseen.
 *
 * The subject modules are held by name: each must exist (a rename fails loudly) and be checked.
 * The check also runs over planted modules. Each red below seeds one plant and names the observable that moves:
 * the check's failure list names the planted module. A correct closure stays green on the same
 * list because it reaches only `./text`, `./recorded-calls`, the synthetic-root module and
 * TypeScript-free projection modules.
 *
 * Reds (plant, observable):
 * - a helper importing `node:fs`: the list names the helper and `node:fs`;
 * - a helper with a module-level `Map` memo: the list names the helper and the binding;
 * - a `TsStandIns` held across subjects: the list names the binding and says `TsStandIns`;
 * - a utils module reached by exact subpath that imports `node:fs`: the list names the utils file;
 * - an import of the utils root barrel: the list names the importer;
 * - a `safePath.resolve` in a helper, and a `node:path` import in a resources module: the list
 *   names each.
 * Greens on a correct build: a type-only import of `node:fs`, `node:path` outside `packages/resources`,
 * `Readonly*` tables, and the real `@vibe-agent-toolkit/utils/text` and `/recorded-calls`.
 */

import { readFileSync } from 'node:fs';
import { builtinModules } from 'node:module';

import { isPathAbsentError, safePath, toForwardSlash } from '@vibe-agent-toolkit/utils';
import { resolveFromImportMeta } from '@vibe-agent-toolkit/utils/io';
import ts from 'typescript';
import { describe, expect, it } from 'vitest';

import { shippingCodeSources } from './package-sources.js';
import { nodesOf, sourceOf, valueSpecifiers } from './typescript-ast.js';

/** The subject modules: the per-config computations the stored reduces record and replay. */
const SUBJECT_MODULES = [
  'packages/resources/src/projection/tsconfig-subject.ts',
  'packages/resources/src/projection/ts-resolve-subject.ts',
] as const;

/** The modules that decide synthetic paths, with the subjects: none calls `safePath` or imports `node:path`. */
const SYNTHETIC_PATH_MODULES = [
  ...SUBJECT_MODULES,
  'packages/resources/src/projection/root-answers.ts',
  'packages/resources/src/projection/synthetic-root.ts',
] as const;

/** Each subject module's closure, listed from the closure the module really has. */
const ALLOWED_CLOSURE: Readonly<Record<(typeof SUBJECT_MODULES)[number], readonly string[]>> = {
  'packages/resources/src/projection/tsconfig-subject.ts': [
    'packages/resources/src/projection/synthetic-root.ts',
    'packages/resources/src/projection/ts-output-map.ts',
    'packages/resources/src/projection/ts-stand-ins.ts',
    'packages/resources/src/projection/tsconfig-options.ts',
    'packages/resources/src/projection/tsconfig-subject.ts',
    'packages/utils/src/compare-code-units.ts',
    'packages/utils/src/errors/vat-error.ts',
    'packages/utils/src/path-core.ts',
    'packages/utils/src/path.ts',
    'packages/utils/src/text-content.ts',
    'packages/utils/src/text.ts',
  ],
  'packages/resources/src/projection/ts-resolve-subject.ts': [
    'packages/resources/src/projection/bare-specifier.ts',
    'packages/resources/src/projection/synthetic-root.ts',
    'packages/resources/src/projection/ts-resolve-subject.ts',
    'packages/resources/src/projection/ts-stand-ins.ts',
    'packages/resources/src/projection/ts-variant.ts',
    'packages/resources/src/projection/tsconfig-options.ts',
    'packages/utils/src/errors/vat-error.ts',
    'packages/utils/src/path-core.ts',
    'packages/utils/src/path.ts',
  ],
};

/** Node built-ins that touch the machine. `node:path`, `node:crypto` and `node:url` compute and are not here. */
const IO_BUILTINS: ReadonlySet<string> = new Set([
  'fs', 'child_process', 'net', 'http', 'https', 'http2', 'tls', 'dns', 'dgram', 'os', 'worker_threads', 'cluster', 'vm', 'module', 'readline',
]);

/** Constructors whose instance is mutable state when it lives at module level. */
const ALLOWED_MODULE_INSTANCES: ReadonlySet<string> = new Set(['RegExp']);

/** A workspace package's `exports` map, by package directory name: subpath to its source file. */
type WorkspaceExports = (packageName: string) => ReadonlyMap<string, string> | undefined;

const REPO_ROOT = resolveFromImportMeta(import.meta.url, '..', '..', '..');
const WORKSPACE_SCOPE = '@vibe-agent-toolkit/';

/** The source file a package's `./dist/<x>.js` export names: `packages/<name>/src/<x>.ts`. */
function sourceOfExport(packageName: string, target: string): string {
  return `packages/${packageName}/src/${target.replace(/^\.\/dist\//, '').replace(/\.js$/, '.ts')}`;
}

/** Each workspace package's exports, read from its `package.json` (only the entries that name a built file). */
const realWorkspaceExports: WorkspaceExports = (packageName) => {
  let manifest: { exports?: Record<string, unknown> };
  try {
    manifest = JSON.parse(readFileSync(safePath.join(REPO_ROOT, 'packages', packageName, 'package.json'), 'utf-8')) as typeof manifest;
  } catch (error) {
    if (isPathAbsentError(error)) return undefined;
    throw error;
  }
  const subpaths = new Map<string, string>();
  for (const [subpath, value] of Object.entries(manifest.exports ?? {})) {
    const target = typeof value === 'object' && value !== null ? (value as { import?: unknown }).import : undefined;
    if (typeof target === 'string' && target.startsWith('./dist/')) subpaths.set(subpath, sourceOfExport(packageName, target));
  }
  return subpaths;
};

/** A workspace specifier's package directory name and subpath (`.` for the root barrel). */
function splitWorkspace(specifier: string): { packageName: string; subpath: string } {
  const after = specifier.slice(WORKSPACE_SCOPE.length);
  const slash = after.indexOf('/');
  return slash === -1 ? { packageName: after, subpath: '.' } : { packageName: after.slice(0, slash), subpath: `./${after.slice(slash + 1)}` };
}

/** Whether `specifier` names a Node built-in; returns its root module name (`fs/promises` is `fs`). */
function builtinRoot(specifier: string): string | undefined {
  const bare = specifier.startsWith('node:') ? specifier.slice('node:'.length) : specifier;
  const root = /^[^/]*/.exec(bare)?.[0] ?? bare;
  return specifier.startsWith('node:') || builtinModules.includes(root) ? root : undefined;
}

interface ClosureInputs {
  readonly sources: ReadonlyMap<string, string>;
  readonly exportsOf: WorkspaceExports;
}

/** What one module loads, resolved: the files it reaches and the findings its imports make. */
interface Reach { readonly files: string[]; readonly findings: string[] }

/** Where a relative specifier lands among `sources`, `.js` read as its `.ts` source. */
function relativeTarget(from: string, specifier: string, sources: ReadonlyMap<string, string>): string | undefined {
  const joined = safePath.join(from, '..', specifier).replace(/\.js$/, '.ts');
  return [joined, joined.replace(/\.ts$/, '/index.ts')].find((candidate) => sources.has(candidate));
}

/** The file a workspace specifier reaches by its exact subpath, or the finding that says why none. */
function workspaceTarget(specifier: string, inputs: ClosureInputs): { file?: string; finding?: string } {
  const { packageName, subpath } = splitWorkspace(specifier);
  if (subpath === '.') return { finding: `imports the root barrel '${specifier}', whose closure holds module state; import the subpath that owns the name` };
  const file = inputs.exportsOf(packageName)?.get(subpath);
  if (file === undefined || !inputs.sources.has(file)) return { finding: `imports '${specifier}', which names no source the closure can follow` };
  return { file };
}

/** The files one module loads and what its imports violate. */
function reachOf(file: string, inputs: ClosureInputs): Reach {
  const files: string[] = [];
  const findings: string[] = [];
  for (const specifier of valueSpecifiers(inputs.sources.get(file) ?? '', file)) {
    const builtin = builtinRoot(specifier);
    if (builtin !== undefined) {
      if (IO_BUILTINS.has(builtin)) findings.push(`value-imports the I/O built-in '${specifier}'`);
    } else if (specifier.startsWith('.')) {
      const target = relativeTarget(file, specifier, inputs.sources);
      if (target === undefined) findings.push(`imports '${specifier}', which resolves to no source the closure can follow`);
      else files.push(target);
    } else if (specifier.startsWith(WORKSPACE_SCOPE)) {
      const { file: target, finding } = workspaceTarget(specifier, inputs);
      if (target !== undefined) files.push(target);
      if (finding !== undefined) findings.push(finding);
    }
  }
  return { files, findings };
}

/** The value closure of `entry`, `entry` included, sorted; with each module's import findings. */
function closureOf(entry: string, inputs: ClosureInputs): { modules: string[]; findings: string[] } {
  const seen = new Set<string>();
  const findings: string[] = [];
  const queue = [entry];
  for (let file = queue.shift(); file !== undefined; file = queue.shift()) {
    if (seen.has(file) || !inputs.sources.has(file)) continue;
    seen.add(file);
    const reach = reachOf(file, inputs);
    findings.push(...reach.findings.map((finding) => `${file}: ${finding}`));
    queue.push(...reach.files);
  }
  return { modules: [...seen].toSorted((left, right) => left.localeCompare(right)), findings };
}

/** `node` without parentheses, `as`, `satisfies` and `!`. */
function bare(node: ts.Expression): ts.Expression {
  let current = node;
  while (ts.isParenthesizedExpression(current) || ts.isAsExpression(current) || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current)) current = current.expression;
  return current;
}

/** Why a module-level constant is mutable state, or undefined. */
function constantState(declaration: ts.VariableDeclaration, source: ts.SourceFile): string | undefined {
  if (declaration.initializer === undefined) return undefined;
  const readonly = declaration.type !== undefined && /^(?:Readonly|readonly)/.test(declaration.type.getText(source));
  const init = bare(declaration.initializer);
  if (ts.isNewExpression(init)) {
    const callee = ts.isIdentifier(init.expression) ? init.expression.text : init.expression.getText(source);
    return ALLOWED_MODULE_INSTANCES.has(callee) || readonly ? undefined : `a \`new ${callee}\` held at module level`;
  }
  const empty = (ts.isArrayLiteralExpression(init) && init.elements.length === 0) || (ts.isObjectLiteralExpression(init) && init.properties.length === 0);
  return empty && !readonly ? 'an empty collection, a memo in waiting' : undefined;
}

/** Module-level mutable state in one module, one message per binding. */
function stateIn(file: string, body: string): string[] {
  const found: string[] = [];
  const source = sourceOf(body, file);
  for (const statement of source.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    const reassignable = (statement.declarationList.flags & ts.NodeFlags.Const) === 0;
    for (const declaration of statement.declarationList.declarations) {
      const why = reassignable ? 'a reassignable `let` or `var`' : constantState(declaration, source);
      if (why === undefined) continue;
      const holdsStandIns = nodesOf(source).filter((node) => node.pos >= declaration.pos && node.end <= declaration.end).some((node) => ts.isIdentifier(node) && node.text === 'TsStandIns');
      found.push(`${file}: module-level state \`${declaration.name.getText(source)}\` is ${why}${holdsStandIns ? ' (a TsStandIns held across subjects)' : ''}`);
    }
  }
  return found;
}

/** Whether a call's callee is a member of `safePath`. */
function isSafePathCall(node: ts.Node): boolean {
  return ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
    && ts.isIdentifier(node.expression.expression) && node.expression.expression.text === 'safePath';
}

/** Calls of a `safePath` member, and value imports of `node:path`, in one module. */
function pathApisIn(file: string, body: string): string[] {
  const source = sourceOf(body, file);
  const calls = nodesOf(source).filter((node) => isSafePathCall(node)).map((node) => `calls \`${(node as ts.CallExpression).expression.getText(source)}\``);
  const imports = valueSpecifiers(body, file).filter((specifier) => /^(?:node:)?path(?:\/(?:posix|win32))?$/.test(specifier)).map((specifier) => `value-imports '${specifier}'`);
  return [...calls, ...imports].map((what) => `${file}: ${what}; every synthetic path goes through synthetic-root.ts`);
}

/** The default scope of the synthetic-path ban: every module of the resources package. */
function inResources(file: string): boolean {
  return toForwardSlash(file).startsWith('packages/resources/');
}

/** Every `safePath` member call and `node:path` import in the closures of `entries`, within `pathBanned`, sorted. */
function pathApiViolations(entries: readonly string[], inputs: ClosureInputs, pathBanned: (file: string) => boolean = inResources): string[] {
  const out = new Set<string>();
  for (const entry of entries) {
    for (const file of closureOf(entry, inputs).modules.filter((module) => pathBanned(module))) {
      for (const finding of pathApisIn(file, inputs.sources.get(file) ?? '')) out.add(finding);
    }
  }
  return [...out].toSorted((left, right) => left.localeCompare(right));
}

/** Every violation in the value closures of `entries`, sorted: imports, module state, and the path ban. */
function closureViolations(entries: readonly string[], inputs: ClosureInputs): string[] {
  const out = new Set(pathApiViolations(entries, inputs));
  for (const entry of entries) {
    const { modules, findings } = closureOf(entry, inputs);
    for (const finding of findings) out.add(finding);
    for (const file of modules) for (const finding of stateIn(file, inputs.sources.get(file) ?? '')) out.add(finding);
  }
  return [...out].toSorted((left, right) => left.localeCompare(right));
}

/** A closure's listed modules, both ways: what is in it unlisted, and what is listed but no longer in it. */
function closureAgainst(entry: string, inputs: ClosureInputs, allowed: readonly string[]): { unlisted: string[]; stale: string[] } {
  const { modules } = closureOf(entry, inputs);
  return { unlisted: modules.filter((file) => !allowed.includes(file)), stale: allowed.filter((file) => !modules.includes(file)) };
}

/** A planted tree: `files` by repo path, one utils package with `text` and `io` subpaths. */
function planted(files: Readonly<Record<string, string>>): ClosureInputs {
  const utilsExports = new Map([['./text', 'packages/utils/src/text.ts'], ['./io', 'packages/utils/src/io.ts'], ['./recorded-calls', 'packages/utils/src/recorded-calls.ts'], ['./path', 'packages/utils/src/path.ts']]);
  return {
    sources: new Map(Object.entries(files)),
    exportsOf: (packageName) => (packageName === 'utils' ? utilsExports : undefined),
  };
}

const SUBJECT = 'packages/resources/src/projection/plant-subject.ts';
const HELPER = 'packages/resources/src/projection/plant-helper.ts';
const importHelper = "import { helped } from './plant-helper.js';\nexport function subject(handle) { return helped(handle); }";

describe('the stored-reduce closure check, over planted modules', () => {
  it('a correct closure is clean: subpath imports, type-only imports, readonly tables, node:path outside resources', () => {
    const inputs = planted({
      [SUBJECT]: "import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';\nimport type { Fs } from 'node:fs';\nimport { helped } from './plant-helper.js';\nexport const subject = () => helped(compareCodeUnits);",
      [HELPER]: "import type { Root } from '@vibe-agent-toolkit/utils';\nconst NAMES: ReadonlySet<string> = new Set(['a']);\nconst LIMIT = 4;\nexport const helped = (x) => [NAMES, LIMIT, x];",
      'packages/utils/src/text.ts': "import { join } from 'node:path';\nexport const compareCodeUnits = (a, b) => join(a, b);",
    });
    expect(closureViolations([SUBJECT], inputs)).toEqual([]);
  });

  it('red: a helper importing node:fs is named, and so is an fs submodule', () => {
    const inputs = planted({ [SUBJECT]: importHelper, [HELPER]: "import { readFileSync } from 'node:fs';\nexport const helped = (h) => readFileSync(h);" });
    expect(closureViolations([SUBJECT], inputs)).toEqual([`${HELPER}: value-imports the I/O built-in 'node:fs'`]);
    const promises = planted({ [SUBJECT]: importHelper, [HELPER]: "import { readFile } from 'fs/promises';\nexport const helped = (h) => readFile(h);" });
    expect(closureViolations([SUBJECT], promises)).toEqual([`${HELPER}: value-imports the I/O built-in 'fs/promises'`]);
  });

  it('red: a helper with a module-level Map memo is named, with its binding', () => {
    const inputs = planted({ [SUBJECT]: importHelper, [HELPER]: 'const memo = new Map();\nexport const helped = (h) => memo.get(h);' });
    expect(closureViolations([SUBJECT], inputs)).toEqual([`${HELPER}: module-level state \`memo\` is a \`new Map\` held at module level`]);
  });

  it('red: a let, and an empty collection, are module-level state', () => {
    const inputs = planted({ [SUBJECT]: importHelper, [HELPER]: 'let seen = 0;\nconst held = [];\nexport const helped = (h) => [seen++, held];' });
    expect(closureViolations([SUBJECT], inputs)).toEqual([
      `${HELPER}: module-level state \`held\` is an empty collection, a memo in waiting`,
      `${HELPER}: module-level state \`seen\` is a reassignable \`let\` or \`var\``,
    ]);
  });

  it('red: a TsStandIns held across subjects is named in the message', () => {
    const inputs = planted({ [SUBJECT]: importHelper, [HELPER]: "import type { TsStandIns } from './ts-stand-ins.js';\nlet held: TsStandIns | undefined;\nexport const helped = (h) => (held ??= h);" });
    expect(closureViolations([SUBJECT], inputs)).toEqual([`${HELPER}: module-level state \`held\` is a reassignable \`let\` or \`var\` (a TsStandIns held across subjects)`]);
  });

  it('red: an import of the utils root barrel is named, and nothing behind it is followed', () => {
    const inputs = planted({ [SUBJECT]: "import { safePath } from '@vibe-agent-toolkit/utils';\nexport const subject = () => safePath;" });
    expect(closureViolations([SUBJECT], inputs)).toEqual([`${SUBJECT}: imports the root barrel '@vibe-agent-toolkit/utils', whose closure holds module state; import the subpath that owns the name`]);
  });

  it('red: a utils module reached by its exact subpath is held to the same rules, and an unimported subpath is not in the closure', () => {
    const inputs = planted({
      [SUBJECT]: "import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';\nexport const subject = () => compareCodeUnits;",
      'packages/utils/src/text.ts': "import { readFileSync } from 'node:fs';\nexport const compareCodeUnits = readFileSync;",
      'packages/utils/src/io.ts': "import { writeFileSync } from 'node:fs';\nexport const write = writeFileSync;",
    });
    expect(closureViolations([SUBJECT], inputs)).toEqual(['packages/utils/src/text.ts: value-imports the I/O built-in \'node:fs\'']);
  });

  it('red: a specifier that resolves to no source is a finding, not a silent gap', () => {
    const inputs = planted({ [SUBJECT]: "import { gone } from './not-written.js';\nimport { x } from '@vibe-agent-toolkit/utils/nothing';\nexport const subject = () => [gone, x];" });
    expect(closureViolations([SUBJECT], inputs)).toEqual([
      `${SUBJECT}: imports './not-written.js', which resolves to no source the closure can follow`,
      `${SUBJECT}: imports '@vibe-agent-toolkit/utils/nothing', which names no source the closure can follow`,
    ]);
  });

  it('red: a safePath member call in a helper, and a node:path import in a resources module, are named', () => {
    const resolve = planted({
      [SUBJECT]: importHelper,
      [HELPER]: "import { safePath } from '@vibe-agent-toolkit/utils/path';\nexport const helped = (h) => safePath.resolve(h);",
      'packages/utils/src/path.ts': 'export const safePath = { resolve: (a) => a };',
    });
    expect(closureViolations([SUBJECT], resolve)).toEqual([`${HELPER}: calls \`safePath.resolve\`; every synthetic path goes through synthetic-root.ts`]);
    const nodePath = planted({ [SUBJECT]: importHelper, [HELPER]: "import { join } from 'node:path';\nexport const helped = (h) => join(h);" });
    expect(closureViolations([SUBJECT], nodePath)).toEqual([`${HELPER}: value-imports 'node:path'; every synthetic path goes through synthetic-root.ts`]);
  });

  it('green: a safePath call outside packages/resources is not a synthetic-path module', () => {
    const inputs = planted({
      [SUBJECT]: "import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';\nexport const subject = () => compareCodeUnits;",
      'packages/utils/src/text.ts': "import { safePath } from './path.js';\nexport const compareCodeUnits = (a) => safePath.join(a);",
      'packages/utils/src/path.ts': 'export const safePath = { join: (a) => a };',
    });
    expect(closureViolations([SUBJECT], inputs)).toEqual([]);
  });

  it('the closure is listed both ways: an unlisted module and a stale entry both fail', () => {
    const inputs = planted({ [SUBJECT]: importHelper, [HELPER]: 'export const helped = (h) => h;' });
    expect(closureAgainst(SUBJECT, inputs, [SUBJECT, HELPER])).toEqual({ unlisted: [], stale: [] });
    expect(closureAgainst(SUBJECT, inputs, [SUBJECT])).toEqual({ unlisted: [HELPER], stale: [] });
    expect(closureAgainst(SUBJECT, inputs, [SUBJECT, HELPER, 'packages/resources/src/projection/gone.ts'])).toEqual({ unlisted: [], stale: ['packages/resources/src/projection/gone.ts'] });
  });
});

describe('the closure check, over the real utils subpaths a subject may import', () => {
  const real: ClosureInputs = { sources: shippingCodeSources(), exportsOf: realWorkspaceExports };
  const withSubject = (body: string): ClosureInputs => ({ ...real, sources: new Map([...real.sources, [SUBJECT, body]]) });

  it('reaches ./text and ./recorded-calls through their exact subpaths, and neither holds an I/O built-in nor module state', () => {
    const inputs = withSubject("import { compareCodeUnits } from '@vibe-agent-toolkit/utils/text';\nimport { recordedCalls } from '@vibe-agent-toolkit/utils/recorded-calls';\nexport const subject = () => [compareCodeUnits, recordedCalls];");
    const { modules } = closureOf(SUBJECT, inputs);
    expect(modules).toEqual(expect.arrayContaining(['packages/utils/src/text.ts', 'packages/utils/src/compare-code-units.ts', 'packages/utils/src/recorded-calls.ts']));
    // The `./io` read path, and the fs primitives every utils read goes through: neither is reached.
    expect(modules).not.toContain('packages/utils/src/io/fs/text-file.ts');
    expect(modules).not.toContain('packages/utils/src/io/fs/primitives.ts');
    expect(closureViolations([SUBJECT], inputs)).toEqual([]);
  });

  it('red: the same subject importing the utils root barrel is named', () => {
    const inputs = withSubject("import { compareCodeUnits } from '@vibe-agent-toolkit/utils';\nexport const subject = () => compareCodeUnits;");
    expect(closureViolations([SUBJECT], inputs)).toEqual([`${SUBJECT}: imports the root barrel '@vibe-agent-toolkit/utils', whose closure holds module state; import the subpath that owns the name`]);
  });
});

describe('the closure check, over the subject modules', () => {
  const real: ClosureInputs = { sources: shippingCodeSources(), exportsOf: realWorkspaceExports };
  for (const file of SYNTHETIC_PATH_MODULES) {
    it(`${file}: exists as a shipping source`, () => {
      expect(real.sources.has(file), `${file} is not a shipping source: renamed or moved?`).toBe(true);
    });
  }
  for (const file of SUBJECT_MODULES) {
    it(`${file}: its value closure holds no I/O built-in, no module-level mutable state, no root barrel import, and no safePath call or node:path import`, () => {
      expect(closureViolations([file], real)).toEqual([]);
    });
    it(`${file}: its value closure is exactly the listed modules, both ways`, () => {
      expect(closureAgainst(file, real, ALLOWED_CLOSURE[file])).toEqual({ unlisted: [], stale: [] });
    });
  }
  for (const file of SYNTHETIC_PATH_MODULES.filter((module) => !(SUBJECT_MODULES as readonly string[]).includes(module))) {
    it(`${file}: no module in its closure under packages/resources calls a safePath member or imports node:path`, () => {
      expect(pathApiViolations([file], real)).toEqual([]);
    });
  }
});
