/** Runs what may throw, as a value. */

type Attempt<Value> = { readonly ok: true; readonly value: Value } | { readonly ok: false; readonly thrown: unknown };

export function attempt<Value>(run: () => Value): Attempt<Value> {
  try {
    return { ok: true, value: run() };
  } catch (error_) {
    return { ok: false, thrown: error_ };
  }
}
