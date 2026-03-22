/**
 * Center-out order from the current selection: selected, +1, -1, +2, -2, …
 * so nearby filmstrip thumbs fill before distant ones.
 */
export const sortPathsByThumbPriority = (
  paths: string[],
  selectedPath: string | null,
): string[] => {
  if (paths.length === 0) return [];
  if (!selectedPath) return [...paths];
  const idx = paths.indexOf(selectedPath);
  if (idx < 0) return [...paths];
  const out: string[] = [];
  out.push(paths[idx]);
  for (let d = 1; d < paths.length; d++) {
    const r = idx + d;
    const l = idx - d;
    if (r < paths.length) out.push(paths[r]);
    if (l >= 0) out.push(paths[l]);
  }
  return out;
};
