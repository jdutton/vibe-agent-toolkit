/**
 * @vibe-agent-toolkit/utils/sqlite
 *
 * The one way VAT opens a SQLite database. Its own entry because loading `node:sqlite` prints Node's
 * experimental warning, and fails on a Node without the module: `ERR_UNKNOWN_BUILTIN_MODULE`, which a
 * caller that wants to say so catches around its own dynamic import.
 */

export { openDatabase, openMemoryDatabase } from './io/sqlite/primitives.js';
