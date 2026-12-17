/**
 * The two enumerations of the stored-reduce outcomes dump, in a module of their own so the parse worker's
 * closure and the lab read them without loading the rest of the utils package.
 */

/**
 * How one demanded subject of a stored reduce was answered: served, or why it was computed. The one
 * declaration; the dump's schema in `resources` and the lab's reader of the dump both read it.
 */
export const SUBJECT_OUTCOMES = ['served', 'absent', 'changed', 'rootDependent', 'storeOff'] as const;

/** Why a subject depends on the real root's location, in the order the first reason is the one counted. The one declaration. */
export const ROOT_DEPENDENCE_ORDER = ['output', 'outside-question', 'absolute-in-write'] as const;
