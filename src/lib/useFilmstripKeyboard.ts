import { useEffect, useRef, type MutableRefObject } from "react";
import type { FsEntry } from "../types";
import {
  hasBlockingModifiers,
  isEditableFocused,
  nextSelectablePath,
  parseArrowStep,
  parseRatingKey,
  resolveToggleRating,
} from "./filmstripKeyboard";

/** OS-like repeat: delay before repeat starts, then interval between steps. */
const ARROW_REPEAT_INITIAL_DELAY_MS = 300;
const ARROW_REPEAT_INTERVAL_MS = 55;

export type FilmstripKeyboardSnapshot = {
  folderPath: string | null;
  entries: FsEntry[] | null;
  libraryRoot: string | null;
  imagePaths: string[];
  selectedPath: string | null;
  /** Live ratings map; read `.current.get(path)` in handlers (never copy into Records). */
  ratingMapRef: MutableRefObject<Map<string, number>>;
};

function shortcutsInactive(s: FilmstripKeyboardSnapshot): boolean {
  return (
    s.libraryRoot === null ||
    s.entries === null ||
    s.folderPath === null ||
    s.imagePaths.length === 0 ||
    s.selectedPath === null
  );
}

/**
 * Global filmstrip shortcuts: digits 0–5 (and numpad; 0 clears), arrows for prev/next image.
 * See docs/superpowers/specs/2026-03-22-rating-keyboard-shortcuts-design.md
 */
export function useFilmstripKeyboard(options: {
  snapshotRef: MutableRefObject<FilmstripKeyboardSnapshot>;
  applyRating: (path: string, stars: number) => Promise<boolean>;
  setSelectedPath: (path: string | null) => void;
}): void {
  const { snapshotRef, applyRating, setSelectedPath } = options;
  const applyRatingRef = useRef(applyRating);
  applyRatingRef.current = applyRating;
  const setSelectedPathRef = useRef(setSelectedPath);
  setSelectedPathRef.current = setSelectedPath;

  const navigationRepeatRef = useRef<{
    delayTimeout: ReturnType<typeof setTimeout> | null;
    interval: ReturnType<typeof setInterval> | null;
  }>({ delayTimeout: null, interval: null });
  /** Arrow `code` values currently held (non-repeat keydowns only). */
  const arrowsHeldRef = useRef<Set<string>>(new Set());
  const lastArrowStepRef = useRef<-1 | 1 | null>(null);

  useEffect(() => {
    const clearNavigationRepeat = () => {
      const r = navigationRepeatRef.current;
      if (r.delayTimeout !== null) clearTimeout(r.delayTimeout);
      if (r.interval !== null) clearInterval(r.interval);
      navigationRepeatRef.current = { delayTimeout: null, interval: null };
    };

    const clearArrowRepeatState = () => {
      lastArrowStepRef.current = null;
      clearNavigationRepeat();
    };

    const scheduleArrowRepeat = () => {
      clearNavigationRepeat();
      const step = lastArrowStepRef.current;
      if (step === null) return;
      navigationRepeatRef.current.delayTimeout = setTimeout(() => {
        navigationRepeatRef.current.delayTimeout = null;
        navigationRepeatRef.current.interval = setInterval(() => {
          const snap = snapshotRef.current;
          if (shortcutsInactive(snap)) return;
          const st = lastArrowStepRef.current;
          if (st === null) return;
          const nextPath = nextSelectablePath(
            snap.imagePaths,
            snap.selectedPath,
            st,
          );
          if (nextPath) setSelectedPathRef.current(nextPath);
        }, ARROW_REPEAT_INTERVAL_MS);
      }, ARROW_REPEAT_INITIAL_DELAY_MS);
    };

    const onKeyDown = (e: KeyboardEvent) => {
      const step = parseArrowStep(e);
      if (step !== null) {
        if (e.repeat) {
          e.preventDefault();
          return;
        }
        const s = snapshotRef.current;
        if (shortcutsInactive(s)) return;
        if (isEditableFocused(document.activeElement)) return;
        if (hasBlockingModifiers(e)) return;

        const next = nextSelectablePath(s.imagePaths, s.selectedPath, step);
        if (!next) return;

        e.preventDefault();
        arrowsHeldRef.current.add(e.code);
        lastArrowStepRef.current = step;
        setSelectedPathRef.current(next);
        scheduleArrowRepeat();
        return;
      }

      const s = snapshotRef.current;
      if (shortcutsInactive(s)) return;
      if (isEditableFocused(document.activeElement)) return;
      if (hasBlockingModifiers(e)) return;

      const keyRating = parseRatingKey(e);
      if (keyRating === null) return;

      const path = s.selectedPath;
      if (!path) return;

      const current = s.ratingMapRef.current.get(path) ?? 0;
      const stars =
        keyRating === 0 ? 0 : resolveToggleRating(current, keyRating);
      e.preventDefault();

      void (async () => {
        const ok = await applyRatingRef.current(path, stars);
        if (ok && stars >= 1 && stars <= 5) {
          const snap = snapshotRef.current;
          const next = nextSelectablePath(snap.imagePaths, path, 1);
          if (next) setSelectedPathRef.current(next);
        }
      })();
    };

    const onKeyUp = (e: KeyboardEvent) => {
      if (parseArrowStep(e) === null) return;
      arrowsHeldRef.current.delete(e.code);
      if (arrowsHeldRef.current.size === 0) {
        clearArrowRepeatState();
      }
    };

    const onBlur = () => {
      arrowsHeldRef.current.clear();
      clearArrowRepeatState();
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("blur", onBlur);
    return () => {
      arrowsHeldRef.current.clear();
      clearArrowRepeatState();
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [snapshotRef]);
}
