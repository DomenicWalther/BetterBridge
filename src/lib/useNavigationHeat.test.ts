import { act, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNavigationHeat } from "./useNavigationHeat";

describe("useNavigationHeat", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("does not set hot on first selection after null (initial folder pick)", () => {
    const { result, rerender } = renderHook(
      ({ path }: { path: string | null }) =>
        useNavigationHeat(path, { idleMs: 300 }),
      { initialProps: { path: null as string | null } },
    );

    expect(result.current).toBe(false);

    act(() => {
      rerender({ path: "/a" });
    });
    expect(result.current).toBe(false);
  });

  it("sets hot when selection changes between paths, then cold after idleMs", () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ path }: { path: string | null }) =>
        useNavigationHeat(path, { idleMs: 300 }),
      { initialProps: { path: null as string | null } },
    );

    act(() => {
      rerender({ path: "/a" });
    });
    expect(result.current).toBe(false);

    act(() => {
      rerender({ path: "/b" });
    });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(300);
    });
    expect(result.current).toBe(false);
  });

  it("resets the idle timer on each navigation so it stays hot while moving", () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook(
      ({ path }: { path: string | null }) =>
        useNavigationHeat(path, { idleMs: 300 }),
      { initialProps: { path: "/a" } },
    );

    expect(result.current).toBe(false);

    act(() => {
      rerender({ path: "/b" });
    });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe(true);

    act(() => {
      rerender({ path: "/c" });
    });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(200);
    });
    expect(result.current).toBe(true);

    act(() => {
      vi.advanceTimersByTime(100);
    });
    expect(result.current).toBe(false);
  });

  it("clears hot when selection becomes null", () => {
    vi.useFakeTimers();

    const { result, rerender } = renderHook<
      boolean,
      { path: string | null }
    >(({ path }) => useNavigationHeat(path, { idleMs: 300 }), {
      initialProps: { path: "/a" },
    });

    act(() => {
      rerender({ path: "/b" });
    });
    expect(result.current).toBe(true);

    act(() => {
      rerender({ path: null });
    });
    expect(result.current).toBe(false);
  });
});
