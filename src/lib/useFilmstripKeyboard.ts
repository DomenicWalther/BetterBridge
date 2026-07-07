import { useEffect, useRef, type MutableRefObject } from "react"
import type { FsEntry } from "../types"
import {
  parseGridArrowDirection,
  type GridArrowDirection,
} from "./filmstripSelection"
import {
  hasBlockingModifiers,
  isEditableFocused,
  isShiftOnlyModifier,
  nextSelectablePath,
  parseArrowStep,
  parseRatingKey,
  resolveToggleRating,
} from "./filmstripKeyboard"

/** OS-like repeat: delay before repeat starts, then interval between steps. */
const ARROW_REPEAT_INITIAL_DELAY_MS = 300
const ARROW_REPEAT_INTERVAL_MS = 55

export type FilmstripKeyboardSnapshot = {
  folderPath: string | null
  entries: FsEntry[] | null
  libraryRoot: string | null
  imagePaths: string[]
  /** Primary path for single-select navigation; when multi-select, the active tile path. */
  selectedPath: string | null
  /** Live ratings map; read `.current.get(path)` in handlers (never copy into Records). */
  ratingMapRef: MutableRefObject<Map<string, number>>
}

/** Comparison grid: navigation, collapse, batch rating (wired from FileList). */
export type FilmstripKeyboardActions = {
  isMulti: () => boolean
  onNavigateGrid: (direction: GridArrowDirection) => void
  onCollapseMulti: () => void
  onApplyGridRating: (stars: number) => void
  /** Shift+Arrow: extend range selection by one step from the anchor. */
  onExtendSelection: (step: -1 | 1) => void
  /** Fullscreen loupe (Spacebar): navigation/rating shortcuts stay active inside it. */
  isFullscreen: () => boolean
  onToggleFullscreen: () => void
  onExitFullscreen: () => void
}

function shortcutsInactive(s: FilmstripKeyboardSnapshot): boolean {
  return (
    s.libraryRoot === null ||
    s.entries === null ||
    s.folderPath === null ||
    s.imagePaths.length === 0 ||
    s.selectedPath === null
  )
}

/**
 * Global filmstrip shortcuts: digits 0–5 (and numpad; 0 clears), arrows for prev/next image,
 * or comparison grid navigation when multi-select.
 */
export function useFilmstripKeyboard(options: {
  snapshotRef: MutableRefObject<FilmstripKeyboardSnapshot>
  actionsRef: MutableRefObject<FilmstripKeyboardActions | null>
  applyRating: (path: string, stars: number) => Promise<boolean>
  setSelectedPath: (path: string | null) => void
}): void {
  const { snapshotRef, actionsRef, applyRating, setSelectedPath } = options
  const applyRatingRef = useRef(applyRating)
  applyRatingRef.current = applyRating
  const setSelectedPathRef = useRef(setSelectedPath)
  setSelectedPathRef.current = setSelectedPath

  /** Single chained timeout (initial delay + repeat); cleared on keyup so no extra tick runs. */
  const navigationRepeatRef = useRef<{
    repeatTimeout: ReturnType<typeof setTimeout> | null
  }>({ repeatTimeout: null })
  /** Arrow `code` values currently held (non-repeat keydowns only). */
  const arrowsHeldRef = useRef<Set<string>>(new Set())
  const lastArrowStepRef = useRef<-1 | 1 | null>(null)
  const lastGridDirectionRef = useRef<GridArrowDirection | null>(null)
  const lastExtendStepRef = useRef<-1 | 1 | null>(null)

  useEffect(() => {
    const clearNavigationRepeat = () => {
      const r = navigationRepeatRef.current
      if (r.repeatTimeout !== null) clearTimeout(r.repeatTimeout)
      navigationRepeatRef.current = { repeatTimeout: null }
    }

    const clearArrowRepeatState = () => {
      lastArrowStepRef.current = null
      lastGridDirectionRef.current = null
      lastExtendStepRef.current = null
      clearNavigationRepeat()
    }

    const scheduleFilmstripArrowRepeat = () => {
      clearNavigationRepeat()
      const step = lastArrowStepRef.current
      if (step === null) return
      const tick = () => {
        if (arrowsHeldRef.current.size === 0) return
        const snap = snapshotRef.current
        if (!shortcutsInactive(snap)) {
          const st = lastArrowStepRef.current
          if (st !== null) {
            const nextPath = nextSelectablePath(
              snap.imagePaths,
              snap.selectedPath,
              st,
            )
            if (nextPath) setSelectedPathRef.current(nextPath)
          }
        }
        navigationRepeatRef.current.repeatTimeout = setTimeout(
          tick,
          ARROW_REPEAT_INTERVAL_MS,
        )
      }
      navigationRepeatRef.current.repeatTimeout = setTimeout(
        tick,
        ARROW_REPEAT_INITIAL_DELAY_MS,
      )
    }

    const scheduleGridArrowRepeat = () => {
      clearNavigationRepeat()
      const dir = lastGridDirectionRef.current
      if (dir === null) return
      const tick = () => {
        if (arrowsHeldRef.current.size === 0) return
        const snap = snapshotRef.current
        if (!shortcutsInactive(snap)) {
          const actions = actionsRef.current
          if (actions?.isMulti()) {
            const d = lastGridDirectionRef.current
            if (d !== null) actions.onNavigateGrid(d)
          }
        }
        navigationRepeatRef.current.repeatTimeout = setTimeout(
          tick,
          ARROW_REPEAT_INTERVAL_MS,
        )
      }
      navigationRepeatRef.current.repeatTimeout = setTimeout(
        tick,
        ARROW_REPEAT_INITIAL_DELAY_MS,
      )
    }

    const scheduleExtendArrowRepeat = () => {
      clearNavigationRepeat()
      if (lastExtendStepRef.current === null) return
      const tick = () => {
        if (arrowsHeldRef.current.size === 0) return
        const snap = snapshotRef.current
        if (!shortcutsInactive(snap)) {
          const st = lastExtendStepRef.current
          if (st !== null) actionsRef.current?.onExtendSelection(st)
        }
        navigationRepeatRef.current.repeatTimeout = setTimeout(
          tick,
          ARROW_REPEAT_INTERVAL_MS,
        )
      }
      navigationRepeatRef.current.repeatTimeout = setTimeout(
        tick,
        ARROW_REPEAT_INITIAL_DELAY_MS,
      )
    }

    const onKeyDown = (e: KeyboardEvent) => {
      const extendStep = parseArrowStep(e)
      if (extendStep !== null && isShiftOnlyModifier(e)) {
        if (e.repeat) {
          e.preventDefault()
          return
        }
        const s = snapshotRef.current
        if (shortcutsInactive(s)) return
        if (isEditableFocused(document.activeElement)) return

        e.preventDefault()
        arrowsHeldRef.current.add(e.code)
        lastExtendStepRef.current = extendStep
        lastArrowStepRef.current = null
        lastGridDirectionRef.current = null
        actionsRef.current?.onExtendSelection(extendStep)
        scheduleExtendArrowRepeat()
        return
      }

      const gridDir = parseGridArrowDirection(e.code)
      if (gridDir !== null) {
        const s = snapshotRef.current
        const actions = actionsRef.current
        if (actions?.isMulti()) {
          if (e.repeat) {
            e.preventDefault()
            return
          }
          if (shortcutsInactive(s)) return
          if (isEditableFocused(document.activeElement)) return
          if (hasBlockingModifiers(e)) return

          e.preventDefault()
          arrowsHeldRef.current.add(e.code)
          lastGridDirectionRef.current = gridDir
          lastArrowStepRef.current = null
          actions.onNavigateGrid(gridDir)
          scheduleGridArrowRepeat()
          return
        }
      }

      const step = parseArrowStep(e)
      if (step !== null) {
        if (e.repeat) {
          e.preventDefault()
          return
        }
        const s = snapshotRef.current
        if (shortcutsInactive(s)) return
        if (isEditableFocused(document.activeElement)) return
        if (hasBlockingModifiers(e)) return

        const next = nextSelectablePath(s.imagePaths, s.selectedPath, step)
        if (!next) return

        e.preventDefault()
        arrowsHeldRef.current.add(e.code)
        lastArrowStepRef.current = step
        lastGridDirectionRef.current = null
        setSelectedPathRef.current(next)
        scheduleFilmstripArrowRepeat()
        return
      }

      const s = snapshotRef.current
      if (shortcutsInactive(s)) return
      if (isEditableFocused(document.activeElement)) return
      if (hasBlockingModifiers(e)) return

      if (e.code === "Space") {
        if (e.repeat) {
          e.preventDefault()
          return
        }
        // Let native Space behavior win in controls where it means something
        // else (select dropdowns, filter popover buttons with own handlers).
        const ae = document.activeElement
        if (
          ae instanceof HTMLElement &&
          (ae.tagName === "SELECT" || ae.closest("#filter-sort-popover"))
        )
          return
        e.preventDefault()
        actionsRef.current?.onToggleFullscreen()
        return
      }

      if (e.code === "Escape") {
        const actions = actionsRef.current
        if (actions?.isFullscreen()) {
          e.preventDefault()
          actions.onExitFullscreen()
          return
        }
        if (actions?.isMulti()) {
          e.preventDefault()
          actions.onCollapseMulti()
        }
        return
      }

      const actions = actionsRef.current
      const keyRating = parseRatingKey(e)
      if (keyRating !== null && actions?.isMulti()) {
        e.preventDefault()
        actions.onApplyGridRating(keyRating)
        return
      }

      if (keyRating === null) return

      const path = s.selectedPath
      if (!path) return

      const current = s.ratingMapRef.current.get(path) ?? 0
      const stars =
        keyRating === 0 ? 0 : resolveToggleRating(current, keyRating)
      e.preventDefault()

      void (async () => {
        const ok = await applyRatingRef.current(path, stars)
        if (ok && stars >= 1 && stars <= 5) {
          const snap = snapshotRef.current
          const next = nextSelectablePath(snap.imagePaths, path, 1)
          if (next) setSelectedPathRef.current(next)
        }
      })()
    }

    const onKeyUp = (e: KeyboardEvent) => {
      const isArrow =
        parseArrowStep(e) !== null || parseGridArrowDirection(e.code) !== null
      if (!isArrow) return
      arrowsHeldRef.current.delete(e.code)
      if (arrowsHeldRef.current.size === 0) {
        clearArrowRepeatState()
      }
    }

    const onBlur = () => {
      arrowsHeldRef.current.clear()
      clearArrowRepeatState()
    }

    window.addEventListener("keydown", onKeyDown, true)
    window.addEventListener("keyup", onKeyUp, true)
    window.addEventListener("blur", onBlur)
    return () => {
      arrowsHeldRef.current.clear()
      clearArrowRepeatState()
      window.removeEventListener("keydown", onKeyDown, true)
      window.removeEventListener("keyup", onKeyUp, true)
      window.removeEventListener("blur", onBlur)
    }
  }, [snapshotRef, actionsRef])
}
