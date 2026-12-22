/**
 * Which files state which purpose, planted in memory. The real tree is held by the integration tier.
 */

import { describe, expect, it } from 'vitest';

import { purposeCallers, purposeFindings, renderPurposeCallers } from '../../src/io-boundary/purposes.js';

const PURPOSES = 'packages/utils/src/io/place/purposes.ts';
const PRESENT = 'packages/utils/src/io/fs/path-present.ts';
const FILE = 'packages/planted/src/a.ts';
const IMPORT = "import { outside } from '@vibe-agent-toolkit/utils/io';";

const REGISTRY = `export const PURPOSE_PLACES = { gitMetadata: ['host'], vatState: ['vatState'], webCheck: ['network'] } as const satisfies Places;
export type IoPurpose = keyof typeof PURPOSE_PLACES;`;

/** The io module, planted: the purposes and one function of each shape that takes one. */
const IO_MODULE: readonly (readonly [string, string])[] = [
  [PURPOSES, REGISTRY],
  [PRESENT, `import type { IoPurpose } from '../place/purposes.js';
type CalledWith = IoPurpose | null;
export function entryPresentIn(dir: string, name: string, purpose: IoPurpose | null): boolean { return true; }
export const probe = (purpose: CalledWith, dir: string): boolean => true;
export function label(text: string): string { return text; }`],
];

function planted(body: string, file = FILE): ReadonlyMap<string, string> {
  return new Map([...IO_MODULE, [file, body]]);
}

/** The purposes `body` states, in the registry's order. */
function statedIn(body: string, file = FILE): string[] {
  return Object.entries(purposeCallers(planted(body, file))).filter(([, files]) => files.includes(file)).map(([purpose]) => purpose);
}

describe('purposeCallers: a literal passed as a purpose', () => {
  it.each([
    ['a member of outside', `${IMPORT} outside.readFileSync('gitMetadata', p);`],
    ['a nested member', `${IMPORT} outside.realpathSync.native('gitMetadata', p);`],
    ['a computed member', `${IMPORT} outside['stat']('gitMetadata', p);`],
    ['a template with no expression', `${IMPORT} outside.stat(\`gitMetadata\`, p);`],
    ['outside renamed', "import { outside as away } from '@vibe-agent-toolkit/utils/io'; away.stat('gitMetadata', p);"],
    ['outside off a namespace', "import * as io from '@vibe-agent-toolkit/utils/io'; io.outside.stat('gitMetadata', p);"],
    ['outside off a dynamic import', "const io = await import('@vibe-agent-toolkit/utils/io'); io.outside.stat('gitMetadata', p);"],
    ['outside held in a const', `${IMPORT} const away = outside; away.stat('gitMetadata', p);`],
    ['a destructured member', `${IMPORT} const { stat: look } = outside; look('gitMetadata', p);`],
    ['a const holding the name', `${IMPORT} const why = 'gitMetadata' as const; outside.stat(why, p);`],
    ['a function that takes a purpose third', "import { entryPresentIn } from '../fs/path-present.js'; entryPresentIn(dir, '.git', 'gitMetadata');"],
    ['a function whose parameter type is an alias', "import { probe } from './path-present.js'; probe('gitMetadata', dir);"],
    ['a function of the same file', "import type { IoPurpose as Why } from './purposes.js'; const walk = (at: string, why: Why) => at; walk(p, 'gitMetadata');"],
    ['a parameter whose alias names a later alias', "import type { IoPurpose } from './purposes.js'; type A = B; type B = C; type C = IoPurpose; const walk = (at: string, why: A) => at; walk(p, 'gitMetadata');"],
  ])('counts %s', (_form, body) => {
    expect(statedIn(body)).toEqual(['gitMetadata']);
  });

  it('counts each branch of a choice', () => {
    expect(statedIn(`${IMPORT} outside.stat(own ? 'vatState' : 'gitMetadata', p);`)).toEqual(['gitMetadata', 'vatState']);
  });

  it.each([
    ['another argument of a purpose call', `${IMPORT} outside.writeFileSync('vatState', p, 'gitMetadata');`, ['vatState']],
    ['another argument of a purpose function', "import { entryPresentIn } from './path-present.js'; entryPresentIn('gitMetadata', 'webCheck', 'vatState');", ['vatState']],
    ['an argument of a function that takes no purpose', "import { label } from './path-present.js'; label('gitMetadata');", []],
    ['a place, a key and a comparison', "const at = { gitMetadata: 'gitMetadata' }; if (place === 'gitMetadata') log('gitMetadata');", []],
    ['a local called outside', "const outside = new Set(); outside.has('gitMetadata');", []],
    ['another package\'s outside', "import { outside } from 'elsewhere'; outside.stat('gitMetadata');", []],
    ['a local that shadows the import', `${IMPORT} function f(outside: Set<string>) { outside.has('gitMetadata'); }`, []],
    ['a type and a comment', "type A = 'gitMetadata'; // outside.stat('gitMetadata', p)", []],
    ['a purpose threaded in a variable', `${IMPORT} export function f(why: IoPurpose) { outside.stat(why, p); }`, []],
  ])('does not count %s', (_form, body, expected) => {
    expect(statedIn(body)).toEqual(expected);
  });

  it('lists every purpose in the registry order, its files sorted and once each', () => {
    const call = `${IMPORT} outside.stat('vatState', p); outside.lstat('vatState', p);`;
    const sources = new Map([...IO_MODULE, ['packages/z/src/z.ts', call], ['packages/b/src/b.ts', call]]);
    expect(Object.entries(purposeCallers(sources))).toEqual([['gitMetadata', []], ['vatState', ['packages/b/src/b.ts', 'packages/z/src/z.ts']], ['webCheck', []]]);
  });
});

describe('purposeFindings', () => {
  const recorded = { gitMetadata: [], vatState: [FILE], webCheck: [] };
  const inStep = `${IMPORT} outside.stat('vatState', p);`;

  it('is clean when the record equals the scan', () => {
    expect(purposeFindings(planted(inStep), recorded)).toEqual([]);
  });

  it('red: a new read outside the root', () => {
    expect(purposeFindings(planted(`${inStep} outside.readFileSync('gitMetadata', p);`), recorded)).toEqual([
      `${FILE}: states the purpose 'gitMetadata', which PURPOSE_CALLERS does not list; review the call, then run \`bun run io-boundary --purposes\``,
    ]);
  });

  const PASSED = ': passes a purpose that cannot be read off the source; write it as a string literal in the call';

  it.each([
    ['a parameter', `${IMPORT} export const f = (why, p) => outside.statSync(why, p);`],
    ['a parameter, through an alias of outside', `${IMPORT} const o = outside; export const f = (why, p) => o.statSync(why, p);`],
    ['a parameter, through the relative entry', "import { outside } from './io.js'; export const f = (why, p) => outside.statSync(why, p);"],
    ['one branch of a choice', `${IMPORT} outside.stat(own ? 'vatState' : why, p);`],
    ['a built text', `${IMPORT} outside.stat(\`vat${'${kind}'}\`, p);`],
    ['spread arguments', `${IMPORT} outside.stat(...args);`],
    ['a function of the io module', "import { entryPresentIn } from '@vibe-agent-toolkit/utils/io'; entryPresentIn(dir, name, why);"],
    ['a function of the io module, spread', "import { entryPresentIn } from '@vibe-agent-toolkit/utils/io'; entryPresentIn(...args);"],
  ])('red: a purpose outside the io module that cannot be read: %s', (_form, body) => {
    const found = purposeFindings(planted(body), { ...recorded, vatState: body.includes("'vatState'") ? [FILE] : [] });
    expect(found).toEqual([`${FILE}:1${PASSED}`]);
  });

  it.each([
    ['one threaded inside the io module', `${IMPORT} export const f = (why, p) => outside.statSync(why, p);`, PRESENT.replace('path-present', 'other')],
    ['no purpose, said with null', "import { entryPresentIn } from '@vibe-agent-toolkit/utils/io'; entryPresentIn(dir, name, null);", FILE],
    ['a purpose left to its default', "import { probe } from '@vibe-agent-toolkit/utils/io'; probe();", FILE],
  ])('accepts %s', (_form, body, file) => {
    expect(purposeFindings(planted(body, file), { ...recorded, vatState: [] })).toEqual([]);
  });

  it('red: a recorded caller that is gone', () => {
    expect(purposeFindings(planted(''), recorded)).toEqual([
      `${FILE}: no longer states the purpose 'vatState', which PURPOSE_CALLERS lists; run \`bun run io-boundary --purposes\``,
    ]);
  });

  it('red: the record and the registry name different purposes', () => {
    expect(purposeFindings(planted(''), { gitMetadata: [], vatState: [], gone: [] })).toEqual([
      "PURPOSE_CALLERS: lists 'gone', which is not an IoPurpose; run `bun run io-boundary --purposes`",
      "PURPOSE_CALLERS: does not list the purpose 'webCheck'; run `bun run io-boundary --purposes`",
    ]);
  });

  it('red: with no purposes to look for, it says so instead of passing', () => {
    const finding = `${PURPOSES}: no purpose names could be read from PURPOSE_PLACES, so nothing was checked`;
    expect(purposeFindings(new Map(), {})).toEqual([finding]);
    expect(() => purposeCallers(new Map())).toThrow(finding);
  });
});

describe('renderPurposeCallers', () => {
  it('writes the module the record is kept in', () => {
    const text = renderPurposeCallers({ gitMetadata: [], vatState: ['packages/b/src/b.ts', FILE] });
    expect(text).toContain('GENERATED FILE');
    expect(text.slice(text.indexOf('export const'))).toBe(`export const PURPOSE_CALLERS: PurposeCallers = {
  gitMetadata: [],
  vatState: [
    'packages/b/src/b.ts',
    '${FILE}',
  ],
};
`);
  });
});
