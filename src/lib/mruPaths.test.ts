import { describe, expect, it } from "vitest";
import { pushMru, recentRootsBelowCurrent } from "./mruPaths";

describe("pushMru", () => {
  it("moves next to front and dedupes", () => {
    expect(pushMru(["/b", "/a"], "/a", 15)).toEqual(["/a", "/b"]);
  });

  it("truncates to max", () => {
    const input = Array.from({ length: 15 }, (_, i) => `/p${i}`);
    const next = "/new";
    const out = pushMru(input, next, 15);
    expect(out).toHaveLength(15);
    expect(out[0]).toBe("/new");
  });
});

describe("recentRootsBelowCurrent", () => {
  it("excludes current from ordered list", () => {
    expect(recentRootsBelowCurrent(["/a", "/b", "/c"], "/b")).toEqual([
      "/a",
      "/c",
    ]);
  });

  it("returns full list when current is null", () => {
    expect(recentRootsBelowCurrent(["/a"], null)).toEqual(["/a"]);
  });
});
