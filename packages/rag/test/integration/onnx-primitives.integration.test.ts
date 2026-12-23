/** The real library on a model of one step, written out here: nothing is downloaded. */

import { readWorkCounters } from '@vibe-agent-toolkit/utils';
import { expect, it } from 'vitest';

import { loadOnnx } from '../../src/onnx-primitives.js';

/** One field of a protobuf message: a number as it is, anything else with its length. */
function field(number: number, value: number | string | readonly Uint8Array[]): Uint8Array {
  if (typeof value === 'number') return Uint8Array.of(number << 3, value);
  const bytes = typeof value === 'string' ? Buffer.from(value) : Buffer.concat(value);
  return Buffer.concat([Uint8Array.of((number << 3) | 2, bytes.length), bytes]);
}

const FLOAT = 1;
const INT64 = 7;
/** A value of the graph: its name, and two dimensions of any size. */
const value = (name: string, type: number): Uint8Array[] => [
  field(1, name),
  field(2, [field(1, [field(1, type), field(2, [field(1, [field(2, 'a')]), field(1, [field(2, 'b')])])])]),
];
/** An ONNX model that turns the integers `x` into the floats `y`. */
const TO_FLOAT = Buffer.concat([
  field(1, 8),
  field(8, [field(2, 13)]),
  field(7, [
    field(1, [field(1, 'x'), field(2, 'y'), field(4, 'Cast'), field(5, [field(1, 'to'), field(3, FLOAT), Uint8Array.of(0xa0, 0x01, 2)])]),
    field(2, 'g'),
    field(11, value('x', INT64)),
    field(12, value('y', FLOAT)),
  ]),
]);

it('runs a model given as bytes, hands back copies, and counts each call into the library', async () => {
  const calls = (): number => readWorkCounters()['io.library.calls'];
  const before = calls();
  const model = await (await loadOnnx())(TO_FLOAT, 1);
  const input = (...numbers: number[]): { x: { data: BigInt64Array; dims: number[] } } => ({ x: { data: BigInt64Array.from(numbers, BigInt), dims: [1, numbers.length] } });

  const first = await model.run(input(1, 2, 3), 'y');
  expect(await model.run(input(7, 8, 9), 'y')).toEqual(Float32Array.of(7, 8, 9));
  expect(await model.run(input(0), 'z')).toBeUndefined();
  await model.release();

  expect(first).toEqual(Float32Array.of(1, 2, 3));
  expect(calls() - before).toBe(5);
});
