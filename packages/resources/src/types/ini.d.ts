/** The slice of `ini`'s API read here (it ships no types). */
declare module 'ini' {
	const ini: { decode(text: string): Record<string, unknown> };
	export = ini;
}
