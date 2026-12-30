/**
 * The two maps of `test/modules` that ask what a name refers to, each over every case at once, as an adopter's check.
 *
 * Integration tier: it reads the build, starts parse threads and asks git what the repository holds.
 */

import { readFileSync } from 'node:fs';

import { safePath } from '@vibe-agent-toolkit/utils';
import { describe, expect, it } from 'vitest';

import type * as Testing from '../../src/testing.js';
import { CAN_LINK, linkedAdopter, PACKAGE } from '../linked-adopter.js';
import { CALLS, FETCHES } from '../name-examples.js';

const byText = (a: string, b: string): number => (a < b ? -1 : 1);
const example = (name: string): string => readFileSync(safePath.join(PACKAGE, `test/modules/${name}.map.ts`), 'utf8');
const FILES = {
  'names.yaml': `resources:
  maps:
    fetch_uses: { module: ./tools/bare-fetch.ts, include: ['packages/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'] }
    package_uses: { module: ./tools/guarded-calls.ts, include: ['packages/**'] }
  checks:
    our-own-fetch:
      description: Requests go through the fetch of @example/net.
      sql: |
        SELECT p.path, p.line AS finding_line, COALESCE('fetch from ' || p.source, 'the global fetch') AS problem
        FROM fetch_uses__places p
        WHERE p.path NOT GLOB 'packages/net/*' AND p.source IS NOT '@example/net'
    every-fetch: { description: d, sql: "SELECT path, COALESCE(source, 'global') || ' ' || line AS found FROM fetch_uses__places" }
    every-call: { description: d, sql: "SELECT path, how || ' ' || imported || ' ' || line AS found FROM package_uses__uses" }
`,
  'tools/bare-fetch.ts': example('bare-fetch'),
  'tools/guarded-calls.ts': example('guarded-calls'),
};

const adopter = linkedAdopter(FILES);

describe.skipIf(!CAN_LINK)('a map that asks what a name refers to', () => {
  const named = (check: string, files: Readonly<Record<string, string>>): ReturnType<typeof Testing.runCheckOnFiles> =>
    adopter().testing.runCheckOnFiles({ config: adopter().urlOf('names.yaml'), check, files });

  it.each([['every-fetch', FETCHES], ['every-call', CALLS]] as const)('finds what it should in each case, and nothing else: %s', async (check, cases) => {
    const { rows, findings } = await named(check, Object.fromEntries(cases.map(([text], at) => [`packages/a/${String(at)}.ts`, text])));
    expect(findings).toStrictEqual([]);
    const found = Map.groupBy(rows as readonly { path: string; found: string }[], ({ path }) => path);
    const said = cases.map(([text], at) => [text, (found.get(`packages/a/${String(at)}.ts`) ?? []).map((row) => row.found).toSorted(byText)]);
    expect(said).toStrictEqual(cases.map(([text, each]) => [text, each.toSorted(byText)]));
  });

  it('passes the approved import of a global\'s name, and fails the rest', async () => {
    const { rows } = await named('our-own-fetch', {
      'packages/a/ok.ts': "import { fetch } from '@example/net';\nfetch('x');", 'packages/a/other.ts': "import { fetch } from 'node-fetch';\nfetch('x');", 'packages/net/io.ts': "fetch('x');",
      ...Object.fromEntries(['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs'].map((extension) => [`packages/a/x.${extension}`, "fetch('x');"])),
    });
    const bare = ['cjs', 'cts', 'js', 'jsx', 'mjs', 'mts', 'ts', 'tsx'].map((extension) => ({ path: `packages/a/x.${extension}`, finding_line: 1, problem: 'the global fetch' }));
    expect(rows.toSorted((a, b) => byText(String(a['path']), String(b['path'])))).toStrictEqual([{ path: 'packages/a/other.ts', finding_line: 2, problem: 'fetch from node-fetch' }, ...bare]);
  });
});
