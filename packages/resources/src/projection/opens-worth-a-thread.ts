/**
 * The fewest members whose opens are worth a helper thread: below it, starting one costs about what
 * it saves. A module of its own so that a test can put a small tree above it.
 */
export const OPENS_WORTH_A_THREAD = 2000;
