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
        onExtendSelection: vi.fn(),
        isFullscreen: () => false,
        onToggleFullscreen: vi.fn(),
        onExitFullscreen: vi.fn(),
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

  it("toggles fullscreen on Space and exits on Escape when fullscreen", () => {
    const state = baseSnapshot();
    const snapshotRef = { current: state };
    const setSelectedPath = vi.fn();
    const applyRating = vi.fn().mockResolvedValue(true);
    let fullscreen = false;
    const onToggleFullscreen = vi.fn(() => {
      fullscreen = !fullscreen;
    });
    const onExitFullscreen = vi.fn(() => {
      fullscreen = false;
    });
    const onCollapseMulti = vi.fn();
    const actionsRef = {
      current: {
        isMulti: () => false,
        onNavigateGrid: vi.fn(),
        onCollapseMulti,
        onApplyGridRating: vi.fn(),
        onExtendSelection: vi.fn(),
        isFullscreen: () => fullscreen,
        onToggleFullscreen,
        onExitFullscreen,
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

    const space = new KeyboardEvent("keydown", {
      code: "Space",
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(space);
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
    expect(space.defaultPrevented).toBe(true);

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Escape",
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onExitFullscreen).toHaveBeenCalledTimes(1);
    expect(onCollapseMulti).not.toHaveBeenCalled();

    // Space with repeat must not re-toggle.
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "Space",
        bubbles: true,
        cancelable: true,
        repeat: true,
      }),
    );
    expect(onToggleFullscreen).toHaveBeenCalledTimes(1);
  });

  it("routes Shift+Arrow to onExtendSelection instead of navigation", () => {
    const state = baseSnapshot();
    const snapshotRef = { current: state };
    const setSelectedPath = vi.fn();
    const applyRating = vi.fn().mockResolvedValue(true);
    const onExtendSelection = vi.fn();
    const actionsRef = {
      current: {
        isMulti: () => false,
        onNavigateGrid: vi.fn(),
        onCollapseMulti: vi.fn(),
        onApplyGridRating: vi.fn(),
        onExtendSelection,
        isFullscreen: () => false,
        onToggleFullscreen: vi.fn(),
        onExitFullscreen: vi.fn(),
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

    const shiftRight = new KeyboardEvent("keydown", {
      code: "ArrowRight",
      shiftKey: true,
      bubbles: true,
      cancelable: true,
    });
    window.dispatchEvent(shiftRight);
    expect(onExtendSelection).toHaveBeenCalledTimes(1);
    expect(onExtendSelection).toHaveBeenCalledWith(1);
    expect(setSelectedPath).not.toHaveBeenCalled();
    expect(shiftRight.defaultPrevented).toBe(true);

    window.dispatchEvent(
      new KeyboardEvent("keyup", { code: "ArrowRight", bubbles: true }),
    );

    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "ArrowLeft",
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onExtendSelection).toHaveBeenLastCalledWith(-1);

    // Shift+Ctrl+Arrow is not the extend gesture.
    window.dispatchEvent(
      new KeyboardEvent("keyup", { code: "ArrowLeft", bubbles: true }),
    );
    window.dispatchEvent(
      new KeyboardEvent("keydown", {
        code: "ArrowRight",
        shiftKey: true,
        ctrlKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onExtendSelection).toHaveBeenCalledTimes(2);
  });

  it("repeats Shift+Arrow extension while held and stops on keyup", () => {
    vi.useFakeTimers();
    const state = baseSnapshot();
    const snapshotRef = { current: state };
    const setSelectedPath = vi.fn();
    const applyRating = vi.fn().mockResolvedValue(true);
    const onExtendSelection = vi.fn();
    const actionsRef = {
      current: {
        isMulti: () => false,
        onNavigateGrid: vi.fn(),
        onCollapseMulti: vi.fn(),
        onApplyGridRating: vi.fn(),
        onExtendSelection,
        isFullscreen: () => false,
        onToggleFullscreen: vi.fn(),
        onExitFullscreen: vi.fn(),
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
        shiftKey: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onExtendSelection).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(400);
    expect(onExtendSelection.mock.calls.length).toBeGreaterThanOrEqual(2);

    window.dispatchEvent(
      new KeyboardEvent("keyup", { code: "ArrowRight", bubbles: true }),
    );
    onExtendSelection.mockClear();
    vi.advanceTimersByTime(55 * 20);
    expect(onExtendSelection).not.toHaveBeenCalled();

    vi.useRealTimers();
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
        onExtendSelection: vi.fn(),
        isFullscreen: () => false,
        onToggleFullscreen: vi.fn(),
        onExitFullscreen: vi.fn(),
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
