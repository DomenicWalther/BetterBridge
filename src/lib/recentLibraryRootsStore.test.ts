import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockGet = vi.fn();
const mockSet = vi.fn();
const mockLoad = vi.fn();

vi.mock("@tauri-apps/plugin-store", () => ({
  Store: {
    load: (...args: unknown[]) => mockLoad(...args),
  },
}));

describe("recentLibraryRootsStore", () => {
  beforeEach(() => {
    vi.resetModules();
    mockGet.mockReset();
    mockSet.mockReset();
    mockLoad.mockReset();
    mockLoad.mockResolvedValue({
      get: mockGet,
      set: mockSet,
    });
  });

  afterEach(() => {
    vi.resetModules();
  });

  it("loadRecentRoots returns empty array when key missing", async () => {
    mockGet.mockResolvedValue(undefined);
    const { loadRecentRoots } = await import("./recentLibraryRootsStore");
    const out = await loadRecentRoots();
    expect(out).toEqual([]);
    expect(mockGet).toHaveBeenCalledWith("recentLibraryRoots");
  });

  it("loadRecentRoots filters non-strings", async () => {
    mockGet.mockResolvedValue(["/a", 1, "/b", null]);
    const { loadRecentRoots } = await import("./recentLibraryRootsStore");
    const out = await loadRecentRoots();
    expect(out).toEqual(["/a", "/b"]);
  });

  it("saveRecentRoots sets key with paths", async () => {
    const { saveRecentRoots } = await import("./recentLibraryRootsStore");
    await saveRecentRoots(["/x", "/y"]);
    expect(mockSet).toHaveBeenCalledWith("recentLibraryRoots", ["/x", "/y"]);
  });
});
