import { describe, expect, it } from "vitest";
import {
  THUMBNAIL_MAX_CONCURRENT,
  withBackgroundPreviewConcurrency,
  withSelectedPreviewConcurrency,
  withThumbnailConcurrency,
} from "./mediaWorkLimiter";

describe("mediaWorkLimiter", () => {
  it("starts selected full-res before queued thumbnail work when both compete", async () => {
    const order: string[] = [];
    const releaseFns: Array<() => void> = [];

    for (let i = 0; i < THUMBNAIL_MAX_CONCURRENT; i++) {
      const p = new Promise<void>((resolve) => {
        releaseFns.push(resolve);
      });
      void withThumbnailConcurrency(async () => {
        order.push(`thumb-${i}-start`);
        await p;
        order.push(`thumb-${i}-end`);
      });
    }

    await Promise.resolve();

    const selectedP = withSelectedPreviewConcurrency(4, async () => {
      order.push("selected-full");
    });
    const extraThumb = withThumbnailConcurrency(async () => {
      order.push("thumb-extra");
    });

    await Promise.resolve();

    releaseFns[0]();

    await Promise.all([selectedP, extraThumb]);

    expect(order.indexOf("selected-full")).toBeLessThan(order.indexOf("thumb-extra"));

    for (let i = 1; i < THUMBNAIL_MAX_CONCURRENT; i++) {
      releaseFns[i]();
    }
    await Promise.resolve();
  });

  it("starts low-res thumb before queued background full-res prefetch", async () => {
    const order: string[] = [];
    const releaseFns: Array<() => void> = [];

    for (let i = 0; i < THUMBNAIL_MAX_CONCURRENT; i++) {
      const p = new Promise<void>((resolve) => {
        releaseFns.push(resolve);
      });
      void withThumbnailConcurrency(async () => {
        await p;
        order.push(`thumb-${i}`);
      });
    }

    await Promise.resolve();

    const bgP = withBackgroundPreviewConcurrency(4, async () => {
      order.push("bg-full");
    });

    await Promise.resolve();

    releaseFns[0]();

    await bgP;

    expect(order.indexOf("thumb-0")).toBeLessThan(order.indexOf("bg-full"));

    for (let i = 1; i < THUMBNAIL_MAX_CONCURRENT; i++) {
      releaseFns[i]();
    }
    await Promise.resolve();
  });

  it("when selected full-res cap is full, low-res thumbs may still run before next background prefetch", async () => {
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
