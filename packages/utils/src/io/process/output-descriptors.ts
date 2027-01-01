/** The outputs of a process that `writeOutput` writes to, by descriptor. */

/** Standard output's descriptor. */
export const STANDARD_OUTPUT = 1;
/** Standard error's descriptor. */
export const STANDARD_ERROR = 2;
/**
 * The descriptor of a child's report: the pipe its parent adds after the three standard streams
 * (`stdio[REPORT_OUTPUT]`), which nothing but the report reaches. Node marks every descriptor it was
 * started with as not to be inherited, so a process the child starts never holds it.
 */
export const REPORT_OUTPUT = 3;
