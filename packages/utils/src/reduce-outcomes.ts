/**
 * The two enumerations of the stored-reduce outcomes dump, in a module of their own that imports nothing,
 * so the dump's schema in `resources` and the lab's reader of the dump read one declaration. The lab cannot
 * read the schema itself: `resources` is only a development dependency of the lab, so an installed lab has
 * no `resources` to load; it restates the dump's shape beside these two enumerations.
 */

/**
 * How one demanded subject of a stored reduce was answered: served, or why it was computed. The one
 * declaration; the dump's schema in `resources` and the lab's reader of the dump both read it.
 */
export const SUBJECT_OUTCOMES = ['served', 'absent', 'changed', 'rootDependent', 'storeOff'] as const;

/** Why a subject depends on the real root's location, in the order the first reason is the one counted. The one declaration. */
export const ROOT_DEPENDENCE_ORDER = ['output', 'outside-question', 'absolute-in-write'] as const;
