/** Cap paths shown in the comparison grid (selection order preserved). */
export function capGridPaths(selectedPaths: string[], max: number): string[] {
  if (max <= 0) return []
  return selectedPaths.slice(0, max)
}

/** Row/column counts for the preview grid by number of tiles (spec layout). */
export function gridDimensions(tileCount: number): {
  columns: number
  rows: number
} {
  if (tileCount <= 0) return { columns: 1, rows: 1 }
  if (tileCount === 1) return { columns: 1, rows: 1 }
  if (tileCount === 2) return { columns: 2, rows: 1 }
  if (tileCount === 3) return { columns: 3, rows: 1 }
  if (tileCount === 4) return { columns: 2, rows: 2 }
  if (tileCount <= 6) return { columns: 3, rows: 2 }
  if (tileCount <= 8) return { columns: 4, rows: 2 }
  return { columns: 5, rows: 2 }
}

export type GridArrowDirection = "left" | "right" | "up" | "down"

/** Move active tile index; clamps at grid edges. */
export function navigateGridIndex(
  index: number,
  direction: GridArrowDirection,
  columns: number,
  length: number,
): number {
  if (length <= 0) return 0
  let next = index
  if (direction === "left") next = index - 1
  else if (direction === "right") next = index + 1
  else if (direction === "up") next = index - columns
  else if (direction === "down") next = index + columns
  return Math.max(0, Math.min(length - 1, next))
}

/** Inclusive range of paths in folder order between anchor and click indices. */
export function rangeSelectPaths(
  anchorIndex: number,
  clickIndex: number,
  imagePaths: string[],
): string[] {
  if (imagePaths.length === 0) return []
  const lo = Math.max(0, Math.min(anchorIndex, clickIndex))
  const hi = Math.max(0, Math.min(Math.max(anchorIndex, clickIndex), imagePaths.length - 1))
  return imagePaths.slice(lo, hi + 1)
}

/**
 * Shift+Arrow: move the lead end of a range selection by one step (clamped),
 * keeping the anchor fixed — so extending then reversing shrinks the range.
 */
export function extendRangeSelection(
  anchorIndex: number,
  leadIndex: number,
  step: -1 | 1,
  imagePaths: string[],
): { paths: string[]; leadIndex: number } | null {
  if (imagePaths.length === 0) return null
  const newLead = Math.max(0, Math.min(leadIndex + step, imagePaths.length - 1))
  return {
    paths: rangeSelectPaths(anchorIndex, newLead, imagePaths),
    leadIndex: newLead,
  }
}

/**
 * Toggle path membership in ordered selection. If removing would empty the set, keep `[path]` so one image stays selected.
 */
export function togglePathInOrder(
  currentOrdered: string[],
  path: string,
): string[] {
  const i = currentOrdered.indexOf(path)
  if (i >= 0) {
    const next = currentOrdered.filter((_, j) => j !== i)
    if (next.length === 0) return [path]
    return next
  }
  return [...currentOrdered, path]
}

/** Map Arrow key `code` to grid direction, or null if not an arrow. */
export function parseGridArrowDirection(code: string): GridArrowDirection | null {
  if (code === "ArrowLeft") return "left"
  if (code === "ArrowRight") return "right"
  if (code === "ArrowUp") return "up"
  if (code === "ArrowDown") return "down"
  return null
}
