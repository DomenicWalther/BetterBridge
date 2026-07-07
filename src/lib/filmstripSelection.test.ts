import { describe, expect, it } from "vitest"
import {
  capGridPaths,
  extendRangeSelection,
  gridDimensions,
  navigateGridIndex,
  parseGridArrowDirection,
  rangeSelectPaths,
  togglePathInOrder,
} from "./filmstripSelection"

describe("extendRangeSelection", () => {
  const paths = ["/a", "/b", "/c", "/d"]

  it("grows the range away from the anchor", () => {
    expect(extendRangeSelection(1, 1, 1, paths)).toEqual({
      paths: ["/b", "/c"],
      leadIndex: 2,
    })
    expect(extendRangeSelection(1, 2, 1, paths)).toEqual({
      paths: ["/b", "/c", "/d"],
      leadIndex: 3,
    })
  })

  it("shrinks back toward the anchor when reversing", () => {
    expect(extendRangeSelection(1, 3, -1, paths)).toEqual({
      paths: ["/b", "/c"],
      leadIndex: 2,
    })
  })

  it("crosses the anchor and extends the other way", () => {
    expect(extendRangeSelection(1, 1, -1, paths)).toEqual({
      paths: ["/a", "/b"],
      leadIndex: 0,
    })
  })

  it("clamps at both ends", () => {
    expect(extendRangeSelection(1, 3, 1, paths)).toEqual({
      paths: ["/b", "/c", "/d"],
      leadIndex: 3,
    })
    expect(extendRangeSelection(1, 0, -1, paths)).toEqual({
      paths: ["/a", "/b"],
      leadIndex: 0,
    })
  })

  it("returns null for an empty list", () => {
    expect(extendRangeSelection(0, 0, 1, [])).toBeNull()
  })
})

describe("capGridPaths", () => {
  it("preserves order and slices first N", () => {
    const p = ["/a", "/b", "/c", "/d"]
    expect(capGridPaths(p, 2)).toEqual(["/a", "/b"])
    expect(capGridPaths(p, 10)).toEqual(p)
  })

  it("returns empty when max is 0", () => {
    expect(capGridPaths(["/a"], 0)).toEqual([])
  })
})

describe("gridDimensions", () => {
  it("matches spec layouts", () => {
    expect(gridDimensions(0)).toEqual({ columns: 1, rows: 1 })
    expect(gridDimensions(1)).toEqual({ columns: 1, rows: 1 })
    expect(gridDimensions(2)).toEqual({ columns: 2, rows: 1 })
    expect(gridDimensions(3)).toEqual({ columns: 3, rows: 1 })
    expect(gridDimensions(4)).toEqual({ columns: 2, rows: 2 })
    expect(gridDimensions(5)).toEqual({ columns: 3, rows: 2 })
    expect(gridDimensions(6)).toEqual({ columns: 3, rows: 2 })
    expect(gridDimensions(7)).toEqual({ columns: 4, rows: 2 })
    expect(gridDimensions(8)).toEqual({ columns: 4, rows: 2 })
    expect(gridDimensions(9)).toEqual({ columns: 5, rows: 2 })
    expect(gridDimensions(10)).toEqual({ columns: 5, rows: 2 })
  })
})

describe("navigateGridIndex", () => {
  const cols = 3
  const len = 6

  it("moves left/right within row", () => {
    expect(navigateGridIndex(1, "left", cols, len)).toBe(0)
    expect(navigateGridIndex(1, "right", cols, len)).toBe(2)
  })

  it("clamps horizontal edges", () => {
    expect(navigateGridIndex(0, "left", cols, len)).toBe(0)
    expect(navigateGridIndex(5, "right", cols, len)).toBe(5)
  })

  it("moves up/down by column count", () => {
    expect(navigateGridIndex(4, "up", cols, len)).toBe(1)
    expect(navigateGridIndex(1, "down", cols, len)).toBe(4)
  })

  it("clamps vertical edges", () => {
    expect(navigateGridIndex(0, "up", cols, len)).toBe(0)
    expect(navigateGridIndex(4, "down", cols, len)).toBe(5)
  })
})

describe("rangeSelectPaths", () => {
  const paths = ["/0", "/1", "/2", "/3"]

  it("returns inclusive range in folder order", () => {
    expect(rangeSelectPaths(1, 3, paths)).toEqual(["/1", "/2", "/3"])
    expect(rangeSelectPaths(3, 1, paths)).toEqual(["/1", "/2", "/3"])
  })
})

describe("togglePathInOrder", () => {
  it("adds path at end when absent", () => {
    expect(togglePathInOrder(["/a"], "/b")).toEqual(["/a", "/b"])
  })

  it("removes path when present", () => {
    expect(togglePathInOrder(["/a", "/b"], "/a")).toEqual(["/b"])
  })

  it("does not empty selection", () => {
    expect(togglePathInOrder(["/a"], "/a")).toEqual(["/a"])
  })
})

describe("parseGridArrowDirection", () => {
  it("maps arrow codes", () => {
    expect(parseGridArrowDirection("ArrowLeft")).toBe("left")
    expect(parseGridArrowDirection("ArrowDown")).toBe("down")
    expect(parseGridArrowDirection("Digit1")).toBe(null)
  })
})
