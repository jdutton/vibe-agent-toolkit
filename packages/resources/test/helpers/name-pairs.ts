/** Whether a generated set tries each thing it varies with each other: one counter that steps two of them can tie them together. */

/**
 * @param by - Each thing the set varies, as what a program has of it
 * @returns Each pair of them whose values meet in fewer combinations than so many programs could hold, with both numbers
 */
export function pairsLeftOut<Program>(programs: readonly Program[], by: Readonly<Record<string, (program: Program) => string>>): string[] {
  const holds = (valueOf: (program: Program) => string, all: number): number => [...Map.groupBy(programs, valueOf).values()].reduce((sum, those) => sum + Math.min(those.length, all), 0);
  const things = Object.entries(by).map(([name, valueOf]) => ({ name, valueOf, all: new Set(programs.map(valueOf)).size }));
  return things.flatMap((one, index) => things.slice(index + 1).flatMap((other) => {
    const met = new Set(programs.map((program) => JSON.stringify([one.valueOf(program), other.valueOf(program)]))).size;
    const possible = Math.min(holds(one.valueOf, other.all), holds(other.valueOf, one.all));
    return met < possible ? [`${one.name} with ${other.name}: ${String(met)} of ${String(possible)}`] : [];
  }));
}
