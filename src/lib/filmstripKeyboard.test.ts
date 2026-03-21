import { describe, expect, it } from "vitest";
import {
  hasBlockingModifiers,
  isEditableFocused,
  nextSelectablePath,
  parseArrowStep,
  parseRatingKey,
  resolveToggleRating,
} from "./filmstripKeyboard";

describe("filmstripKeyboard", () => {
  it("parseRatingKey maps Digit0, Digit3, and Numpad3", () => {
    expect(parseRatingKey({ code: "Digit0" })).toBe(0);
    expect(parseRatingKey({ code: "Numpad0" })).toBe(0);
    expect(parseRatingKey({ code: "Digit3" })).toBe(3);
    expect(parseRatingKey({ code: "Numpad3" })).toBe(3);
    expect(parseRatingKey({ code: "Digit6" })).toBeNull();
  });

  it("parseArrowStep maps four arrows", () => {
    expect(parseArrowStep({ code: "ArrowLeft" })).toBe(-1);
    expect(parseArrowStep({ code: "ArrowUp" })).toBe(-1);
    expect(parseArrowStep({ code: "ArrowRight" })).toBe(1);
    expect(parseArrowStep({ code: "ArrowDown" })).toBe(1);
    expect(parseArrowStep({ code: "Space" })).toBeNull();
  });

  it("resolveToggleRating clears when same digit", () => {
    expect(resolveToggleRating(3, 3)).toBe(0);
    expect(resolveToggleRating(0, 3)).toBe(3);
  });

  it("nextSelectablePath does not wrap and steps in the middle", () => {
    const paths = ["/a", "/b", "/c"];
    expect(nextSelectablePath(paths, "/a", -1)).toBeNull();
    expect(nextSelectablePath(paths, "/c", 1)).toBeNull();
    expect(nextSelectablePath(paths, "/a", 1)).toBe("/b");
    expect(nextSelectablePath(paths, "/b", -1)).toBe("/a");
  });

  it("hasBlockingModifiers", () => {
    expect(
      hasBlockingModifiers({
        shiftKey: false,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      }),
    ).toBe(false);
    expect(
      hasBlockingModifiers({
        shiftKey: true,
        ctrlKey: false,
        metaKey: false,
        altKey: false,
      }),
    ).toBe(true);
  });

  it("isEditableFocused detects input and textarea", () => {
    const input = document.createElement("input");
    document.body.appendChild(input);
    input.focus();
    expect(isEditableFocused(document.activeElement)).toBe(true);
    input.remove();

    const ta = document.createElement("textarea");
    document.body.appendChild(ta);
    ta.focus();
    expect(isEditableFocused(document.activeElement)).toBe(true);
    ta.remove();
  });
});
