const MAX_DEFAULT = 15;

export function pushMru(
  paths: string[],
  next: string,
  max: number = MAX_DEFAULT,
): string[] {
  const without = paths.filter((p) => p !== next);
  return [next, ...without].slice(0, max);
}

/** Paths to show under the active row: stored MRU minus `current` (if set). */
export function recentRootsBelowCurrent(
  stored: string[],
  current: string | null,
): string[] {
  if (current === null) return stored;
  return stored.filter((p) => p !== current);
}
