import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type ChangeEvent,
  type MouseEvent,
} from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";

/** `ensure_thumbnail` / `ensure_preview` return a data URL or a raw cache path (large previews); only paths need `convertFileSrc`. */
const mediaUrlFromInvokeResult = (s: string) =>
  s.startsWith("data:") ? s : convertFileSrc(s);
import { isImageFilename } from "../lib/isImageFilename";
import {
  resetMediaFolderThumbProgress,
  setMediaFolderThumbProgress,
} from "../lib/mediaFolderThumbProgress";
import {
  BACKGROUND_PREVIEW_MAX_CONCURRENT,
  SELECTED_PREVIEW_CAP_COLD,
  withBackgroundPreviewConcurrency,
  withSelectedPreviewConcurrency,
} from "../lib/previewLimiter";
import { sortPathsByThumbPriority } from "../lib/thumbPriorityOrder";
import { withThumbnailConcurrency } from "../lib/thumbnailLimiter";
import { useDebouncedValue } from "../lib/useDebouncedValue";
import { useNavigationHeat } from "../lib/useNavigationHeat";
import {
  capGridPaths,
  gridDimensions,
  navigateGridIndex,
  rangeSelectPaths,
  togglePathInOrder,
} from "../lib/filmstripSelection";
import { resolveSelectionWhenFilteredOut } from "../lib/filmstripKeyboard";
import {
  useFilmstripKeyboard,
  type FilmstripKeyboardActions,
  type FilmstripKeyboardSnapshot,
} from "../lib/useFilmstripKeyboard";
import {
  buildViewIndices,
  filmstripStorageKey,
  FLAG_PICK,
  FLAG_REJECT,
  flagFromMaps,
  parseFilmstripState,
  serializeFilmstripState,
  type SortKey,
} from "../lib/fileListView";
import type { FsEntry } from "../types";
import { PreviewGrid } from "./PreviewGrid";

type RatingRow = { path: string; stars: number };
type FlagRow = { path: string; flag: number };

/** Temporary: matches `thumbnail::ThumbnailDebugTiming` / `ThumbnailDebugInfo` from `debug_single_file`. */
type ThumbnailDebugTiming = {
  cache_key_generation_ms: number
  cache_existence_check_ms: number
  touch_resident_ms: number
  total_rust_ms: number
  note: string
}

type ThumbnailDebugInfo = {
  file_size_bytes: number
  soi_markers_found: number
  soi_offsets: number[]
  best_offset: number | null
  embedded_jpeg_size_bytes: number | null
  decoded_width: number | null
  decoded_height: number | null
  scale_factor_used: string
  final_thumbnail_width: number | null
  final_thumbnail_height: number | null
  cache_hit: boolean
  fallback_triggered: boolean
  total_duration_ms: number
  timing: ThumbnailDebugTiming
}

/** Settled selection before loading bounded preview (~1920px) so rapid arrow keys skip decode work. */
const SETTLE_PREVIEW_MS = 400;

/** Persistent workers pull the next path as soon as the previous `ensure_thumbnail` finishes (no wave gaps). */
async function drainWithConcurrency(
  items: string[],
  concurrency: number,
  fn: (item: string) => Promise<void>,
): Promise<void> {
  if (items.length === 0) return;
  let index = 0;

  async function worker() {
    while (index < items.length) {
      const i = index++;
      await fn(items[i]);
    }
  }

  await Promise.all(
    Array.from({ length: Math.max(1, concurrency) }, worker),
  );
}

/**
 * Invokes `ensure_preview` only — callers must wrap with `withSelectedPreviewConcurrency`
 * or `withBackgroundPreviewConcurrency` so IPC priority is applied.
 */
async function ensurePreviewForMain(path: string): Promise<string> {
  const cached = await invoke<string>("ensure_preview", { path });
  return mediaUrlFromInvokeResult(cached);
}

const FilmstripThumb = memo(function FilmstripThumb({
  path,
  name,
  selected,
  isActive = true,
  stars,
  onSelectPath,
  onRateStar,
  onThumbReady,
  onPrefetchPreview,
  prefetchedUrl,
  thumbFailed = false,
}: {
  path: string;
  name: string;
  selected: boolean;
  /** When multi-select, only the active tile is strongly highlighted. */
  isActive?: boolean;
  stars: number;
  /** Stable callback; receives this row’s `path` (memo-friendly). */
  onSelectPath: (path: string, e: MouseEvent) => void;
  onRateStar: (path: string, stars: number) => void;
  onThumbReady?: (path: string, url: string) => void;
  /** Warm full-res decode on hover (stable; memo-friendly). */
  onPrefetchPreview?: (path: string) => void;
  prefetchedUrl?: string | null;
  thumbFailed?: boolean;
}) {
  const containerRef = useRef<HTMLLIElement>(null);
  const handleSelect = useCallback(
    (e: MouseEvent) => {
      onSelectPath(path, e);
    },
    [path, onSelectPath],
  );
  const handlePointerEnter = useCallback(() => {
    onPrefetchPreview?.(path);
  }, [path, onPrefetchPreview]);
  const [src, setSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);

  useLayoutEffect(() => {
    setSrc(null);
    setLoadError(false);
  }, [path]);

  useEffect(() => {
    if (thumbFailed) {
      setSrc(null);
      setLoadError(true);
      return;
    }
    if (prefetchedUrl) {
      setSrc(prefetchedUrl);
      setLoadError(false);
    }
  }, [path, prefetchedUrl, thumbFailed]);

  useEffect(() => {
    if (src && onThumbReady) {
      onThumbReady(path, src);
    }
  }, [src, path, onThumbReady]);

  useLayoutEffect(() => {
    if (!selected || !isActive) return;
    const el = containerRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ block: "nearest", inline: "center", behavior: "auto" });
  }, [selected, isActive, path]);

  const onStarClick = (n: number) => (e: MouseEvent) => {
    e.stopPropagation();
    if (stars === n && n > 0) {
      onRateStar(path, 0);
    } else {
      onRateStar(path, n);
    }
  };

  return (
    <li
      ref={containerRef}
      className="shrink-0"
      onPointerEnter={handlePointerEnter}
    >
      <div
        className={`flex w-[6.5rem] flex-col overflow-hidden rounded-md border-2 bg-white text-left shadow-sm transition-[border-color,box-shadow] dark:bg-zinc-900 ${
          selected
            ? isActive
              ? "border-blue-600 ring-2 ring-blue-500/40 dark:border-blue-500"
              : "border-blue-400/90 ring-1 ring-blue-400/30 dark:border-blue-400/70"
            : stars > 0
              ? "border-amber-400/80 dark:border-amber-600/70"
              : "border-zinc-300 hover:border-zinc-400 dark:border-zinc-600 dark:hover:border-zinc-500"
        }`}
      >
        <button
          type="button"
          onClick={handleSelect}
          title={name}
          aria-label={`Select ${name}${stars > 0 ? `, rated ${stars} of 5` : ", not rated"}`}
          aria-current={selected ? "true" : undefined}
          className="relative flex h-[4.25rem] shrink-0 flex-col overflow-hidden p-0.5"
        >
          {src && !loadError ? (
            <img
              src={src}
              alt=""
              className="pointer-events-none h-full min-h-0 w-full rounded object-cover"
            />
          ) : (
            <span className="flex h-full items-center justify-center px-1 text-center font-mono text-[10px] leading-tight text-zinc-500">
              {loadError ? "—" : "…"}
            </span>
          )}
          {stars > 0 ? (
            <span
              className="pointer-events-none absolute right-1 top-1 flex min-w-[1.25rem] items-center justify-center rounded-md border border-amber-600/25 bg-amber-500 px-1 py-0.5 text-[9px] font-bold leading-none text-white shadow-sm dark:border-amber-400/30 dark:bg-amber-600"
              aria-hidden
            >
              {stars}
            </span>
          ) : null}
        </button>
        <p
          className="shrink-0 border-t border-zinc-200 bg-white px-1 py-0.5 text-center font-mono text-[10px] leading-tight text-zinc-700 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-300"
          title={name}
        >
          <span className="block truncate">{name}</span>
        </p>
        <div
          className={`relative z-10 flex min-h-[1.75rem] shrink-0 justify-center gap-px border-t py-0.5 ${
            stars > 0
              ? "border-amber-200/90 bg-amber-50 dark:border-amber-800/60 dark:bg-amber-950/45"
              : "border-zinc-200 bg-zinc-100 dark:border-zinc-600 dark:bg-zinc-800/90"
          }`}
          role="group"
          aria-label={
            stars > 0 ? `Rated ${stars} of 5, ${name}` : `Not rated, ${name}`
          }
        >
          {[1, 2, 3, 4, 5].map((n) => (
            <button
              key={n}
              type="button"
              onClick={onStarClick(n)}
              aria-label={`Rate ${n} star${n === 1 ? "" : "s"}`}
              aria-pressed={stars === n}
              className={`min-w-0 flex-1 rounded px-0 py-1 text-[12px] leading-none transition-colors ${
                n <= stars
                  ? "text-amber-500 hover:text-amber-400 dark:text-amber-400 dark:hover:text-amber-300"
                  : "text-zinc-400 hover:text-zinc-500 dark:text-zinc-500 dark:hover:text-zinc-400"
              }`}
            >
              {n <= stars ? "★" : "☆"}
            </button>
          ))}
        </div>
      </div>
    </li>
  );
});

interface FileListProps {
  folderPath: string | null;
  /** Library root from “Open folder…” — ratings DB lives under `{libraryRoot}/.betterbridge/`. */
  libraryRoot: string | null;
}

export function FileList({ folderPath, libraryRoot }: FileListProps) {
  const folderPathRef = useRef<string | null>(folderPath);
  folderPathRef.current = folderPath;

  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPaths, setSelectedPaths] = useState<string[]>([]);
  const [activePath, setActivePath] = useState<string | null>(null);
  const selectionAnchorIndexRef = useRef(0);
  const thumbMapRef = useRef(new Map<string, string>());
  const [thumbVersion, setThumbVersion] = useState(0);
  /** Paths where `ensure_thumbnail` failed — counts toward “thumb phase done”. */
  const thumbFailedMapRef = useRef(new Map<string, true>());
  const [thumbFailedVersion, setThumbFailedVersion] = useState(0);
  /** Full-res viewer URLs per path (bounded ~1920px Rust JPEG). */
  const previewUrlMapRef = useRef(new Map<string, string>());
  const [previewUrlVersion, setPreviewUrlVersion] = useState(0);
  /** Last resort: load original via asset protocol when bounded preview fails (rare). */
  const [fullFallbackPath, setFullFallbackPath] = useState<string | null>(null);
  const ratingMapRef = useRef(new Map<string, number>());
  const [ratingVersion, setRatingVersion] = useState(0);
  /** Paths with a `set_rating` in flight — `get_ratings` must not clobber optimistic stars. */
  const pendingRatingWritesRef = useRef<Set<string>>(new Set());
  const flagMapRef = useRef(new Map<string, 1 | 2>());
  const [flagVersion, setFlagVersion] = useState(0);
  const pendingFlagWritesRef = useRef<Set<string>>(new Set());
  const ratingFilterActiveRef = useRef(new Set<number>());
  const flagFilterActiveRef = useRef(new Set<"pick" | "reject" | "unflagged">());
  const sortKeyRef = useRef<SortKey>("filename-asc");
  const [filterSortVersion, setFilterSortVersion] = useState(0);
  const captureDateMapRef = useRef(new Map<string, number>());
  const captureDatesFolderRef = useRef<string | null>(null);
  const keyboardSnapshotRef = useRef<FilmstripKeyboardSnapshot>({
    folderPath: null,
    entries: null,
    libraryRoot: null,
    imagePaths: [],
    selectedPath: null,
    ratingMapRef,
  });
  /** Previous filtered view order — used to pick successor when selection drops out of the filter. */
  const prevViewPathsForSelectionRef = useRef<string[]>([]);
  /** Sharp preview layer finished decoding (on top of filmstrip thumb underlay). */
  const [sharpPreviewReady, setSharpPreviewReady] = useState(false);
  const [otherFilesListHidden, setOtherFilesListHidden] = useState(false);

  const primaryPathForSingle =
    selectedPaths.length === 1 ? selectedPaths[0] : null;
  const navigationHeatPath =
    selectedPaths.length >= 2
      ? activePath
      : primaryPathForSingle ?? null;

  const isHot = useNavigationHeat(navigationHeatPath);
  const isHotRef = useRef(isHot);
  isHotRef.current = isHot;

  /** Thumb priority order follows selection but must not restart the worker on each arrow key. */
  const selectedPathForThumbPriorityRef = useRef(navigationHeatPath);
  selectedPathForThumbPriorityRef.current = navigationHeatPath;

  const registerThumb = useCallback((path: string, url: string) => {
    const map = thumbMapRef.current;
    if (map.get(path) === url) return;
    map.set(path, url);
    setThumbVersion((v) => v + 1);
  }, []);

  /** Avoid stacking duplicate `ensure_preview` calls for the same path (e.g. hover churn). */
  const prefetchingPreviewRef = useRef<Set<string>>(new Set());

  const thumbPhaseCompleteRef = useRef(false);

  const handleHideOtherFilesList = useCallback(() => {
    setOtherFilesListHidden(true);
  }, []);

  const handleShowOtherFilesList = useCallback(() => {
    setOtherFilesListHidden(false);
  }, []);

  const prefetchPreviewIfNeeded = useCallback((path: string) => {
    if (!thumbPhaseCompleteRef.current) return;
    if (isHotRef.current) return;
    if (previewUrlMapRef.current.has(path)) return;
    if (prefetchingPreviewRef.current.has(path)) return;
    prefetchingPreviewRef.current.add(path);
    const folderSnapshot = folderPathRef.current;
    if (!folderSnapshot) {
      prefetchingPreviewRef.current.delete(path);
      return;
    }
    void (async () => {
      try {
        const url = await withBackgroundPreviewConcurrency(
          BACKGROUND_PREVIEW_MAX_CONCURRENT,
          () => ensurePreviewForMain(path),
        );
        if (folderPathRef.current !== folderSnapshot) return;
        if (previewUrlMapRef.current.has(path)) return;
        previewUrlMapRef.current.set(path, url);
        setPreviewUrlVersion((v) => v + 1);
      } catch {
        /* hover prefetch is best-effort */
      } finally {
        prefetchingPreviewRef.current.delete(path);
      }
    })();
  }, []);

  useEffect(() => {
    if (!folderPath) {
      resetMediaFolderThumbProgress();
      setEntries(null);
      setError(null);
      setSelectedPaths([]);
      setActivePath(null);
      thumbMapRef.current.clear();
      thumbFailedMapRef.current.clear();
      previewUrlMapRef.current.clear();
      ratingMapRef.current.clear();
      flagMapRef.current.clear();
      captureDateMapRef.current.clear();
      captureDatesFolderRef.current = null;
      setThumbVersion((v) => v + 1);
      setThumbFailedVersion((v) => v + 1);
      setPreviewUrlVersion((v) => v + 1);
      setRatingVersion((v) => v + 1);
      setFlagVersion((v) => v + 1);
      setFilterSortVersion((v) => v + 1);
      setFullFallbackPath(null);
      setOtherFilesListHidden(false);
      prefetchingPreviewRef.current.clear();
      return;
    }
    let cancelled = false;
    resetMediaFolderThumbProgress();
    setEntries(null);
    setError(null);
    thumbMapRef.current.clear();
    thumbFailedMapRef.current.clear();
    previewUrlMapRef.current.clear();
    ratingMapRef.current.clear();
    flagMapRef.current.clear();
    captureDateMapRef.current.clear();
    captureDatesFolderRef.current = null;
    setThumbVersion((v) => v + 1);
    setThumbFailedVersion((v) => v + 1);
    setPreviewUrlVersion((v) => v + 1);
    setRatingVersion((v) => v + 1);
    setFlagVersion((v) => v + 1);
    setFilterSortVersion((v) => v + 1);
    setFullFallbackPath(null);
    setOtherFilesListHidden(false);
    prefetchingPreviewRef.current.clear();
    void (async () => {
      try {
        const list = await invoke<FsEntry[]>("list_directory", {
          path: folderPath,
        });
        if (cancelled) return;
        setEntries(list);
      } catch (e) {
        if (!cancelled) {
          setError(e instanceof Error ? e.message : String(e));
          setEntries([]);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [folderPath]);

  useEffect(() => {
    if (!folderPath) return;
    let raw: string | null = null;
    try {
      if (
        typeof localStorage !== "undefined" &&
        typeof localStorage.getItem === "function"
      ) {
        raw = localStorage.getItem(filmstripStorageKey(folderPath));
      }
    } catch {
      raw = null;
    }
    if (raw) {
      const p = parseFilmstripState(raw);
      if (p) {
        ratingFilterActiveRef.current = new Set(p.ratingActive);
        flagFilterActiveRef.current = new Set(p.flagActive);
        sortKeyRef.current = p.sortKey;
      }
    } else {
      ratingFilterActiveRef.current = new Set();
      flagFilterActiveRef.current = new Set();
      sortKeyRef.current = "filename-asc";
    }
    setFilterSortVersion((v) => v + 1);
  }, [folderPath]);

  useEffect(() => {
    if (!folderPath) return;
    const t = window.setTimeout(() => {
      try {
        if (typeof localStorage !== "undefined" && localStorage.setItem) {
          localStorage.setItem(
            filmstripStorageKey(folderPath),
            serializeFilmstripState(
              ratingFilterActiveRef.current,
              flagFilterActiveRef.current,
              sortKeyRef.current,
            ),
          );
        }
      } catch {
        /* quota */
      }
    }, 200);
    return () => window.clearTimeout(t);
  }, [folderPath, filterSortVersion]);

  const files = entries?.filter((e) => !e.isDirectory) ?? [];
  const images = files.filter((f) => isImageFilename(f.name));
  const other = files.filter((f) => !isImageFilename(f.name));

  const imagePaths = useMemo(() => {
    if (!entries) return [];
    return entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name))
      .map((i) => i.path);
  }, [entries]);

  const viewIndices = useMemo(() => {
    const sk = sortKeyRef.current;
    const cap =
      sk === "capture-newest" || sk === "capture-oldest"
        ? captureDateMapRef.current
        : null;
    return buildViewIndices({
      images,
      ratingActive: ratingFilterActiveRef.current,
      flagActive: flagFilterActiveRef.current,
      sortKey: sk,
      getRating: (p) => ratingMapRef.current.get(p) ?? 0,
      getFlag: (p) => flagFromMaps(p, flagMapRef.current),
      captureByPath: cap,
    });
  }, [
    images,
    filterSortVersion,
    ratingVersion,
    flagVersion,
    entries,
  ]);

  const viewPaths = useMemo(
    () => viewIndices.map((i) => images[i]?.path).filter(Boolean) as string[],
    [viewIndices, images],
  );

  const viewPathsKey = useMemo(() => viewPaths.join("\0"), [viewPaths]);

  const viewPathSet = useMemo(() => new Set(viewPaths), [viewPaths]);

  const thumbPhaseComplete = useMemo(() => {
    if (images.length === 0) return false;
    const thumbs = thumbMapRef.current;
    const failed = thumbFailedMapRef.current;
    return images.every(
      (i) => thumbs.has(i.path) || failed.has(i.path),
    );
  }, [images, thumbVersion, thumbFailedVersion]);

  thumbPhaseCompleteRef.current = thumbPhaseComplete;

  const debouncedSelectedPath = useDebouncedValue(
    primaryPathForSingle,
    SETTLE_PREVIEW_MS,
  );

  const gridPaths = useMemo(
    () =>
      capGridPaths(
        selectedPaths.filter((p) => viewPathSet.has(p)),
        10,
      ),
    [selectedPaths, viewPathSet],
  );

  const keyboardPrimaryPath =
    selectedPaths.length >= 2
      ? activePath ?? gridPaths[0] ?? null
      : primaryPathForSingle ?? null;

  useEffect(() => {
    if (!folderPath || entries === null) {
      resetMediaFolderThumbProgress();
      return;
    }
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    const ready = imgs.filter(
      (i) =>
        thumbMapRef.current.has(i.path) || thumbFailedMapRef.current.has(i.path),
    ).length;
    setMediaFolderThumbProgress({ total: imgs.length, ready });
  }, [folderPath, entries, thumbVersion, thumbFailedVersion]);

  useEffect(() => {
    if (!libraryRoot || entries === null) {
      if (!libraryRoot) {
        ratingMapRef.current.clear();
        setRatingVersion((v) => v + 1);
      }
      return;
    }
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    if (imgs.length === 0) {
      ratingMapRef.current.clear();
      setRatingVersion((v) => v + 1);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const rows = await invoke<RatingRow[]>("get_ratings", {
          args: {
            rootPath: libraryRoot,
            paths: imgs.map((i) => i.path),
          },
        });
        if (cancelled) return;
        // Merge server rows; never overwrite a path mid–optimistic write (stale batch).
        for (const r of rows) {
          if (pendingRatingWritesRef.current.has(r.path)) continue;
          ratingMapRef.current.set(r.path, r.stars);
        }
        setRatingVersion((v) => v + 1);
      } catch (err) {
        console.error(err);
        if (!cancelled) {
          ratingMapRef.current.clear();
          setRatingVersion((v) => v + 1);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entries, libraryRoot]);

  useEffect(() => {
    if (!libraryRoot || entries === null) {
      if (!libraryRoot) {
        flagMapRef.current.clear();
        setFlagVersion((v) => v + 1);
      }
      return;
    }
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    if (imgs.length === 0) {
      flagMapRef.current.clear();
      setFlagVersion((v) => v + 1);
      return;
    }
    let cancelled = false;
    void (async () => {
      try {
        const rows = await invoke<FlagRow[]>("get_flags", {
          args: {
            rootPath: libraryRoot,
            paths: imgs.map((i) => i.path),
          },
        });
        if (cancelled) return;
        for (const p of imgs.map((i) => i.path)) {
          if (!pendingFlagWritesRef.current.has(p)) {
            flagMapRef.current.delete(p);
          }
        }
        for (const r of rows) {
          if (pendingFlagWritesRef.current.has(r.path)) continue;
          if (r.flag === FLAG_PICK) flagMapRef.current.set(r.path, FLAG_PICK);
          else if (r.flag === FLAG_REJECT)
            flagMapRef.current.set(r.path, FLAG_REJECT);
        }
        setFlagVersion((v) => v + 1);
      } catch (err) {
        console.error(err);
        if (!cancelled) {
          flagMapRef.current.clear();
          setFlagVersion((v) => v + 1);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [entries, libraryRoot]);

  useEffect(() => {
    const sk = sortKeyRef.current;
    const needsCapture = sk === "capture-newest" || sk === "capture-oldest";
    if (!folderPath || !needsCapture || imagePaths.length === 0) return;
    if (captureDatesFolderRef.current === folderPath) return;
    let cancelled = false;
    const fp = folderPath;
    const paths = [...imagePaths];
    void (async () => {
      try {
        const raw = await invoke<Record<string, number>>("get_capture_dates", {
          paths,
        });
        if (cancelled || folderPathRef.current !== fp) return;
        captureDateMapRef.current = new Map(Object.entries(raw));
        captureDatesFolderRef.current = fp;
        setFilterSortVersion((v) => v + 1);
      } catch (e) {
        console.error(e);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [folderPath, imagePaths, filterSortVersion]);

  const applyRating = useCallback(
    async (imagePath: string, stars: number): Promise<boolean> => {
      if (!libraryRoot) return false;
      const prev = ratingMapRef.current.get(imagePath) ?? 0;
      pendingRatingWritesRef.current.add(imagePath);
      ratingMapRef.current.set(imagePath, stars);
      setRatingVersion((v) => v + 1);
      try {
        await invoke("set_rating", {
          args: {
            rootPath: libraryRoot,
            path: imagePath,
            stars,
          },
        });
        return true;
      } catch (e) {
        console.error(e);
        ratingMapRef.current.set(imagePath, prev);
        setRatingVersion((v) => v + 1);
        return false;
      } finally {
        pendingRatingWritesRef.current.delete(imagePath);
      }
    },
    [libraryRoot],
  );

  const applyFlag = useCallback(
    async (imagePath: string, flag: 0 | 1 | 2): Promise<boolean> => {
      if (!libraryRoot) return false;
      const prev = flagMapRef.current.get(imagePath);
      pendingFlagWritesRef.current.add(imagePath);
      if (flag === 0) flagMapRef.current.delete(imagePath);
      else flagMapRef.current.set(imagePath, flag as 1 | 2);
      setFlagVersion((v) => v + 1);
      try {
        await invoke("set_flag", {
          args: {
            rootPath: libraryRoot,
            path: imagePath,
            flag,
          },
        });
        return true;
      } catch (e) {
        console.error(e);
        if (prev === undefined) flagMapRef.current.delete(imagePath);
        else flagMapRef.current.set(imagePath, prev);
        setFlagVersion((v) => v + 1);
        return false;
      } finally {
        pendingFlagWritesRef.current.delete(imagePath);
      }
    },
    [libraryRoot],
  );

  const applyRatingGrid = useCallback(
    async (paths: string[], stars: number): Promise<boolean> => {
      if (!libraryRoot || paths.length === 0) return false;
      const prevs = new Map(
        paths.map((p) => [p, ratingMapRef.current.get(p) ?? 0] as const),
      );
      for (const p of paths) pendingRatingWritesRef.current.add(p);
      for (const p of paths) ratingMapRef.current.set(p, stars);
      setRatingVersion((v) => v + 1);
      let anyFail = false;
      for (const imagePath of paths) {
        try {
          await invoke("set_rating", {
            args: {
              rootPath: libraryRoot,
              path: imagePath,
              stars,
            },
          });
        } catch (e) {
          console.error(e);
          const prev = prevs.get(imagePath) ?? 0;
          ratingMapRef.current.set(imagePath, prev);
          anyFail = true;
        } finally {
          pendingRatingWritesRef.current.delete(imagePath);
        }
      }
      if (anyFail) setRatingVersion((v) => v + 1);
      return !anyFail;
    },
    [libraryRoot],
  );

  const keyboardActionsRef = useRef<FilmstripKeyboardActions | null>(null);
  keyboardActionsRef.current = {
    isMulti: () => selectedPaths.length >= 2,
    onNavigateGrid: (direction) => {
      const grid = gridPaths;
      if (grid.length === 0) return;
      const { columns } = gridDimensions(grid.length);
      const ap = activePath;
      if (!ap) return;
      const idx = grid.indexOf(ap);
      if (idx < 0) return;
      const newIdx = navigateGridIndex(idx, direction, columns, grid.length);
      setActivePath(grid[newIdx] ?? ap);
    },
    onCollapseMulti: () => {
      if (selectedPaths.length < 2 || !activePath) return;
      setSelectedPaths([activePath]);
      const ix = viewPaths.indexOf(activePath);
      if (ix >= 0) selectionAnchorIndexRef.current = ix;
    },
    onApplyGridRating: (stars) => {
      void applyRatingGrid(gridPaths, stars);
    },
  };

  const handleRateStar = useCallback(
    (imagePath: string, stars: number) => {
      void applyRating(imagePath, stars);
    },
    [applyRating],
  );

  const handleSelectFilmstrip = useCallback(
    (path: string, e: MouseEvent) => {
      const idx = viewPaths.indexOf(path);
      if (idx < 0) return;
      if (e.shiftKey) {
        const anchor = selectionAnchorIndexRef.current;
        setSelectedPaths(rangeSelectPaths(anchor, idx, viewPaths));
      } else if (e.metaKey || e.ctrlKey) {
        setSelectedPaths((prev) => togglePathInOrder(prev, path));
        selectionAnchorIndexRef.current = idx;
      } else {
        setSelectedPaths([path]);
        selectionAnchorIndexRef.current = idx;
      }
    },
    [viewPaths],
  );

  const setSelectedPathFromKeyboard = useCallback(
    (path: string | null) => {
      if (path === null) {
        setSelectedPaths([]);
        return;
      }
      setSelectedPaths([path]);
      const ix = viewPaths.indexOf(path);
      if (ix >= 0) selectionAnchorIndexRef.current = ix;
    },
    [viewPaths],
  );

  const handleToggleRatingFilter = useCallback((n: number) => {
    const s = ratingFilterActiveRef.current;
    if (s.has(n)) s.delete(n);
    else s.add(n);
    setFilterSortVersion((v) => v + 1);
  }, []);

  const handleToggleFlagFilter = useCallback(
    (key: "pick" | "reject" | "unflagged") => {
      const s = flagFilterActiveRef.current;
      if (s.has(key)) s.delete(key);
      else s.add(key);
      setFilterSortVersion((v) => v + 1);
    },
    [],
  );

  const handleSortChange = useCallback((e: ChangeEvent<HTMLSelectElement>) => {
    sortKeyRef.current = e.target.value as SortKey;
    setFilterSortVersion((v) => v + 1);
  }, []);

  const handleDebugSingleFile = useCallback(() => {
    if (!primaryPathForSingle) return;
    void (async () => {
      const tStart = performance.now();
      try {
        const tInvoke = performance.now();
        const result = await invoke<ThumbnailDebugInfo>("debug_single_file", {
          path: primaryPathForSingle,
        });
        const invokeRoundTripMs = performance.now() - tInvoke;

        let thumbUrl: string | null =
          thumbMapRef.current.get(primaryPathForSingle) ?? null;
        if (!thumbUrl) {
          const dataOrPath = await invoke<string>("ensure_thumbnail", {
            path: primaryPathForSingle,
          });
          thumbUrl = mediaUrlFromInvokeResult(dataOrPath);
        }

        const tImg = performance.now();
        await new Promise<void>((resolve, reject) => {
          const img = new Image();
          img.onload = () => resolve();
          img.onerror = () =>
            reject(new Error("Debug thumb image failed to load"));
          img.src = thumbUrl;
        });
        const imgOnloadMs = performance.now() - tImg;
        const totalPerceivedMs = performance.now() - tStart;

        console.log(JSON.stringify(result, null, 2));
        console.log(
          JSON.stringify(
            {
              invoke_round_trip_ms: invokeRoundTripMs,
              img_onload_ms: imgOnloadMs,
              total_perceived_ms: totalPerceivedMs,
            },
            null,
            2,
          ),
        );
      } catch (e) {
        console.error(e);
      }
    })();
  }, [primaryPathForSingle]);

  useFilmstripKeyboard({
    snapshotRef: keyboardSnapshotRef,
    actionsRef: keyboardActionsRef,
    applyRating,
    setSelectedPath: setSelectedPathFromKeyboard,
  });

  useEffect(() => {
    if (entries === null) return;
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    if (imgs.length === 0) {
      setSelectedPaths([]);
      setActivePath(null);
      return;
    }
    setSelectedPaths((prev) => {
      const valid = prev.filter((p) => imgs.some((i) => i.path === p));
      if (valid.length === 0) return [imgs[0].path];
      return valid;
    });
  }, [entries]);

  useEffect(() => {
    prevViewPathsForSelectionRef.current = [];
  }, [folderPath]);

  /** Drop hidden-by-filter paths; ensure at least one visible selection. */
  useEffect(() => {
    if (viewPaths.length === 0) {
      setSelectedPaths([]);
      setActivePath(null);
      prevViewPathsForSelectionRef.current = [];
      return;
    }
    const oldView = prevViewPathsForSelectionRef.current;
    setSelectedPaths((prev) => {
      const vis = prev.filter((p) => viewPaths.includes(p));
      if (vis.length > 0) {
        if (vis.length === prev.length) return prev;
        return vis;
      }
      if (prev.length === 0) return [viewPaths[0]!];
      const primary = prev[0]!;
      const next = resolveSelectionWhenFilteredOut(oldView, viewPaths, primary);
      if (next) return [next];
      return [viewPaths[0]!];
    });
    prevViewPathsForSelectionRef.current = viewPaths;
  }, [viewPathsKey]);

  useEffect(() => {
    if (selectedPaths.length < 2) {
      setActivePath(null);
      return;
    }
    setActivePath((prev) => {
      if (prev && gridPaths.includes(prev)) return prev;
      return gridPaths[0] ?? null;
    });
  }, [selectedPaths, gridPaths]);

  /** Center-out priority, constant-concurrency drain of `ensure_thumbnail` until every image has a thumb or failure. */
  useEffect(() => {
    if (!folderPath || entries === null || viewPaths.length === 0) return;
    let cancelled = false;
    const run = async () => {
      const pending = viewPaths.filter(
        (p) =>
          !thumbMapRef.current.has(p) && !thumbFailedMapRef.current.has(p),
      );
      if (pending.length === 0) return;
      const ordered = sortPathsByThumbPriority(
        pending,
        selectedPathForThumbPriorityRef.current,
      );
      const cpus =
        typeof navigator !== "undefined" &&
        typeof navigator.hardwareConcurrency === "number" &&
        navigator.hardwareConcurrency > 0
          ? navigator.hardwareConcurrency
          : 8;
      const concurrency = Math.min(cpus * 2, 32);
      await drainWithConcurrency(ordered, concurrency, async (path) => {
        if (cancelled) return;
        try {
          const cached = await withThumbnailConcurrency(() =>
            invoke<string>("ensure_thumbnail", { path }),
          );
          if (cancelled) return;
          const url = mediaUrlFromInvokeResult(cached);
          registerThumb(path, url);
        } catch {
          if (!cancelled) {
            if (!thumbFailedMapRef.current.has(path)) {
              thumbFailedMapRef.current.set(path, true);
              setThumbFailedVersion((v) => v + 1);
            }
          }
        }
      });
    };
    void run();
    return () => {
      cancelled = true;
    };
  }, [folderPath, entries, viewPaths, registerThumb]);

  /** Before paint so the sharp preview never shows the previous image at full opacity. */
  useLayoutEffect(() => {
    setSharpPreviewReady(false);
    setFullFallbackPath(null);
  }, [primaryPathForSingle]);

  /** Bounded preview (~1920px) for the settled selection only (debounced). */
  useEffect(() => {
    if (selectedPaths.length !== 1) return;
    const singlePath = selectedPaths[0];
    if (!debouncedSelectedPath) return;
    if (debouncedSelectedPath !== singlePath) return;
    if (previewUrlMapRef.current.has(debouncedSelectedPath)) return;
    const folderSnapshot = folderPathRef.current;
    if (!folderSnapshot) return;
    let cancelled = false;
    const path = debouncedSelectedPath;
    void (async () => {
      try {
        const url = await withSelectedPreviewConcurrency(
          isHot ? 1 : SELECTED_PREVIEW_CAP_COLD,
          () => ensurePreviewForMain(path),
        );
        if (cancelled) return;
        if (folderPathRef.current !== folderSnapshot) return;
        if (previewUrlMapRef.current.get(path) === url) return;
        previewUrlMapRef.current.set(path, url);
        setPreviewUrlVersion((v) => v + 1);
      } catch {
        if (!cancelled && folderPathRef.current === folderSnapshot) {
          setFullFallbackPath(path);
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [debouncedSelectedPath, selectedPaths, isHot, folderPath]);

  /** Full-res previews for comparison grid (concurrent ensure_preview per tile). */
  useEffect(() => {
    if (selectedPaths.length < 2) return;
    if (gridPaths.length === 0) return;
    const folderSnapshot = folderPathRef.current;
    if (!folderSnapshot) return;
    let cancelled = false;
    const pathsToLoad = gridPaths.filter(
      (p) => !previewUrlMapRef.current.has(p),
    );
    if (pathsToLoad.length === 0) return;
    void (async () => {
      await Promise.all(
        pathsToLoad.map((path) =>
          withSelectedPreviewConcurrency(
            isHot ? 1 : SELECTED_PREVIEW_CAP_COLD,
            async () => {
              try {
                const url = await ensurePreviewForMain(path);
                if (cancelled) return;
                if (folderPathRef.current !== folderSnapshot) return;
                if (previewUrlMapRef.current.has(path)) return;
                previewUrlMapRef.current.set(path, url);
              } catch {
                /* tile shows placeholder */
              }
            },
          ),
        ),
      );
      if (!cancelled) setPreviewUrlVersion((v) => v + 1);
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedPaths, gridPaths, folderPath, isHot]);

  /** Background bounded preview for the rest of the folder — only after all thumbs finished or failed. */
  useEffect(() => {
    if (entries === null || isHot) return;
    if (!thumbPhaseComplete) return;
    /** Avoid prefetch storm when `isHot` goes cold ~280ms before debounced selection settles (~400ms). */
    if (primaryPathForSingle !== debouncedSelectedPath) return;
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    for (const f of imgs) {
      prefetchPreviewIfNeeded(f.path);
    }
  }, [
    entries,
    isHot,
    prefetchPreviewIfNeeded,
    thumbPhaseComplete,
    primaryPathForSingle,
    debouncedSelectedPath,
  ]);

  keyboardSnapshotRef.current = {
    folderPath,
    entries,
    libraryRoot,
    imagePaths: viewPaths,
    selectedPath: keyboardPrimaryPath,
    ratingMapRef,
  };

  void ratingVersion;
  void flagVersion;
  void filterSortVersion;
  void previewUrlVersion;

  const pathToName = useCallback(
    (path: string) => images.find((i) => i.path === path)?.name ?? path,
    [images],
  );

  const selectedImage =
    primaryPathForSingle !== null
      ? images.find((i) => i.path === primaryPathForSingle) ?? null
      : null;

  /** Low-res underlay from `ensure_thumbnail`; sharp layer is full-res bounded decode or rare full-file fallback. */
  const previewThumbUrl = primaryPathForSingle
    ? thumbMapRef.current.get(primaryPathForSingle) ?? null
    : null;
  const previewSharpUrl =
    primaryPathForSingle &&
    previewUrlMapRef.current.has(primaryPathForSingle)
      ? previewUrlMapRef.current.get(primaryPathForSingle)!
      : primaryPathForSingle &&
          fullFallbackPath === primaryPathForSingle &&
          selectedImage
        ? convertFileSrc(selectedImage.path)
        : null;

  if (!folderPath) {
    return (
      <div className="text-zinc-600 dark:text-zinc-400">
        <p>Select a folder in the sidebar to list files.</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="text-zinc-600 dark:text-zinc-400">
        <p>{error}</p>
      </div>
    );
  }

  if (entries === null) {
    return (
      <div className="text-zinc-600 dark:text-zinc-400">
        <p>Loading…</p>
      </div>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-2">
      <header className="flex shrink-0 flex-col gap-2">
        <div className="flex flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
          {viewPaths.length === images.length
            ? `${images.length} image${images.length === 1 ? "" : "s"}`
            : `${viewPaths.length} of ${images.length} image${images.length === 1 ? "" : "s"} shown`}
          {other.length > 0
            ? ` · ${other.length} other file${other.length === 1 ? "" : "s"}`
            : ""}
        </span>
        {other.length > 0 ? (
          otherFilesListHidden ? (
            <button
              type="button"
              className="rounded border border-zinc-300 bg-white px-2 py-0.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
              onClick={handleShowOtherFilesList}
              aria-label="Show other files list"
            >
              Show other files list
            </button>
          ) : (
            <button
              type="button"
              className="rounded border border-zinc-300 bg-white px-2 py-0.5 text-sm text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
              onClick={handleHideOtherFilesList}
              aria-label="Hide other files list"
            >
              Hide other files list
            </button>
          )
        ) : null}
        {primaryPathForSingle ? (
          <button
            type="button"
            className="rounded border border-amber-400/80 bg-amber-50 px-2 py-0.5 font-mono text-xs text-amber-950 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-100 dark:hover:bg-amber-900/60"
            onClick={handleDebugSingleFile}
            aria-label="Temporary: log thumbnail pipeline debug JSON for selected file"
          >
            Debug single file
          </button>
        ) : null}
        </div>

        {images.length > 0 ? (
          <div
            className="flex flex-col gap-2 border-t border-zinc-200 pt-2 dark:border-zinc-600"
            role="toolbar"
            aria-label="Filter and sort images"
          >
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                Rating
              </span>
              {[0, 1, 2, 3, 4, 5].map((n) => {
                const active = ratingFilterActiveRef.current.has(n);
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() => handleToggleRatingFilter(n)}
                    onKeyDown={(e) => {
                      if (e.key === " " || e.key === "Enter") {
                        e.preventDefault();
                        handleToggleRatingFilter(n);
                      }
                    }}
                    aria-pressed={active}
                    aria-label={`Filter rating ${n} star${n === 1 ? "" : "s"}`}
                    className={`rounded-full border px-2 py-0.5 text-xs font-medium transition-colors ${
                      active
                        ? "border-amber-500 bg-amber-100 text-amber-950 dark:border-amber-500 dark:bg-amber-950/60 dark:text-amber-100"
                        : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    }`}
                  >
                    ★{n}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <span className="text-xs font-medium text-zinc-500 dark:text-zinc-400">
                Flag
              </span>
              {(
                ["pick", "reject", "unflagged"] as const
              ).map((key) => {
                const active = flagFilterActiveRef.current.has(key);
                const label =
                  key === "pick"
                    ? "Pick"
                    : key === "reject"
                      ? "Reject"
                      : "Unflagged";
                return (
                  <button
                    key={key}
                    type="button"
                    onClick={() => handleToggleFlagFilter(key)}
                    onKeyDown={(e) => {
                      if (e.key === " " || e.key === "Enter") {
                        e.preventDefault();
                        handleToggleFlagFilter(key);
                      }
                    }}
                    aria-pressed={active}
                    aria-label={`Filter ${label}`}
                    className={`rounded-full border px-2 py-0.5 text-xs font-medium transition-colors ${
                      active
                        ? "border-amber-500 bg-amber-100 text-amber-950 dark:border-amber-500 dark:bg-amber-950/60 dark:text-amber-100"
                        : "border-zinc-300 bg-white text-zinc-700 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-200 dark:hover:bg-zinc-800"
                    }`}
                  >
                    {label}
                  </button>
                );
              })}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <label
                htmlFor="filelist-sort"
                className="text-xs font-medium text-zinc-500 dark:text-zinc-400"
              >
                Sort
              </label>
              <select
                id="filelist-sort"
                value={sortKeyRef.current}
                onChange={handleSortChange}
                className="rounded border border-zinc-300 bg-white px-2 py-1 text-sm text-zinc-900 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100"
                aria-label="Sort images"
              >
                <option value="filename-asc">Filename A→Z</option>
                <option value="filename-desc">Filename Z→A</option>
                <option value="capture-newest">Capture date (newest first)</option>
                <option value="capture-oldest">Capture date (oldest first)</option>
                <option value="modified-newest">Modified (newest first)</option>
                <option value="modified-oldest">Modified (oldest first)</option>
                <option value="rating-highest">Rating (highest first)</option>
                <option value="rating-lowest">Rating (lowest first)</option>
              </select>
              {primaryPathForSingle ? (
                <div className="flex flex-wrap items-center gap-1 border-l border-zinc-300 pl-2 dark:border-zinc-600">
                  <span className="text-xs text-zinc-500 dark:text-zinc-400">
                    Selected
                  </span>
                  <button
                    type="button"
                    className="rounded border border-emerald-600/50 bg-emerald-50 px-2 py-0.5 text-xs text-emerald-950 hover:bg-emerald-100 dark:bg-emerald-950/40 dark:text-emerald-100 dark:hover:bg-emerald-900/50"
                    onClick={() => void applyFlag(primaryPathForSingle, FLAG_PICK)}
                  >
                    Pick
                  </button>
                  <button
                    type="button"
                    className="rounded border border-rose-600/50 bg-rose-50 px-2 py-0.5 text-xs text-rose-950 hover:bg-rose-100 dark:bg-rose-950/40 dark:text-rose-100 dark:hover:bg-rose-900/50"
                    onClick={() =>
                      void applyFlag(primaryPathForSingle, FLAG_REJECT)
                    }
                  >
                    Reject
                  </button>
                  <button
                    type="button"
                    className="rounded border border-zinc-300 bg-white px-2 py-0.5 text-xs text-zinc-800 hover:bg-zinc-50 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100 dark:hover:bg-zinc-800"
                    onClick={() => void applyFlag(primaryPathForSingle, 0)}
                  >
                    Clear flag
                  </button>
                </div>
              ) : null}
            </div>
          </div>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-900/40">
        <div
          className="relative min-h-0 flex-1 overflow-hidden bg-zinc-100 dark:bg-zinc-950"
          role="region"
          aria-label={
            selectedPaths.length >= 2
              ? "Image comparison grid"
              : "Image preview"
          }
        >
          {selectedPaths.length >= 2 && gridPaths.length > 0 ? (
            <PreviewGrid
              paths={gridPaths}
              pathToName={pathToName}
              getPreviewUrl={(p) => previewUrlMapRef.current.get(p) ?? null}
              getStars={(p) => ratingMapRef.current.get(p) ?? 0}
              activePath={activePath}
            />
          ) : selectedImage && (previewThumbUrl || previewSharpUrl) ? (
            <>
              {/*
                Bounded Rust preview decodes far fewer pixels than the original file.
                Filmstrip thumb stays on top until sharp preview onLoad (WebKit flash guard).
              */}
              {previewThumbUrl ? (
                <img
                  src={previewThumbUrl}
                  alt=""
                  decoding="async"
                  className={`absolute inset-0 h-full w-full object-contain ${
                    sharpPreviewReady ? "z-0 opacity-0" : "z-[2] opacity-100"
                  }`}
                  aria-hidden
                />
              ) : null}
              {previewSharpUrl ? (
                <img
                  src={previewSharpUrl}
                  alt={`Preview of ${selectedImage.name}`}
                  loading="eager"
                  decoding="async"
                  fetchPriority="high"
                  className={`absolute inset-0 h-full w-full object-contain ${
                    sharpPreviewReady
                      ? "z-[2] opacity-100"
                      : "pointer-events-none invisible z-[1] opacity-0"
                  }`}
                  onLoad={() => setSharpPreviewReady(true)}
                />
              ) : null}
            </>
          ) : (
            <div className="flex h-full items-center justify-center p-4 text-sm text-zinc-500 dark:text-zinc-400">
              {images.length === 0 ? "No images in this folder." : "Loading…"}
            </div>
          )}
        </div>

        {images.length > 0 ? (
          <div
            className="shrink-0 border-t border-zinc-200 bg-zinc-50 px-2 pt-2 dark:border-zinc-700 dark:bg-zinc-900/80"
            role="region"
            aria-label="Image filmstrip"
          >
            {/*
              Large bottom padding so the horizontal scrollbar track sits below the star row
              (overlay scrollbars otherwise sit on top of the last row of pixels).
            */}
            <ul className="m-0 flex list-none gap-2 overflow-x-auto overflow-y-hidden pb-10 pt-0.5">
              {viewIndices.map((idx) => {
                const f = images[idx];
                if (!f) return null;
                return (
                <FilmstripThumb
                  key={f.path}
                  path={f.path}
                  name={f.name}
                  selected={selectedPaths.includes(f.path)}
                  isActive={
                    selectedPaths.length <= 1 ? true : f.path === activePath
                  }
                  stars={ratingMapRef.current.get(f.path) ?? 0}
                  onSelectPath={handleSelectFilmstrip}
                  onRateStar={handleRateStar}
                  onThumbReady={registerThumb}
                  onPrefetchPreview={prefetchPreviewIfNeeded}
                  prefetchedUrl={thumbMapRef.current.get(f.path) ?? null}
                  thumbFailed={thumbFailedMapRef.current.has(f.path)}
                />
                );
              })}
            </ul>
          </div>
        ) : null}
      </div>

      {other.length > 0 && !otherFilesListHidden ? (
        <ul
          className="m-0 max-h-40 shrink-0 list-none space-y-0.5 overflow-y-auto p-0"
          role="list"
          aria-label="Non-image files in this folder"
        >
          {other.map((f) => (
            <li
              key={f.path}
              className="rounded border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-sm text-zinc-950 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100"
            >
              <span className="break-all">{f.name}</span>
            </li>
          ))}
        </ul>
      ) : null}
    </div>
  );
}
