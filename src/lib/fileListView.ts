import type { FsEntry } from "../types"
import type { ImageFlag } from "../types"

/** Matches Rust `set_flag` / `flag_map.flag`. */
export const FLAG_PICK = 1
export const FLAG_REJECT = 2

export type SortKey =
  | "filename-asc"
  | "filename-desc"
  | "capture-newest"
  | "capture-oldest"
  | "modified-newest"
  | "modified-oldest"
  | "rating-highest"
  | "rating-lowest"

export type ViewBuildInput = {
  images: FsEntry[]
  /** Empty = no rating filter (show all). */
  ratingActive: Set<number>
  /** Empty = no flag filter (show all). */
  flagActive: Set<"pick" | "reject" | "unflagged">
  sortKey: SortKey
  getRating: (path: string) => number
  getFlag: (path: string) => ImageFlag
  /** Required when sort is capture-*; may be empty map while loading. */
  captureByPath: Map<string, number> | null
}

export const filmstripStorageKey = (folderPath: string): string =>
  `betterbridge:filmstrip:${folderPath}`

export type PersistedFilmstripState = {
  ratingActive: number[]
  flagActive: ("pick" | "reject" | "unflagged")[]
  sortKey: SortKey
}

const SORT_KEYS: readonly SortKey[] = [
  "filename-asc",
  "filename-desc",
  "capture-newest",
  "capture-oldest",
  "modified-newest",
  "modified-oldest",
  "rating-highest",
  "rating-lowest",
]

const isSortKey = (v: unknown): v is SortKey =>
  typeof v === "string" && (SORT_KEYS as readonly string[]).includes(v)

export const serializeFilmstripState = (
  ratingActive: Set<number>,
  flagActive: Set<"pick" | "reject" | "unflagged">,
  sortKey: SortKey,
): string =>
  JSON.stringify({
    ratingActive: [...ratingActive].sort((a, b) => a - b),
    flagActive: [...flagActive],
    sortKey,
  })

export const parseFilmstripState = (
  json: string,
): PersistedFilmstripState | null => {
  try {
    const o = JSON.parse(json) as Record<string, unknown>
    const ratingActive = o.ratingActive
    const flagActive = o.flagActive
    const sortKey = o.sortKey
    if (!Array.isArray(ratingActive) || !Array.isArray(flagActive)) return null
    if (!ratingActive.every((x) => typeof x === "number" && x >= 0 && x <= 5))
      return null
    const flagsOk = flagActive.every(
      (x) => x === "pick" || x === "reject" || x === "unflagged",
    )
    if (!flagsOk) return null
    if (!isSortKey(sortKey)) return null
    return {
      ratingActive: ratingActive as number[],
      flagActive: flagActive as ("pick" | "reject" | "unflagged")[],
      sortKey,
    }
  } catch {
    return null
  }
}

function passesFilters(input: ViewBuildInput, i: number): boolean {
  const path = input.images[i].path
  const stars = input.getRating(path)
  if (input.ratingActive.size > 0 && !input.ratingActive.has(stars)) {
    return false
  }
  const fl = input.getFlag(path)
  if (input.flagActive.size > 0 && !input.flagActive.has(fl)) {
    return false
  }
  return true
}

function compareBySort(input: ViewBuildInput, ai: number, bi: number): number {
  const a = input.images[ai]
  const b = input.images[bi]
  const pa = a.path
  const pb = b.path
  const tie = pa.localeCompare(pb)

  switch (input.sortKey) {
    case "filename-asc":
      return a.name.localeCompare(b.name, undefined, { sensitivity: "base" }) || tie
    case "filename-desc":
      return b.name.localeCompare(a.name, undefined, { sensitivity: "base" }) || tie
    case "modified-newest": {
      const ma = a.modifiedUnixSecs ?? 0
      const mb = b.modifiedUnixSecs ?? 0
      return mb - ma || tie
    }
    case "modified-oldest": {
      const ma = a.modifiedUnixSecs ?? 0
      const mb = b.modifiedUnixSecs ?? 0
      return ma - mb || tie
    }
    case "rating-highest": {
      const ra = input.getRating(pa)
      const rb = input.getRating(pb)
      return rb - ra || tie
    }
    case "rating-lowest": {
      const ra = input.getRating(pa)
      const rb = input.getRating(pb)
      return ra - rb || tie
    }
    case "capture-newest": {
      const map = input.captureByPath
      const ca = map?.get(pa)
      const cb = map?.get(pb)
      const sa =
        ca === undefined ? Number.NEGATIVE_INFINITY : ca
      const sb =
        cb === undefined ? Number.NEGATIVE_INFINITY : cb
      return sb - sa || tie
    }
    case "capture-oldest": {
      const map = input.captureByPath
      const ca = map?.get(pa)
      const cb = map?.get(pb)
      const sa =
        ca === undefined ? Number.POSITIVE_INFINITY : ca
      const sb =
        cb === undefined ? Number.POSITIVE_INFINITY : cb
      return sa - sb || tie
    }
    default:
      return tie
  }
}

/** Indices into the `images` array, filtered and sorted. */
export const buildViewIndices = (input: ViewBuildInput): number[] => {
  const n = input.images.length
  const idxs: number[] = []
  for (let i = 0; i < n; i++) {
    if (passesFilters(input, i)) idxs.push(i)
  }
  idxs.sort((a, b) => compareBySort(input, a, b))
  return idxs
}

/**
 * Keeps selection when still visible; otherwise first visible.
 * When `viewPaths.length > 0`, never returns `null`.
 */
export const resolveSelectionAfterViewChange = (
  selectedPath: string | null,
  viewPaths: string[],
): string | null => {
  if (viewPaths.length === 0) return selectedPath
  if (selectedPath !== null && viewPaths.includes(selectedPath)) {
    return selectedPath
  }
  return viewPaths[0] ?? null
}

export const flagFromMaps = (
  path: string,
  flagMap: Map<string, 1 | 2>,
): ImageFlag => {
  const v = flagMap.get(path)
  if (v === FLAG_PICK) return "pick"
  if (v === FLAG_REJECT) return "reject"
  return "unflagged"
}
