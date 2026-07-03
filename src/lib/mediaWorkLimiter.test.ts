import { describe, expect, it } from "vitest";
import {
  THUMB_LANE_MAX_CONCURRENT,
  THUMBNAIL_MAX_CONCURRENT,
  withBackgroundPreviewConcurrency,
  withSelectedPreviewConcurrency,
  withThumbnailConcurrency,
} from "./mediaWorkLimiter";

describe("mediaWorkLimiter", () => {
  it("thumb lane cap leaves pool headroom for the global limit", () => {
    expect(THUMB_LANE_MAX_CONCURRENT).toBeLessThan(THUMBNAIL_MAX_CONCURRENT);
  });

  it("selected full-res starts immediately while the thumb lane is saturated", async () => {
    const order: string[] = [];
    const releaseFns: Array<() => void> = [];
    const held: Array<Promise<void>> = [];

    for (let i = 0; i < THUMB_LANE_MAX_CONCURRENT; i++) {
      const p = new Promise<void>((resolve) => {
        releaseFns.push(resolve);
      });
      held.push(
        withThumbnailConcurrency(async () => {
          order.push(`thumb-${i}-start`);
          await p;
        }),
      );
    }
    await Promise.resolve();

    // Lane is full: an extra thumb must wait…
    const extraThumb = withThumbnailConcurrency(async () => {
      order.push("thumb-extra");
    });
    await Promise.resolve();

    // …but a selected preview must not (reserved pool headroom).
    await withSelectedPreviewConcurrency(4, async () => {
      order.push("selected-full");
    });

    expect(order).toContain("selected-full");
    expect(order).not.toContain("thumb-extra");

    for (const release of releaseFns) release();
    await Promise.all(held);
    await extraThumb;

    expect(order.indexOf("selected-full")).toBeLessThan(
      order.indexOf("thumb-extra"),
    );
  });

  it("starts queued low-res thumb before queued background full-res prefetch", async () => {
    const order: string[] = [];
    const releaseFns: Array<() => void> = [];
    const held: Array<Promise<void>> = [];

    // Saturate the thumb lane and queue one more so background work must defer.
    for (let i = 0; i < THUMB_LANE_MAX_CONCURRENT; i++) {
      const p = new Promise<void>((resolve) => {
        releaseFns.push(resolve);
      });
      held.push(
        withThumbnailConcurrency(async () => {
          await p;
        }),
      );
    }
    await Promise.resolve();

    const queuedThumb = withThumbnailConcurrency(async () => {
      order.push("thumb-queued");
    });
    await Promise.resolve();

    const bgP = withBackgroundPreviewConcurrency(4, async () => {
      order.push("bg-full");
    });
    await Promise.resolve();

    releaseFns[0]();
    await Promise.all([queuedThumb, bgP]);

    expect(order.indexOf("thumb-queued")).toBeLessThan(
      order.indexOf("bg-full"),
    );

    for (let i = 1; i < releaseFns.length; i++) {
      releaseFns[i]();
    }
    await Promise.all(held);
  });

  it("urgent selected request jumps ahead of queued lane waiters", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = withSelectedPreviewConcurrency(1, async () => {
      order.push("p1");
      await firstHeld;
    });
    await Promise.resolve();

    const readAhead = withSelectedPreviewConcurrency(1, async () => {
      order.push("read-ahead");
    });
    await Promise.resolve();

    const urgent = withSelectedPreviewConcurrency(
      1,
      async () => {
        order.push("urgent");
      },
      { urgent: true },
    );
    await Promise.resolve();

    releaseFirst();
    await Promise.all([p1, readAhead, urgent]);

    expect(order.indexOf("urgent")).toBeLessThan(order.indexOf("read-ahead"));
  });

  it("when selected full-res cap is full, low-res thumbs may still run before next selected", async () => {
    const order: string[] = [];
    let releaseFirst!: () => void;
    const firstHeld = new Promise<void>((resolve) => {
      releaseFirst = resolve;
    });

    const p1 = withSelectedPreviewConcurrency(1, async () => {
      order.push("p1");
      await firstHeld;
      order.push("p1-end");
    });

    await Promise.resolve();

    const p2 = withSelectedPreviewConcurrency(1, async () => {
      order.push("p2");
    });

    await Promise.resolve();

    const thumb = withThumbnailConcurrency(async () => {
      order.push("thumb");
    });

    await Promise.resolve();

    await thumb;
    expect(order).not.toContain("p2");

    releaseFirst();
    await Promise.all([p1, p2]);

    expect(order.indexOf("thumb")).toBeLessThan(order.indexOf("p2"));
  });
});
