import { useEffect, useRef, useState } from "react";

export type UseNavigationHeatOptions = {
  /** Time after the last selection change before navigation is considered "cold" (ms). */
  idleMs?: number;
};

/**
 * True shortly after the user moves from one image path to another; false on first
 * selection in a folder and after idleMs without a change. Used to pause background
 * thumbnail warming and cap preview IPC while navigating quickly.
 */
export function useNavigationHeat(
  selectedPath: string | null,
  options?: UseNavigationHeatOptions,
): boolean {
  const idleMs = options?.idleMs ?? 280;
  const [isHot, setIsHot] = useState(false);
  /** `undefined` = before first effect run; `null` = no selection. */
  const prevRef = useRef<string | null | undefined>(undefined);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    const clearTimer = () => {
      if (timerRef.current !== null) {
        clearTimeout(timerRef.current);
        timerRef.current = null;
      }
    };

    if (selectedPath === null) {
      clearTimer();
      prevRef.current = null;
      setIsHot(false);
      return;
    }

    const prev = prevRef.current;

    if (prev === undefined) {
      prevRef.current = selectedPath;
      setIsHot(false);
      return;
    }

    if (prev === null) {
      prevRef.current = selectedPath;
      setIsHot(false);
      return;
    }

    if (prev === selectedPath) {
      return;
    }

    prevRef.current = selectedPath;
    setIsHot(true);
    clearTimer();
    timerRef.current = setTimeout(() => {
      timerRef.current = null;
      setIsHot(false);
    }, idleMs);

    return () => {
      clearTimer();
    };
  }, [selectedPath, idleMs]);

  return isHot;
}
