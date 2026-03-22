import { describe, expect, it } from "vitest";
import { sortPathsByThumbPriority } from "./thumbPriorityOrder";

describe("sortPathsByThumbPriority", () => {
  it("orders center-out from selection", () => {
    const paths = ["/a", "/b", "/c", "/d", "/e"];
    expect(sortPathsByThumbPriority(paths, "/c")).toEqual([
      "/c",
      "/d",
      "/b",
      "/e",
      "/a",
    ]);
  });

  it("falls back to input order when selection is missing", () => {
    const paths = ["/x", "/y"];
    expect(sortPathsByThumbPriority(paths, null)).toEqual(paths);
  });
});
