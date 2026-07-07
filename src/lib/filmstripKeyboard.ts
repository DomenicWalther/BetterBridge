/** True when focus is in a control where digit/arrow keys should type or move natively. */
export function isEditableFocused(activeElement: Element | null): boolean {
  if (!activeElement) return false;
  const tag = activeElement.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA") return true;
  if (activeElement instanceof HTMLElement && activeElement.isContentEditable) {
    return true;
  }
  return false;
}

export function hasBlockingModifiers(e: {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}): boolean {
  return e.shiftKey || e.ctrlKey || e.metaKey || e.altKey;
}

/** Shift alone (no ctrl/meta/alt) — the range-extend modifier for arrows. */
export function isShiftOnlyModifier(e: {
  shiftKey: boolean;
  ctrlKey: boolean;
  metaKey: boolean;
  altKey: boolean;
}): boolean {
  return e.shiftKey && !e.ctrlKey && !e.metaKey && !e.altKey;
}

/** 0 = clear; 1–5 = set/toggle per resolveToggleRating. */
const RATING_CODE_TO_STAR: Record<string, number> = {
  Digit0: 0,
  Digit1: 1,
  Digit2: 2,
  Digit3: 3,
  Digit4: 4,
  Digit5: 5,
  Numpad0: 0,
  Numpad1: 1,
  Numpad2: 2,
  Numpad3: 3,
  Numpad4: 4,
  Numpad5: 5,
};

/** Returns `0`–`5` for rating keys, or `null` if not a rating key. */
export function parseRatingKey(e: { code: string }): number | null {
  const v = RATING_CODE_TO_STAR[e.code];
  return v === undefined ? null : v;
}

export function parseArrowStep(e: { code: string }): -1 | 1 | null {
  if (e.code === "ArrowLeft" || e.code === "ArrowUp") return -1;
  if (e.code === "ArrowRight" || e.code === "ArrowDown") return 1;
  return null;
}

/** Match FilmstripThumb: same digit again clears to 0. */
export function resolveToggleRating(currentStars: number, digit: number): number {
  if (digit < 1 || digit > 5) return currentStars;
  if (currentStars === digit && digit > 0) return 0;
  return digit;
}

export function nextSelectablePath(
  imagePaths: string[],
  selectedPath: string | null,
  delta: -1 | 1,
): string | null {
  if (imagePaths.length === 0 || selectedPath === null) return null;
  const index = imagePaths.indexOf(selectedPath);
  if (index < 0) return null;
  const nextIndex = index + delta;
  if (nextIndex < 0 || nextIndex >= imagePaths.length) return null;
  return imagePaths[nextIndex] ?? null;
}

/**
 * When the focused path is no longer in the filtered view (e.g. rating no longer
 * matches), pick the next path in the **previous** view order — same as “advance
 * after triage” — not the first item in the new list.
 */
export function resolveSelectionWhenFilteredOut(
  oldViewPaths: string[],
  newViewPaths: string[],
  primaryHiddenPath: string,
): string | null {
  if (newViewPaths.length === 0) return null;
  const oldIdx = oldViewPaths.indexOf(primaryHiddenPath);
  if (oldIdx < 0) return newViewPaths[0] ?? null;
  for (let j = oldIdx + 1; j < oldViewPaths.length; j++) {
    const p = oldViewPaths[j];
    if (newViewPaths.includes(p)) return p;
  }
  for (let j = oldIdx - 1; j >= 0; j--) {
    const p = oldViewPaths[j];
    if (newViewPaths.includes(p)) return p;
  }
  return newViewPaths[0] ?? null;
}
