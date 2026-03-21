import { describe, expect, it } from "vitest";
import { pathBasename } from "./pathBasename";

describe("pathBasename", () => {
  it("returns the last segment for POSIX paths", () => {
    expect(pathBasename("/home/user/Photos/session")).toBe("session");
  });

  it("returns the last segment for Windows-style paths", () => {
    expect(pathBasename("C:\\Users\\me\\Pictures\\roll")).toBe("roll");
  });

  it("handles trailing separators", () => {
    expect(pathBasename("/a/b/c/")).toBe("c");
  });
});
