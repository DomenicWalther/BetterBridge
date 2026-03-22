import { renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  useFilmstripKeyboard,
  type FilmstripKeyboardSnapshot,
} from "./useFilmstripKeyboard";

const baseSnapshot = (): FilmstripKeyboardSnapshot => ({
  folderPath: "/f",
  entries: [],
  libraryRoot: "/lib",
  imagePaths: ["/a", "/b", "/c"],
  selectedPath: "/a",
  ratingMapRef: { current: new Map<string, number>() },
});

describe("useFilmstripKeyboard", () => {
  it("ignores browser key repeat (repeat=true) for arrow navigation", () => {
    const state = baseSnapshot();
    const snapshotRef = { current: state };
    const setSelectedPath = vi.fn((path: string | null) => {
      state.selectedPath = path;
    });
    const applyRating = vi.fn().mockResolvedValue(true);
    const actionsRef = {
      current: {
        isMulti: () => false,
        onNavigateGrid: vi.fn(),
        onCollapseMulti: vi.fn(),
        onApplyGridRating: vi.fn(),
      },
    };

    renderHook(() =>
      useFilmstripKeyboard({
        snapshotRef,
        actionsRef,
        applyRating,
        setSelectedPath,
      }),
    );

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "ArrowRight",
        bubbles: true,
        cancelable: true,
        repeat: false,
      }),
    );
    expect(setSelectedPath).toHaveBeenCalledTimes(1);
    expect(setSelectedPath).toHaveBeenCalledWith("/b");

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "ArrowRight",
        bubbles: true,
        cancelable: true,
        repeat: true,
      }),
    );
    expect(setSelectedPath).toHaveBeenCalledTimes(1);
  });

  it("clears scheduled arrow repeat on keyup so navigation does not continue", () => {
    vi.useFakeTimers();
    const state = baseSnapshot();
    const snapshotRef = { current: state };
    const setSelectedPath = vi.fn((path: string | null) => {
      state.selectedPath = path;
    });
    const applyRating = vi.fn().mockResolvedValue(true);
    const actionsRef = {
      current: {
        isMulti: () => false,
        onNavigateGrid: vi.fn(),
        onCollapseMulti: vi.fn(),
        onApplyGridRating: vi.fn(),
      },
    };

    renderHook(() =>
      useFilmstripKeyboard({
        snapshotRef,
        actionsRef,
        applyRating,
        setSelectedPath,
      }),
    );

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "ArrowRight",
        bubbles: true,
        cancelable: true,
        repeat: false,
      }),
    );
    expect(setSelectedPath).toHaveBeenLastCalledWith("/b");
    setSelectedPath.mockClear();

    vi.advanceTimersByTime(400);
    expect(setSelectedPath.mock.calls.length).toBeGreaterThanOrEqual(1);

    window.dispatchEvent(
      new KeyboardEvent("keyup", {
        code: "ArrowRight",
        bubbles: true,
      }),
    );
    setSelectedPath.mockClear();
    vi.advanceTimersByTime(55 * 20);
    expect(setSelectedPath).not.toHaveBeenCalled();

    vi.useRealTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });
});
