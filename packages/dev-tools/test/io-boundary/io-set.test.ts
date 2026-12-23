/**
 * The I/O set is closed: every dependency and every loaded module is in exactly one column.
 * Manifests, specifiers and columns are planted; the real tree is held by the integration tier.
 */

import { describe, expect, it } from 'vitest';

import { ioSetFindings, type IoSetInputs } from '../../src/io-boundary/io-set-findings.js';
import { classifyModule, IO_SET, type IoSet, memberDoesIo, type MemberRule } from '../../src/io-boundary/io-set.cjs';

const FILE = 'packages/planted/src/a.ts';

const PLANTED_SET: IoSet = {
  builtins: { io: ['fs'], pure: ['path'], perMember: { os: { io: ['homedir'] } } },
  packages: { io: ['which'], pure: ['zod'], perMember: { typescript: { io: ['sys'] } } },
  globals: ['fetch'],
};

/** A closed plant: every row used, every name classified. */
const CLOSED: IoSetInputs = {
  ioSet: PLANTED_SET,
  packages: [
    { name: '@planted/a', isPrivate: false, manifest: { dependencies: { zod: '^3', '@planted/b': 'workspace:*' }, peerDependencies: { which: '^5' } } },
    { name: '@planted/b', isPrivate: false, manifest: {} },
    { name: '@planted/tools', isPrivate: true, manifest: { dependencies: { 'private-only': '^1' } } },
  ],
  specifiers: new Map([['node:fs', FILE], ['node:os', FILE], ['typescript', FILE], ['@planted/b/sub', FILE]]),
};

describe('ioSetFindings', () => {
  it('is clean when every name is in one column; a private package and a workspace package need no row', () => {
    expect(ioSetFindings(CLOSED)).toEqual([]);
  });

  it.each(['dependencies', 'optionalDependencies', 'peerDependencies'])('red: a published %s entry in no column', (field) => {
    const packages = [...CLOSED.packages, { name: '@planted/c', isPrivate: false, manifest: { [field]: { axios: '^1' } } }];
    expect(ioSetFindings({ ...CLOSED, packages })).toEqual([
      "@planted/c: the dependency 'axios' is in no column of io-set.cjs; read what it does and add it to `packages`",
    ]);
  });

  it.each([
    ['node:inspector', 'inspector', 'builtins'],
    ['inspector', 'inspector', 'builtins'],
    ['node:path/posix', 'path/posix', 'builtins'],
    ['axios/lib/x.js', 'axios', 'packages'],
    ['@scope/pkg/sub', '@scope/pkg', 'packages'],
    ['https://example.com/x.js', 'https:', 'packages'],
  ])('red: loading %s, in no column', (specifier, name, table) => {
    const specifiers = new Map([...CLOSED.specifiers, [specifier, FILE]]);
    expect(ioSetFindings({ ...CLOSED, specifiers })).toEqual([
      `${FILE}: loads '${specifier}', which is in no column of io-set.cjs; read what it does and add '${name}' to \`${table}\``,
    ]);
  });

  it('red: a published package that needs a private one, which no user can install', () => {
    const packages = [...CLOSED.packages, { name: '@planted/c', isPrivate: false, manifest: { dependencies: { '@planted/tools': 'workspace:*' } } }];
    const specifiers = new Map([...CLOSED.specifiers, ['@planted/tools/sub', FILE]]);
    const why = 'which is private, so no user can install it; move what is needed into a published package';
    expect(ioSetFindings({ ...CLOSED, packages, specifiers })).toEqual([`@planted/c: depends on '@planted/tools', ${why}`, `${FILE}: loads '@planted/tools/sub', ${why}`]);
  });

  it.each([
    ['io and pure', { ...PLANTED_SET, packages: { ...PLANTED_SET.packages, pure: ['zod', 'which'] } }, 'which', 'packages'],
    ['io and perMember', { ...PLANTED_SET, builtins: { ...PLANTED_SET.builtins, io: ['fs', 'os'] } }, 'os', 'builtins'],
  ])('red: a name in two columns, %s', (_where, ioSet, name, table) => {
    expect(ioSetFindings({ ...CLOSED, ioSet })).toEqual([`io-set.cjs: '${name}' has more than one row in \`${table}\`; keep the one that is true`]);
  });

  it('red: a package row nothing declares or loads', () => {
    const ioSet = { ...PLANTED_SET, packages: { ...PLANTED_SET.packages, pure: ['zod', 'left-pad'] } };
    expect(ioSetFindings({ ...CLOSED, ioSet })).toEqual([
      "io-set.cjs: no published package depends on 'left-pad' and no scanned file loads it; delete its row",
    ]);
  });

  it('red: empty inputs are a finding, not a pass', () => {
    const findings = ioSetFindings({ ...CLOSED, packages: [], specifiers: new Map() });
    expect(findings).toContain('io-set: no published package declares a dependency, so nothing was checked; pass the workspace packages');
    expect(findings).toContain('io-set: the scanned sources load no module, so nothing was checked; pass the scan of the real sources');
  });
});

describe('the real set', () => {
  it('has no name in two columns', () => {
    expect(ioSetFindings({ ...CLOSED, ioSet: IO_SET }).filter((finding) => finding.includes('more than one row'))).toEqual([]);
  });

  it.each([
    ['fs', 'builtins', 'fs', 'io'],
    ['node:fs/promises', 'builtins', 'fs/promises', 'io'],
    ['node:dns/promises', 'builtins', 'dns/promises', 'io'],
    ['node:path', 'builtins', 'path', 'pure'],
    ['node:unknown-to-this-runtime', 'builtins', 'unknown-to-this-runtime', undefined],
    ['glob/raw', 'packages', 'glob', 'io'],
    ['@lancedb/lancedb', 'packages', '@lancedb/lancedb', 'io'],
    ['nobody-knows', 'packages', 'nobody-knows', undefined],
  ])('classifies %s', (specifier, table, name, rule) => {
    expect(classifyModule(specifier)).toEqual({ table, name, rule });
  });

  it.each([
    ['node:os', 'homedir', true],
    ['node:os', 'platform', false],
    ['node:module', 'isBuiltin', false],
    ['node:module', 'somethingNew', true],
    ['node:v8', 'getHeapStatistics', false],
    ['node:v8', 'writeHeapSnapshot', true],
    ['node:process', 'cwd', true],
    ['node:process', 'exit', false],
    ['node:process', 'somethingNew', true],
    ['typescript', 'sys', true],
    ['typescript', 'factory', false],
  ])('judges %s#%s: %s', (specifier, member, io) => {
    expect(memberDoesIo(classifyModule(specifier).rule as MemberRule, member)).toBe(io);
  });
});
