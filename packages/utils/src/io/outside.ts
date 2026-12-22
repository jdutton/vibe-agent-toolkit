/**
 * `outside.*`: the io operations a caller makes outside the root ON PURPOSE. Each is the ordinary
 * primitive of the same name with a REQUIRED first `purpose: IoPurpose`, no default: it is
 * performed and counted exactly as the ordinary call, and a place outside the purpose's places
 * counts `io.place.purposeMismatch` (never `io.place.unintended`). A purpose call that lands inside
 * the root counts by its inside place. Counting only: nothing is refused.
 *
 * The filesystem operations today; each io area's purpose variants join this one object.
 */

import { outsideFs } from './fs/primitives.js';

/** The purpose-taking io operations: `outside.readFileSync('vatState', path)`. */
export const outside = Object.freeze({ ...outsideFs });
