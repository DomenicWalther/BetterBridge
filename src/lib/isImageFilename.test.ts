import { describe, expect, it } from "vitest";
import { isImageFilename } from "./isImageFilename";

describe("isImageFilename", () => {
  it("returns true for common raw and raster extensions (case-insensitive)", () => {
    expect(isImageFilename("vacation.CR2")).toBe(true);
    expect(isImageFilename("street.CR3")).toBe(true);
    expect(isImageFilename("roll.dng")).toBe(true);
    expect(isImageFilename("x.JPG")).toBe(true);
  });

  it("returns false when there is no extension", () => {
    expect(isImageFilename("README")).toBe(false);
  });

  it("returns false for non-image extensions", () => {
    expect(isImageFilename("notes.txt")).toBe(false);
    expect(isImageFilename("data.json")).toBe(false);
  });
});
