import { describe, expect, it } from "vitest"
import type { FsEntry } from "../types"
import {
  buildViewIndices,
  FLAG_PICK,
  FLAG_REJECT,
  flagFromMaps,
  parseFilmstripState,
  resolveSelectionAfterViewChange,
  serializeFilmstripState,
  type ViewBuildInput,
} from "./fileListView"

const img = (name: string, path: string, mtime = 100): FsEntry => ({
  name,
  path,
  isDirectory: false,
  modifiedUnixSecs: mtime,
})

const baseInput = (
  images: FsEntry[],
  overrides: Partial<ViewBuildInput> = {},
): ViewBuildInput => ({
  images,
  ratingActive: new Set(),
  flagActive: new Set(),
  sortKey: "filename-asc",
  getRating: () => 0,
  getFlag: () => "unflagged",
  captureByPath: new Map(),
  ...overrides,
})

describe("buildViewIndices", () => {
  it("filters by rating OR within dimension", () => {
    const images = [img("a.jpg", "/a", 1), img("b.jpg", "/b", 2)]
    const ix = buildViewIndices(
      baseInput(images, {
        ratingActive: new Set([0]),
        getRating: (p) => (p === "/a" ? 0 : 5),
      }),
    )
    expect(ix).toEqual([0])
  })

  it("ANDs rating and flag filters", () => {
    const images = [img("a.jpg", "/a"), img("b.jpg", "/b")]
    const ix = buildViewIndices(
      baseInput(images, {
        ratingActive: new Set([3]),
        flagActive: new Set(["pick"]),
        getRating: (p) => (p === "/a" ? 3 : 3),
        getFlag: (p) => (p === "/a" ? "pick" : "unflagged"),
      }),
    )
    expect(ix).toEqual([0])
  })

  it("sorts filename desc", () => {
    const images = [img("a.jpg", "/a"), img("b.jpg", "/b")]
    const ix = buildViewIndices(
      baseInput(images, { sortKey: "filename-desc" }),
    )
    expect(ix.map((i) => images[i].name)).toEqual(["b.jpg", "a.jpg"])
  })
})

describe("resolveSelectionAfterViewChange", () => {
  it("keeps selection when still in view", () => {
    expect(
      resolveSelectionAfterViewChange("/b", ["/a", "/b", "/c"]),
    ).toBe("/b")
  })

  it("falls back to first visible", () => {
    expect(resolveSelectionAfterViewChange("/x", ["/a", "/b"])).toBe("/a")
  })

  it("never returns null when view non-empty", () => {
    expect(resolveSelectionAfterViewChange(null, ["/a"])).toBe("/a")
  })
})

describe("flagFromMaps", () => {
  it("maps rust flag bytes", () => {
    const m = new Map<string, 1 | 2>([["/p", FLAG_PICK]])
    expect(flagFromMaps("/p", m)).toBe("pick")
    m.set("/p", FLAG_REJECT)
    expect(flagFromMaps("/p", m)).toBe("reject")
    m.delete("/p")
    expect(flagFromMaps("/p", m)).toBe("unflagged")
  })
})

describe("persisted state", () => {
  it("round-trips", () => {
    const s = serializeFilmstripState(
      new Set([0, 3]),
      new Set(["pick", "unflagged"]),
      "rating-highest",
    )
    const p = parseFilmstripState(s)
    expect(p?.sortKey).toBe("rating-highest")
    expect(p?.ratingActive).toEqual([0, 3])
    expect(p?.flagActive).toEqual(["pick", "unflagged"])
  })
})
