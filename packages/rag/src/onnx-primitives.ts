/**
 * Every call into onnxruntime-web, whose WebAssembly backend reads its own files: each is counted and
 * timed by `libraryCall`, and none of the library's objects leaves here. A model comes in as bytes, so
 * the file it is read from is VAT's own read, and results go out as copies.
 */

import { libraryCall, resolvePackage } from '@vibe-agent-toolkit/utils/io';

const LIBRARY = 'onnxruntime-web';

/** One input of a model: 64-bit integers, row by row. */
export interface ModelInput {
  readonly data: BigInt64Array;
  readonly dims: readonly number[];
}

/** A loaded model. */
export interface OnnxModel {
  /**
   * Run the model once.
   *
   * @param inputs - Its inputs by name
   * @param output - The output wanted
   * @returns A copy of that output's numbers, row by row; `undefined` when the model has none of that name
   */
  run(inputs: Readonly<Record<string, ModelInput>>, output: string): Promise<Float32Array | undefined>;
  /**
   * Free what the model holds in the WebAssembly heap, which nothing else ever does, once every run
   * under way has ended: one whose memory is freed can loop for good, and no timer could then end it.
   * A run that starts later is refused.
   */
  release(): Promise<void>;
}

/** Loads a model from its bytes, to run on `threads` WebAssembly threads. */
type OpenModel = (bytes: Uint8Array, threads: number) => Promise<OnnxModel>;

/** Where the library is, which is what it reads. */
function installedAt(): string {
  try {
    return resolvePackage(import.meta.url, LIBRARY);
  } catch (cause) {
    if ((cause as NodeJS.ErrnoException).code !== 'MODULE_NOT_FOUND') throw cause;
    throw new Error(`${LIBRARY} is not installed. Reinstall dependencies: npm install`, { cause });
  }
}

/** The parts of the library used here. */
async function imported() {
  try {
    const { env, InferenceSession, Tensor } = await import('onnxruntime-web');
    return { env, InferenceSession, Tensor };
  } catch (cause) {
    throw new Error(`${LIBRARY} is installed, but it did not load: ${String(cause)}`, { cause });
  }
}

/**
 * Load the library, on the first model and not when this package is imported.
 *
 * @returns What loads a model
 * @throws Error saying whether the library is missing or is there and did not load
 */
export async function loadOnnx(): Promise<OpenModel> {
  const path = installedAt();
  const call = <T>(made: () => Promise<T>): Promise<T> => libraryCall(LIBRARY, 'packageResolution', path, made);
  const { env, InferenceSession, Tensor } = await imported();
  return async (bytes, threads) => {
    env.wasm.numThreads = threads;
    const session = await call(() => InferenceSession.create(bytes));
    const runs = new Set<Promise<unknown>>();
    let released = false;
    const runOnce = async (inputs: Readonly<Record<string, ModelInput>>, output: string): Promise<Float32Array | undefined> => {
      const feeds = Object.fromEntries(Object.entries(inputs).map(([name, { data, dims }]) => [name, new Tensor('int64', data, dims)]));
      const result = (await call(() => session.run(feeds)))[output];
      return result && Float32Array.from(result.data as Float32Array);
    };
    return {
      run: async (inputs, output) => {
        if (released) throw new Error('The embedding provider was closed before this text was embedded.');
        const running = runOnce(inputs, output);
        runs.add(running);
        try {
          return await running;
        } finally {
          runs.delete(running);
        }
      },
      release: async () => {
        released = true;
        await Promise.allSettled(runs);
        await call(() => session.release());
      },
    };
  };
}
