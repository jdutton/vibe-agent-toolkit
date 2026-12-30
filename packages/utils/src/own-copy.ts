/**
 * A string cut from a text, as a string of its own.
 *
 * V8 answers `slice`, `split` or a regex match of 13 characters or more with a view of the string
 * it was cut from, which keeps the whole of it in memory. So a row, a finding or any other record
 * that outlives its file holds that file's text, and a run over a tree holds the tree's. Copy the
 * string where such a record is made. A string that came from a worker thread or out of
 * `JSON.parse` is a copy already: `structuredClone` writes it anew as a message to a thread does.
 *
 * @param cut - The string, perhaps a view of a longer one
 * @returns The same characters, holding nothing else
 */
export function ownCopy(cut: string): string {
  return structuredClone(cut);
}
