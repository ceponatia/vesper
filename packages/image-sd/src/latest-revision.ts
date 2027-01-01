/** Choose the highest revision per id, retaining the first entry on a tie. */
export function latestByIdOf<T extends { id: string; revision: number }>(entries: readonly T[]): Map<string, T> {
  const latest = new Map<string, T>();
  for (const entry of entries) {
    const current = latest.get(entry.id);
    if (current === undefined || entry.revision > current.revision) latest.set(entry.id, entry);
  }
  return latest;
}
