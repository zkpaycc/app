export interface Phase {
  readonly name: string;
  readonly from: number;
}

export function during<T extends { readonly at: number }>(
  phases: readonly Phase[],
  name: string,
  happened: readonly T[],
): T[] {
  const index = phases.findIndex((phase) => phase.name === name);
  const from = phases[index]?.from ?? Infinity;
  const to = phases[index + 1]?.from ?? Infinity;
  return happened.filter(({ at }) => at >= from && at < to);
}
