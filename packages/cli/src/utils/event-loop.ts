/**
 * Turning this process's event loop, for what waits on it while synchronous work holds the thread.
 */

/**
 * Let what has arrived be handled: a signal, or an end-of-file. Two turns, because the first may begin
 * after this iteration's poll phase, and the second always crosses one.
 */
export async function turnEventLoop(): Promise<void> {
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  await turn();
  await turn();
}
