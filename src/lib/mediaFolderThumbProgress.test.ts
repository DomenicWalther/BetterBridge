import { describe, expect, it, vi } from "vitest";
import {
  getMediaFolderThumbProgress,
  resetMediaFolderThumbProgress,
  setMediaFolderThumbProgress,
  subscribeMediaFolderThumbProgress,
} from "./mediaFolderThumbProgress";

describe("mediaFolderThumbProgress", () => {
  it("updates snapshot and notifies subscribers", () => {
    resetMediaFolderThumbProgress();
    const cb = vi.fn();
    subscribeMediaFolderThumbProgress(cb);
    setMediaFolderThumbProgress({ total: 10, ready: 3 });
    expect(cb).toHaveBeenCalled();
    expect(getMediaFolderThumbProgress()).toEqual({ total: 10, ready: 3 });
    resetMediaFolderThumbProgress();
    expect(getMediaFolderThumbProgress()).toEqual({ total: 0, ready: 0 });
  });
});
