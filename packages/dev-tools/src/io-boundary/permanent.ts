/**
 * The uses of the I/O set that stay outside the io module. Written by hand, held both ways by
 * `entries.ts`: an entry needs its use, and a "(permanent exception)" heading in
 * `docs/contributing/debt.md`. An entry may be added: its reason is judged in review, not by a check.
 */

import type { PermanentEntry } from './entries.js';

const LANCEDB = "LanceDB's native addon does its own I/O (permanent exception)";
const ONNX = 'onnxruntime-web reads its own files (permanent exception)';

export const IO_BOUNDARY_PERMANENT: readonly PermanentEntry[] = [
  { file: 'packages/rag-lancedb/src/lancedb-primitives.ts', kind: 'package', member: '@lancedb/lancedb', reason: 'the addon opens its own files', debt: LANCEDB },
  { file: 'packages/rag/src/onnx-primitives.ts', kind: 'package', member: 'onnxruntime-web', reason: 'the library reads its own WebAssembly files', debt: ONNX },
];
