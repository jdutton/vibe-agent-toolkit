/**
 * The library primitive: one call into a library whose native code or WebAssembly does its own I/O,
 * which nothing in Node sees. Each call is counted, at the path the library was given, and timed.
 */

import { performAsync } from '../place/primitives.js';
import type { IoPurpose } from '../place/purposes.js';

/** The libraries called this way. */
type IoLibrary = '@lancedb/lancedb' | 'onnxruntime-web';

/**
 * Make one call into `library`, counted as one `io.library.calls`. Its time is waiting, to the settled
 * promise, and includes what the library does on this thread before that.
 *
 * @param library - The library called
 * @param purpose - Why what it reads or writes may be outside the root
 * @param path - What it reads or writes: its database, or its own files
 * @param call - The call, and nothing else
 * @returns What `call` answered; what it throws is thrown
 */
export async function libraryCall<T>(library: IoLibrary, purpose: IoPurpose, path: string, call: () => Promise<T>): Promise<T> {
  return await performAsync(`libraryCall(${library})`, 'io.library.calls', path, purpose, call);
}
