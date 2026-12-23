/**
 * The members the loader of the vendored TypeScript omits are the `typescript` row of `io-set.ts`,
 * both ways. The compiler is the check (`bun run typecheck`), since one side is a type: a name added
 * to the row alone, or omitted alone, fails there.
 */

import { describe, expect, expectTypeOf, it } from 'vitest';

import type { TypeScriptIoMember, VendoredTypeScript } from '../../../resources/src/vendored-typescript.js';
import { IO_SET, TYPESCRIPT_IO } from '../../src/io-boundary/io-set.js';

type Row = (typeof TYPESCRIPT_IO)[number];

describe('the vendored TypeScript omits what the I/O set lists', () => {
  it('the row the scan judges by is the list compared here', () => {
    expect(IO_SET.packages.perMember['typescript']).toEqual({ io: TYPESCRIPT_IO });
  });

  it('the omitted names are the row, and none is left on the module', () => {
    expectTypeOf<TypeScriptIoMember>().toEqualTypeOf<Row>();
    expectTypeOf<Extract<keyof VendoredTypeScript, Row>>().toBeNever();
  });

  it('red: a name in the row that is not omitted, or omitted and not in the row', () => {
    // @ts-expect-error -- 'planted' is in the row alone
    expectTypeOf<TypeScriptIoMember>().toEqualTypeOf<Row | 'planted'>();
    // @ts-expect-error -- 'planted' is omitted alone
    expectTypeOf<TypeScriptIoMember | 'planted'>().toEqualTypeOf<Row>();
  });
});
