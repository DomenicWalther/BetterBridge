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

export type FilmstripKeyboardSnapshot = {
  folderPath: string | null;
  entries: FsEntry[] | null;
  libraryRoot: string | null;
  imagePaths: string[];
  selectedPath: string | null;
  ratingByPath: Record<string, number>;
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

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const s = snapshotRef.current;
      if (shortcutsInactive(s)) return;
      if (isEditableFocused(document.activeElement)) return;
      if (hasBlockingModifiers(e)) return;

      const step = parseArrowStep(e);
      if (step !== null) {
        const next = nextSelectablePath(s.imagePaths, s.selectedPath, step);
        if (next) {
          e.preventDefault();
          setSelectedPathRef.current(next);
        }
        return;
      }

      const keyRating = parseRatingKey(e);
      if (keyRating === null) return;

      const path = s.selectedPath;
      if (!path) return;

      const current = s.ratingByPath[path] ?? 0;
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

    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [snapshotRef]);
}
