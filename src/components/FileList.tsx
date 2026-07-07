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
import {
  THUMB_LANE_MAX_CONCURRENT,
  withThumbnailConcurrency,
} from "../lib/thumbnailLimiter";
import { useDebouncedValue } from "../lib/useDebouncedValue";
import { useNavigationHeat } from "../lib/useNavigationHeat";
import {
  capGridPaths,
  extendRangeSelection,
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

/** Settle time before folder-wide background preview warming (re)starts after navigation. */
const SETTLE_PREVIEW_MS = 400;

/**
 * Photo Mechanic-style read-ahead: sharp previews for the next/previous images are
 * decoded before the user arrives, so held-arrow navigation never waits on a decode.
 */
const PREVIEW_READAHEAD_AFTER = 8;
const PREVIEW_READAHEAD_BEFORE = 2;

/**
 * Max sharp-preview URLs held in webview memory (LRU). The disk JPEG cache is the real
 * cache; keeping hundreds of multi-MB data URLs alive stalls the webview over time.
 */
const PREVIEW_URL_LRU_MAX = 48;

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
        className={`flex w-[5.5rem] flex-col overflow-hidden rounded-lg bg-[#1b1c21] transition-shadow ${
          selected
            ? isActive
              ? "ring-2 ring-blue-500"
              : "ring-2 ring-blue-500/50"
            : stars > 0
              ? "ring-1 ring-amber-500/50"
              : "ring-1 ring-white/[0.08] hover:ring-white/[0.25]"
        }`}
      >
        <button
          type="button"
          onClick={handleSelect}
          title={name}
          aria-label={`Select ${name}${stars > 0 ? `, rated ${stars} of 5` : ", not rated"}`}
          aria-current={selected ? "true" : undefined}
          className="relative block h-14 w-full shrink-0 overflow-hidden p-0"
        >
          {src && !loadError ? (
            <img
              src={src}
              alt=""
              className="pointer-events-none h-full w-full object-cover"
            />
          ) : (
            <span className="flex h-full items-center justify-center px-1 text-center font-mono text-[10px] leading-tight text-zinc-500">
              {loadError ? "—" : "…"}
            </span>
          )}
          {stars > 0 ? (
            <span
              className="pointer-events-none absolute right-1 top-1 flex min-w-[1.1rem] items-center justify-center rounded bg-amber-500/90 px-1 py-0.5 text-[9px] font-bold leading-none text-black"
              aria-hidden
            >
              {stars}
            </span>
          ) : null}
        </button>
        <div
          className="flex h-5 shrink-0 items-stretch justify-center gap-px border-t border-black/40 bg-black/30"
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
              className={`min-w-0 flex-1 text-[10px] leading-none transition-colors ${
                n <= stars
                  ? "text-amber-400 hover:text-amber-300"
                  : "text-zinc-600 hover:text-zinc-300"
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
  /** Metadata root — ratings DB lives under `{libraryRoot}/.betterbridge/`. Same as `folderPath`: each folder carries its own metadata. */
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
  /** Moving end of a shift range selection; the anchor stays fixed while Shift+Arrow grows/shrinks. */
  const selectionLeadIndexRef = useRef(0);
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
  /** Non-image files are tucked away by default — toggled from the toolbar pill. */
  const [otherFilesListHidden, setOtherFilesListHidden] = useState(true);
  /** Filter/sort controls live in a toolbar popover instead of permanent chrome. */
  const [filtersOpen, setFiltersOpen] = useState(false);
  /** Spacebar fullscreen loupe — all navigation/rating shortcuts stay active inside it. */
  const [fullscreenPreview, setFullscreenPreview] = useState(false);

  /** Selection + read-ahead paths: protected from preview LRU eviction; queued decodes outside it are dropped. */
  const previewWindowRef = useRef<Set<string>>(new Set());

  /** Paths whose bounded preview JPEG already exists on disk this session (folder-wide warming skips them). */
  const previewDiskWarmRef = useRef<Set<string>>(new Set());

  /** Mirrors `primaryPathForSingle` for async staleness checks. */
  const primaryPathRef = useRef<string | null>(null);

  /** Mirrors `gridPaths` so LRU eviction never drops a tile the comparison grid is showing. */
  const gridPathsRef = useRef<string[]>([]);

  const primaryPathForSingle =
    selectedPaths.length === 1 ? selectedPaths[0] : null;
  primaryPathRef.current = primaryPathForSingle;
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

  /** LRU-bounded sharp-preview store; evicts oldest entries not in the selection window or grid. */
  const storePreviewUrl = useCallback((path: string, url: string) => {
    previewDiskWarmRef.current.add(path);
    const map = previewUrlMapRef.current;
    if (map.get(path) === url) return;
    map.delete(path);
    map.set(path, url);
    if (map.size > PREVIEW_URL_LRU_MAX) {
      for (const key of map.keys()) {
        if (map.size <= PREVIEW_URL_LRU_MAX) break;
        if (key === primaryPathRef.current) continue;
        if (previewWindowRef.current.has(key)) continue;
        if (gridPathsRef.current.includes(key)) continue;
        map.delete(key);
      }
    }
    setPreviewUrlVersion((v) => v + 1);
  }, []);

  /** Avoid stacking duplicate `ensure_preview` calls for the same path (e.g. hover churn). */
  const prefetchingPreviewRef = useRef<Set<string>>(new Set());

  /** Paths with an `ensure_thumbnail` IPC in flight — overlapping drain runs must not re-enqueue them. */
  const thumbInFlightRef = useRef<Set<string>>(new Set());

  const thumbPhaseCompleteRef = useRef(false);

  const handleHideOtherFilesList = useCallback(() => {
    setOtherFilesListHidden(true);
  }, []);

  const handleShowOtherFilesList = useCallback(() => {
    setOtherFilesListHidden(false);
  }, []);

  const prefetchPreviewIfNeeded = useCallback(
    (path: string) => {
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
            async () => {
              // Yield the slot immediately during navigation or after a folder
              // switch — the folder-wide warming effect re-enqueues on settle.
              if (folderPathRef.current !== folderSnapshot) return null;
              if (isHotRef.current) return null;
              return ensurePreviewForMain(path);
            },
          );
          if (url === null) return;
          if (folderPathRef.current !== folderSnapshot) return;
          storePreviewUrl(path, url);
        } catch {
          /* hover prefetch is best-effort */
        } finally {
          prefetchingPreviewRef.current.delete(path);
        }
      })();
    },
    [storePreviewUrl],
  );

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
      setOtherFilesListHidden(true);
      setFiltersOpen(false);
      setFullscreenPreview(false);
      prefetchingPreviewRef.current.clear();
      thumbInFlightRef.current.clear();
      previewWindowRef.current.clear();
      previewDiskWarmRef.current.clear();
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
    setOtherFilesListHidden(true);
    setFiltersOpen(false);
    setFullscreenPreview(false);
    prefetchingPreviewRef.current.clear();
    thumbInFlightRef.current.clear();
    previewWindowRef.current.clear();
    previewDiskWarmRef.current.clear();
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

  const files = useMemo(
    () => entries?.filter((e) => !e.isDirectory) ?? [],
    [entries],
  );
  const images = useMemo(
    () => files.filter((f) => isImageFilename(f.name)),
    [files],
  );
  const other = useMemo(
    () => files.filter((f) => !isImageFilename(f.name)),
    [files],
  );

  const imagePaths = useMemo(() => images.map((i) => i.path), [images]);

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
  gridPathsRef.current = gridPaths;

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
      if (ix >= 0) {
        selectionAnchorIndexRef.current = ix;
        selectionLeadIndexRef.current = ix;
      }
    },
    onApplyGridRating: (stars) => {
      void applyRatingGrid(gridPaths, stars);
    },
    onExtendSelection: (step) => {
      const extended = extendRangeSelection(
        selectionAnchorIndexRef.current,
        selectionLeadIndexRef.current,
        step,
        viewPaths,
      );
      if (!extended) return;
      selectionLeadIndexRef.current = extended.leadIndex;
      setSelectedPaths(extended.paths);
      const leadPath = viewPaths[extended.leadIndex];
      if (leadPath) setActivePath(leadPath);
    },
    isFullscreen: () => fullscreenPreview,
    onToggleFullscreen: () => {
      // From the comparison grid, Space collapses to the active tile and opens it fullscreen.
      if (selectedPaths.length >= 2) {
        if (!activePath) return;
        setSelectedPaths([activePath]);
        const ix = viewPaths.indexOf(activePath);
        if (ix >= 0) {
          selectionAnchorIndexRef.current = ix;
          selectionLeadIndexRef.current = ix;
        }
        setFullscreenPreview(true);
        return;
      }
      if (selectedPaths.length === 0) return;
      setFullscreenPreview((f) => !f);
    },
    onExitFullscreen: () => setFullscreenPreview(false),
  };

  const handleRateStar = useCallback(
    (imagePath: string, stars: number) => {
      void applyRating(imagePath, stars);
    },
    [applyRating],
  );

  /**
   * Native non-passive wheel listener: React's onWheel is passive, so it
   * cannot preventDefault to redirect vertical wheel into horizontal scroll.
   */
  const filmstripWheelCleanupRef = useRef<(() => void) | null>(null);
  const filmstripListRef = useCallback((el: HTMLUListElement | null) => {
    filmstripWheelCleanupRef.current?.();
    filmstripWheelCleanupRef.current = null;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      const delta =
        Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta === 0) return;
      e.preventDefault();
      el.scrollLeft += e.deltaMode === WheelEvent.DOM_DELTA_LINE ? delta * 32 : delta;
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    filmstripWheelCleanupRef.current = () =>
      el.removeEventListener("wheel", onWheel);
  }, []);

  const handleSelectFilmstrip = useCallback(
    (path: string, e: MouseEvent) => {
      const idx = viewPaths.indexOf(path);
      if (idx < 0) return;
      if (e.shiftKey) {
        const anchor = selectionAnchorIndexRef.current;
        setSelectedPaths(rangeSelectPaths(anchor, idx, viewPaths));
        selectionLeadIndexRef.current = idx;
      } else if (e.metaKey || e.ctrlKey) {
        setSelectedPaths((prev) => togglePathInOrder(prev, path));
        selectionAnchorIndexRef.current = idx;
        selectionLeadIndexRef.current = idx;
      } else {
        setSelectedPaths([path]);
        selectionAnchorIndexRef.current = idx;
        selectionLeadIndexRef.current = idx;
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
      if (ix >= 0) {
        selectionAnchorIndexRef.current = ix;
        selectionLeadIndexRef.current = ix;
      }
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

  /** Fullscreen loupe only makes sense for a single image (filters/selection can change underneath). */
  useEffect(() => {
    if (selectedPaths.length !== 1) setFullscreenPreview(false);
  }, [selectedPaths]);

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

  /**
   * Drains `ensure_thumbnail` until every image has a thumb or failure. Each worker picks
   * its next target only when a slot frees: the pending path nearest the *live* selection
   * (ahead of it preferred). Jumping mid-folder re-targets generation on the next pull —
   * no restart, no duplicate work.
   */
  useEffect(() => {
    if (!folderPath || entries === null || viewPaths.length === 0) return;
    let cancelled = false;
    const folderSnapshot = folderPath;
    const indexByPath = new Map(viewPaths.map((p, i) => [p, i] as const));
    const remaining = new Set(
      viewPaths.filter(
        (p) =>
          !thumbMapRef.current.has(p) &&
          !thumbFailedMapRef.current.has(p) &&
          !thumbInFlightRef.current.has(p),
      ),
    );
    if (remaining.size === 0) return;

    const takeNext = (): string | null => {
      const sel = selectedPathForThumbPriorityRef.current;
      const selIdx = (sel != null ? indexByPath.get(sel) : undefined) ?? 0;
      let best: string | null = null;
      let bestScore = Number.POSITIVE_INFINITY;
      for (const p of remaining) {
        const i = indexByPath.get(p) ?? 0;
        const d = i - selIdx;
        // Ahead of the selection wins over behind at equal distance (arrow keys go forward).
        const score = d >= 0 ? 2 * d : -2 * d + 1;
        if (score < bestScore) {
          bestScore = score;
          best = p;
        }
      }
      if (best !== null) remaining.delete(best);
      return best;
    };

    const worker = async (): Promise<void> => {
      while (!cancelled && remaining.size > 0) {
        await withThumbnailConcurrency(async () => {
          if (cancelled) return;
          const path = takeNext();
          if (path === null) return;
          if (
            thumbMapRef.current.has(path) ||
            thumbFailedMapRef.current.has(path) ||
            thumbInFlightRef.current.has(path)
          )
            return;
          thumbInFlightRef.current.add(path);
          try {
            // Skip the invoke once the folder changed, so stale jobs don't occupy the pool.
            if (folderPathRef.current !== folderSnapshot) return;
            const cached = await invoke<string>("ensure_thumbnail", { path });
            // Register even if this run was superseded — the decode is done and
            // the URL is valid as long as we're still on the same folder.
            if (folderPathRef.current !== folderSnapshot) return;
            registerThumb(path, mediaUrlFromInvokeResult(cached));
          } catch {
            if (
              folderPathRef.current === folderSnapshot &&
              !thumbFailedMapRef.current.has(path)
            ) {
              thumbFailedMapRef.current.set(path, true);
              setThumbFailedVersion((v) => v + 1);
            }
          } finally {
            thumbInFlightRef.current.delete(path);
          }
        });
      }
    };

    void Promise.all(
      Array.from({ length: THUMB_LANE_MAX_CONCURRENT }, () => worker()),
    );
    return () => {
      cancelled = true;
    };
    // Keyed on viewPathsKey (content) — viewPaths identity churns with unrelated version bumps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [folderPath, entries, viewPathsKey, registerThumb]);

  /** Before paint so the sharp preview never shows the previous image at full opacity. */
  useLayoutEffect(() => {
    setSharpPreviewReady(false);
    setFullFallbackPath(null);
  }, [primaryPathForSingle]);

  /**
   * Bounded preview (~1920px) for the current selection — requested immediately, no settle
   * delay. During held-arrow navigation the read-ahead window below has usually decoded it
   * already; queued requests that go stale (selection moved past) skip their decode.
   */
  useEffect(() => {
    if (selectedPaths.length !== 1) return;
    const path = selectedPaths[0];
    if (previewUrlMapRef.current.has(path)) return;
    const folderSnapshot = folderPathRef.current;
    if (!folderSnapshot) return;
    void (async () => {
      try {
        const url = await withSelectedPreviewConcurrency(
          SELECTED_PREVIEW_CAP_COLD,
          async () => {
            if (folderPathRef.current !== folderSnapshot) return null;
            // Stale by the time a slot freed and no longer near the selection — skip.
            if (
              primaryPathRef.current !== path &&
              !previewWindowRef.current.has(path)
            )
              return null;
            return ensurePreviewForMain(path);
          },
          // The image under the cursor jumps ahead of queued read-ahead work.
          { urgent: true },
        );
        if (url === null) return;
        if (folderPathRef.current !== folderSnapshot) return;
        storePreviewUrl(path, url);
      } catch {
        if (
          folderPathRef.current === folderSnapshot &&
          primaryPathRef.current === path
        ) {
          setFullFallbackPath(path);
        }
      }
    })();
  }, [selectedPaths, storePreviewUrl]);

  /**
   * Read-ahead: decode sharp previews for the next {@link PREVIEW_READAHEAD_AFTER} /
   * previous {@link PREVIEW_READAHEAD_BEFORE} images at selected priority, so holding an
   * arrow key lands on already-decoded previews (Photo Mechanic behavior). Queued jobs
   * whose path fell out of the moving window skip their decode when their slot frees.
   */
  useEffect(() => {
    if (!primaryPathForSingle) {
      previewWindowRef.current = new Set();
      return;
    }
    const idx = viewPaths.indexOf(primaryPathForSingle);
    if (idx < 0) {
      previewWindowRef.current = new Set();
      return;
    }
    const ahead: string[] = [];
    for (let d = 1; d <= PREVIEW_READAHEAD_AFTER; d++) {
      if (idx + d < viewPaths.length) ahead.push(viewPaths[idx + d]);
    }
    for (let d = 1; d <= PREVIEW_READAHEAD_BEFORE; d++) {
      if (idx - d >= 0) ahead.push(viewPaths[idx - d]);
    }
    previewWindowRef.current = new Set([primaryPathForSingle, ...ahead]);
    const folderSnapshot = folderPathRef.current;
    if (!folderSnapshot) return;
    for (const path of ahead) {
      if (previewUrlMapRef.current.has(path)) continue;
      if (prefetchingPreviewRef.current.has(path)) continue;
      prefetchingPreviewRef.current.add(path);
      void (async () => {
        try {
          const url = await withSelectedPreviewConcurrency(
            SELECTED_PREVIEW_CAP_COLD,
            async () => {
              if (folderPathRef.current !== folderSnapshot) return null;
              if (!previewWindowRef.current.has(path)) return null;
              return ensurePreviewForMain(path);
            },
          );
          if (url === null) return;
          if (folderPathRef.current !== folderSnapshot) return;
          storePreviewUrl(path, url);
        } catch {
          /* read-ahead is best-effort */
        } finally {
          prefetchingPreviewRef.current.delete(path);
        }
      })();
    }
    // viewPathsKey is content-stable; viewPaths identity churns with unrelated version bumps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [primaryPathForSingle, viewPathsKey, storePreviewUrl]);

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
                storePreviewUrl(path, url);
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
  }, [selectedPaths, gridPaths, folderPath, isHot, storePreviewUrl]);

  /**
   * Background bounded preview for the rest of the folder — only after all thumbs finished
   * or failed. Warms the disk cache center-out from the current selection; paths already
   * warmed this session are skipped (their in-memory URL may have been LRU-evicted).
   */
  useEffect(() => {
    if (entries === null || isHot) return;
    if (!thumbPhaseComplete) return;
    /** Avoid prefetch storm when `isHot` goes cold ~280ms before debounced selection settles (~400ms). */
    if (primaryPathForSingle !== debouncedSelectedPath) return;
    const paths = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name))
      .map((f) => f.path);
    const ordered = sortPathsByThumbPriority(paths, primaryPathForSingle);
    for (const p of ordered) {
      if (previewDiskWarmRef.current.has(p)) continue;
      prefetchPreviewIfNeeded(p);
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
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-zinc-500">
        <p>Select a folder in the sidebar to list files.</p>
      </div>
    );
  }

  if (error) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-zinc-500">
        <p>{error}</p>
      </div>
    );
  }

  if (entries === null) {
    return (
      <div className="flex flex-1 items-center justify-center p-6 text-sm text-zinc-500">
        <p>Loading…</p>
      </div>
    );
  }

  const activeFilterCount =
    ratingFilterActiveRef.current.size + flagFilterActiveRef.current.size;
  const selectedFlag = primaryPathForSingle
    ? flagFromMaps(primaryPathForSingle, flagMapRef.current)
    : null;

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <header className="relative z-20 flex shrink-0 items-center gap-1.5 border-b border-white/[0.06] px-3 py-1.5">
        <span className="min-w-0 truncate text-xs text-zinc-400">
          {viewPaths.length === images.length
            ? `${images.length} image${images.length === 1 ? "" : "s"}`
            : `${viewPaths.length} of ${images.length} image${images.length === 1 ? "" : "s"} shown`}
          {other.length > 0
            ? ` · ${other.length} other file${other.length === 1 ? "" : "s"}`
            : ""}
        </span>
        <span className="flex-1" />
        {primaryPathForSingle ? (
          <button
            type="button"
            className="rounded-md px-2 py-1 font-mono text-[10px] text-zinc-500 hover:bg-white/[0.06] hover:text-amber-300"
            onClick={handleDebugSingleFile}
            aria-label="Temporary: log thumbnail pipeline debug JSON for selected file"
          >
            Debug single file
          </button>
        ) : null}
        {other.length > 0 ? (
          <button
            type="button"
            className={`rounded-md px-2 py-1 text-xs transition-colors ${
              otherFilesListHidden
                ? "text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
                : "bg-white/[0.08] text-zinc-100"
            }`}
            onClick={
              otherFilesListHidden
                ? handleShowOtherFilesList
                : handleHideOtherFilesList
            }
            aria-label={
              otherFilesListHidden
                ? "Show other files list"
                : "Hide other files list"
            }
            aria-pressed={!otherFilesListHidden}
          >
            Other files
          </button>
        ) : null}
        {images.length > 0 ? (
          <button
            type="button"
            className={`flex items-center gap-1.5 rounded-md px-2 py-1 text-xs transition-colors ${
              filtersOpen || activeFilterCount > 0
                ? "bg-white/[0.08] text-zinc-100"
                : "text-zinc-400 hover:bg-white/[0.06] hover:text-zinc-200"
            }`}
            onClick={() => setFiltersOpen((o) => !o)}
            aria-expanded={filtersOpen}
            aria-controls="filter-sort-popover"
            aria-label="Filter and sort images"
          >
            Filter &amp; sort
            {activeFilterCount > 0 ? (
              <span className="flex min-w-[1.1rem] items-center justify-center rounded-full bg-blue-500 px-1 py-0.5 text-[9px] font-bold leading-none text-white">
                {activeFilterCount}
              </span>
            ) : null}
          </button>
        ) : null}

        {filtersOpen && images.length > 0 ? (
          <div
            id="filter-sort-popover"
            className="absolute right-2 top-full z-30 mt-1.5 flex w-72 flex-col gap-3 rounded-xl border border-white/[0.1] bg-[#1d1e24] p-3 shadow-2xl shadow-black/60"
            role="toolbar"
            aria-label="Filter and sort images"
          >
            <div className="flex flex-col gap-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
                Rating
              </span>
              <div className="flex flex-wrap items-center gap-1">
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
                      className={`rounded-full px-2 py-0.5 text-xs font-medium transition-colors ${
                        active
                          ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/60"
                          : "text-zinc-300 ring-1 ring-white/[0.1] hover:bg-white/[0.06]"
                      }`}
                    >
                      ★{n}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <span className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500">
                Flag
              </span>
              <div className="flex flex-wrap items-center gap-1">
                {(["pick", "reject", "unflagged"] as const).map((key) => {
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
                      className={`rounded-full px-2 py-0.5 text-xs font-medium transition-colors ${
                        active
                          ? "bg-amber-500/20 text-amber-300 ring-1 ring-amber-500/60"
                          : "text-zinc-300 ring-1 ring-white/[0.1] hover:bg-white/[0.06]"
                      }`}
                    >
                      {label}
                    </button>
                  );
                })}
              </div>
            </div>
            <div className="flex flex-col gap-1.5">
              <label
                htmlFor="filelist-sort"
                className="text-[10px] font-semibold uppercase tracking-widest text-zinc-500"
              >
                Sort
              </label>
              <select
                id="filelist-sort"
                value={sortKeyRef.current}
                onChange={handleSortChange}
                className="w-full rounded-md border border-white/[0.1] bg-[#141519] px-2 py-1 text-xs text-zinc-100"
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
            </div>
          </div>
        ) : null}
      </header>

      <div
        className="relative min-h-0 flex-1 overflow-hidden bg-[#0e0f12]"
        role="region"
        aria-label={
          selectedPaths.length >= 2 ? "Image comparison grid" : "Image preview"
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
          <div className="flex h-full items-center justify-center p-4 text-sm text-zinc-500">
            {images.length === 0 ? "No images in this folder." : "Loading…"}
          </div>
        )}

        {selectedImage && selectedPaths.length === 1 ? (
          <div className="pointer-events-none absolute inset-x-0 bottom-0 z-[3] flex items-center gap-2 bg-gradient-to-t from-black/75 via-black/35 to-transparent px-3 pb-2 pt-8">
            <span
              className="min-w-0 truncate font-mono text-xs text-zinc-100"
              title={selectedImage.name}
            >
              {selectedImage.name}
            </span>
            {(ratingMapRef.current.get(selectedImage.path) ?? 0) > 0 ? (
              <span className="shrink-0 text-xs text-amber-400" aria-hidden>
                {"★".repeat(ratingMapRef.current.get(selectedImage.path) ?? 0)}
              </span>
            ) : null}
            <span className="flex-1" />
            <div className="pointer-events-auto flex shrink-0 items-center gap-1">
              <button
                type="button"
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                  selectedFlag === "pick"
                    ? "bg-emerald-500/25 text-emerald-300 ring-1 ring-emerald-500/60"
                    : "bg-black/40 text-zinc-300 ring-1 ring-white/[0.12] hover:bg-emerald-500/15 hover:text-emerald-300"
                }`}
                onClick={() => void applyFlag(primaryPathForSingle!, FLAG_PICK)}
              >
                Pick
              </button>
              <button
                type="button"
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                  selectedFlag === "reject"
                    ? "bg-rose-500/25 text-rose-300 ring-1 ring-rose-500/60"
                    : "bg-black/40 text-zinc-300 ring-1 ring-white/[0.12] hover:bg-rose-500/15 hover:text-rose-300"
                }`}
                onClick={() =>
                  void applyFlag(primaryPathForSingle!, FLAG_REJECT)
                }
              >
                Reject
              </button>
              <button
                type="button"
                className="rounded-md bg-black/40 px-2 py-1 text-xs font-medium text-zinc-300 ring-1 ring-white/[0.12] transition-colors hover:bg-white/[0.1]"
                onClick={() => void applyFlag(primaryPathForSingle!, 0)}
              >
                Clear flag
              </button>
            </div>
          </div>
        ) : null}
      </div>

      {images.length > 0 ? (
        <div
          className="shrink-0 border-t border-white/[0.06] bg-[#101114] px-2 pt-2"
          role="region"
          aria-label="Image filmstrip"
        >
          <ul
            ref={filmstripListRef}
            className="m-0 flex list-none gap-1.5 overflow-x-auto overflow-y-hidden pb-2 pt-0.5"
          >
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

      {other.length > 0 && !otherFilesListHidden ? (
        <ul
          className="m-0 max-h-32 shrink-0 list-none space-y-px overflow-y-auto border-t border-white/[0.06] bg-[#101114] p-1.5"
          role="list"
          aria-label="Non-image files in this folder"
        >
          {other.map((f) => (
            <li
              key={f.path}
              className="rounded-md px-2 py-1 font-mono text-xs text-zinc-400"
            >
              <span className="break-all">{f.name}</span>
            </li>
          ))}
        </ul>
      ) : null}

      {fullscreenPreview && selectedImage ? (
        <div
          className="fixed inset-0 z-50 flex flex-col bg-black"
          role="dialog"
          aria-modal="true"
          aria-label={`Fullscreen preview of ${selectedImage.name}`}
        >
          <div
            className="relative min-h-0 flex-1"
            onClick={() => setFullscreenPreview(false)}
          >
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
            {!previewThumbUrl && !previewSharpUrl ? (
              <div className="flex h-full items-center justify-center text-sm text-zinc-500">
                Loading…
              </div>
            ) : null}
          </div>
          <div className="flex shrink-0 items-center gap-3 border-t border-white/[0.08] bg-[#101114] px-4 py-2">
            <span
              className="min-w-0 truncate font-mono text-xs text-zinc-100"
              title={selectedImage.name}
            >
              {selectedImage.name}
            </span>
            <span className="shrink-0 text-xs tabular-nums text-zinc-500">
              {viewPaths.indexOf(selectedImage.path) + 1} / {viewPaths.length}
            </span>
            <span className="flex-1" />
            <div
              className="flex shrink-0 items-center"
              role="group"
              aria-label={
                (ratingMapRef.current.get(selectedImage.path) ?? 0) > 0
                  ? `Rated ${ratingMapRef.current.get(selectedImage.path)} of 5`
                  : "Not rated"
              }
            >
              {[1, 2, 3, 4, 5].map((n) => {
                const stars = ratingMapRef.current.get(selectedImage.path) ?? 0;
                return (
                  <button
                    key={n}
                    type="button"
                    onClick={() =>
                      handleRateStar(
                        selectedImage.path,
                        stars === n ? 0 : n,
                      )
                    }
                    aria-label={`Rate ${n} star${n === 1 ? "" : "s"}`}
                    aria-pressed={stars === n}
                    className={`px-1 text-base leading-none transition-colors ${
                      n <= stars
                        ? "text-amber-400 hover:text-amber-300"
                        : "text-zinc-600 hover:text-zinc-300"
                    }`}
                  >
                    {n <= stars ? "★" : "☆"}
                  </button>
                );
              })}
            </div>
            <div className="flex shrink-0 items-center gap-1">
              <button
                type="button"
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                  selectedFlag === "pick"
                    ? "bg-emerald-500/25 text-emerald-300 ring-1 ring-emerald-500/60"
                    : "bg-black/40 text-zinc-300 ring-1 ring-white/[0.12] hover:bg-emerald-500/15 hover:text-emerald-300"
                }`}
                onClick={() => void applyFlag(selectedImage.path, FLAG_PICK)}
              >
                Pick
              </button>
              <button
                type="button"
                className={`rounded-md px-2 py-1 text-xs font-medium transition-colors ${
                  selectedFlag === "reject"
                    ? "bg-rose-500/25 text-rose-300 ring-1 ring-rose-500/60"
                    : "bg-black/40 text-zinc-300 ring-1 ring-white/[0.12] hover:bg-rose-500/15 hover:text-rose-300"
                }`}
                onClick={() => void applyFlag(selectedImage.path, FLAG_REJECT)}
              >
                Reject
              </button>
              <button
                type="button"
                className="rounded-md bg-black/40 px-2 py-1 text-xs font-medium text-zinc-300 ring-1 ring-white/[0.12] transition-colors hover:bg-white/[0.1]"
                onClick={() => void applyFlag(selectedImage.path, 0)}
              >
                Clear flag
              </button>
            </div>
            <span className="shrink-0 text-[10px] text-zinc-600">
              Space / Esc to close
            </span>
          </div>
        </div>
      ) : null}
    </div>
  );
}
