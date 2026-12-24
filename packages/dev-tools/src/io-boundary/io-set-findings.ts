/** Holds the I/O set of `io-set.cjs` closed over what the published packages declare and load. */

import { appendAll } from '@vibe-agent-toolkit/utils';

import type { WorkspacePackage } from '../workspace-graph.js';

import { classifyModule, type IoSet, type ModuleColumns } from './io-set.cjs';

/** What {@link ioSetFindings} closes the set over. */
export interface IoSetInputs {
  readonly ioSet: IoSet;
  /** Every workspace package; only the published ones' dependencies are held. */
  readonly packages: readonly Pick<WorkspacePackage, 'name' | 'isPrivate' | 'manifest'>[];
  /** Every bare specifier scanned code loads, with a file that loads it (`scanSources`). */
  readonly specifiers: ReadonlyMap<string, string>;
}

/** The manifest fields whose packages a published package can load at run time. */
const RUNTIME_FIELDS = ['dependencies', 'optionalDependencies', 'peerDependencies'] as const;

/** Every name in `columns`, once per column that holds it. */
function rowsOf(columns: ModuleColumns): string[] {
  return [...columns.io, ...columns.pure, ...Object.keys(columns.perMember)];
}

/** One message per name that has more than one row. */
function repeated(table: string, rows: readonly string[]): string[] {
  const twice = new Set(rows.filter((name, index) => rows.indexOf(name) !== index));
  return [...twice].map((name) => `io-set.cjs: '${name}' has more than one row in \`${table}\`; keep the one that is true`);
}

/** Each runtime dependency of the published packages, with the packages that declare it. */
function declaredDependencies(packages: IoSetInputs['packages']): Map<string, string[]> {
  const declared = new Map<string, string[]>();
  for (const { name, manifest } of packages.filter((each) => !each.isPrivate)) {
    for (const field of RUNTIME_FIELDS) {
      for (const dependency of Object.keys((manifest[field] ?? {}) as Record<string, unknown>)) {
        declared.set(dependency, [...(declared.get(dependency) ?? []), name]);
      }
    }
  }
  return declared;
}

/** Each private workspace package that published code needs. */
function privateFindings(declared: ReadonlyMap<string, readonly string[]>, { packages, specifiers }: IoSetInputs): string[] {
  const names = new Set(packages.filter((each) => each.isPrivate).map((each) => each.name));
  const why = 'which is private, so no user can install it; move what is needed into a published package';
  return [
    ...[...declared].filter(([name]) => names.has(name)).map(([name, by]) => `${by.join(', ')}: depends on '${name}', ${why}`),
    ...[...specifiers].filter(([specifier]) => names.has(classifyModule(specifier).name)).map(([specifier, file]) => `${file}: loads '${specifier}', ${why}`),
  ];
}

/**
 * Where the I/O set is not closed, or states a package nothing uses. A published workspace package is
 * never a row: its own source is scanned.
 *
 * @returns One finding per name, each saying where it was met and what to do; empty when closed
 */
export function ioSetFindings(inputs: IoSetInputs): string[] {
  const { ioSet, packages, specifiers } = inputs;
  const workspace = new Set(packages.map((each) => each.name));
  const builtinRows = rowsOf(ioSet.builtins);
  const packageRows = rowsOf(ioSet.packages);
  const findings = [...repeated('builtins', builtinRows), ...repeated('packages', packageRows)];

  const declared = declaredDependencies(packages);
  appendAll(findings, privateFindings(declared, inputs));
  if (declared.size === 0) findings.push('io-set: no published package declares a dependency, so nothing was checked; pass the workspace packages');
  if (specifiers.size === 0) findings.push('io-set: the scanned sources load no module, so nothing was checked; pass the scan of the real sources');

  const used = new Set<string>();
  for (const [name, by] of declared) {
    used.add(name);
    if (!workspace.has(name) && !packageRows.includes(name)) {
      findings.push(`${by.join(', ')}: the dependency '${name}' is in no column of io-set.cjs; read what it does and add it to \`packages\``);
    }
  }
  for (const [specifier, file] of specifiers) {
    const { table, name } = classifyModule(specifier);
    if (table === 'packages') used.add(name);
    if (!workspace.has(name) && !(table === 'builtins' ? builtinRows : packageRows).includes(name)) {
      findings.push(`${file}: loads '${specifier}', which is in no column of io-set.cjs; read what it does and add '${name}' to \`${table}\``);
    }
  }
  for (const name of packageRows.filter((row) => !used.has(row))) {
    findings.push(`io-set.cjs: no published package depends on '${name}' and no scanned file loads it; delete its row`);
  }
  return findings;
}
