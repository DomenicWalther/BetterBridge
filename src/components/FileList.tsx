import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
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
  useFilmstripKeyboard,
  type FilmstripKeyboardSnapshot,
} from "../lib/useFilmstripKeyboard";
import type { FsEntry } from "../types";

type RatingRow = { path: string; stars: number };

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
  return convertFileSrc(cached);
}

const FilmstripThumb = memo(function FilmstripThumb({
  path,
  name,
  selected,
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
  stars: number;
  /** Stable callback; receives this row’s `path` (memo-friendly). */
  onSelectPath: (path: string) => void;
  onRateStar: (path: string, stars: number) => void;
  onThumbReady?: (path: string, url: string) => void;
  /** Warm full-res decode on hover (stable; memo-friendly). */
  onPrefetchPreview?: (path: string) => void;
  prefetchedUrl?: string | null;
  thumbFailed?: boolean;
}) {
  const containerRef = useRef<HTMLLIElement>(null);
  const handleSelect = useCallback(() => {
    onSelectPath(path);
  }, [path, onSelectPath]);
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
    if (!selected) return;
    const el = containerRef.current;
    if (!el || typeof el.scrollIntoView !== "function") return;
    el.scrollIntoView({ block: "nearest", inline: "center", behavior: "auto" });
  }, [selected, path]);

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
            ? "border-blue-600 ring-2 ring-blue-500/40 dark:border-blue-500"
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
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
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
  const keyboardSnapshotRef = useRef<FilmstripKeyboardSnapshot>({
    folderPath: null,
    entries: null,
    libraryRoot: null,
    imagePaths: [],
    selectedPath: null,
    ratingMapRef,
  });
  /** Sharp preview layer finished decoding (on top of filmstrip thumb underlay). */
  const [sharpPreviewReady, setSharpPreviewReady] = useState(false);
  const [otherFilesListHidden, setOtherFilesListHidden] = useState(false);

  const isHot = useNavigationHeat(selectedPath);
  const isHotRef = useRef(isHot);
  isHotRef.current = isHot;

  /** Thumb priority order follows selection but must not restart the worker on each arrow key. */
  const selectedPathForThumbPriorityRef = useRef(selectedPath);
  selectedPathForThumbPriorityRef.current = selectedPath;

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
      setSelectedPath(null);
      thumbMapRef.current.clear();
      thumbFailedMapRef.current.clear();
      previewUrlMapRef.current.clear();
      ratingMapRef.current.clear();
      setThumbVersion((v) => v + 1);
      setThumbFailedVersion((v) => v + 1);
      setPreviewUrlVersion((v) => v + 1);
      setRatingVersion((v) => v + 1);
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
    setThumbVersion((v) => v + 1);
    setThumbFailedVersion((v) => v + 1);
    setPreviewUrlVersion((v) => v + 1);
    setRatingVersion((v) => v + 1);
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

  const thumbPhaseComplete = useMemo(() => {
    if (images.length === 0) return false;
    const thumbs = thumbMapRef.current;
    const failed = thumbFailedMapRef.current;
    return images.every(
      (i) => thumbs.has(i.path) || failed.has(i.path),
    );
  }, [images, thumbVersion, thumbFailedVersion]);

  thumbPhaseCompleteRef.current = thumbPhaseComplete;

  const debouncedSelectedPath = useDebouncedValue(selectedPath, SETTLE_PREVIEW_MS);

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

  const handleRateStar = useCallback(
    (imagePath: string, stars: number) => {
      void applyRating(imagePath, stars);
    },
    [applyRating],
  );

  const handleSelectFilmstrip = useCallback((path: string) => {
    setSelectedPath(path);
  }, []);

  const handleDebugSingleFile = useCallback(() => {
    if (!selectedPath) return;
    void (async () => {
      const tStart = performance.now();
      try {
        const tInvoke = performance.now();
        const result = await invoke<ThumbnailDebugInfo>("debug_single_file", {
          path: selectedPath,
        });
        const invokeRoundTripMs = performance.now() - tInvoke;

        let thumbUrl: string | null =
          thumbMapRef.current.get(selectedPath) ?? null;
        if (!thumbUrl) {
          const cachedPath = await invoke<string>("ensure_thumbnail", {
            path: selectedPath,
          });
          thumbUrl = convertFileSrc(cachedPath);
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
  }, [selectedPath]);

  useFilmstripKeyboard({
    snapshotRef: keyboardSnapshotRef,
    applyRating,
    setSelectedPath,
  });

  useEffect(() => {
    if (entries === null) return;
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    if (imgs.length === 0) {
      setSelectedPath(null);
      return;
    }
    setSelectedPath((prev) => {
      if (prev && imgs.some((i) => i.path === prev)) return prev;
      return imgs[0].path;
    });
  }, [entries]);

  /** Center-out priority, constant-concurrency drain of `ensure_thumbnail` until every image has a thumb or failure. */
  useEffect(() => {
    if (!folderPath || entries === null || imagePaths.length === 0) return;
    let cancelled = false;
    const run = async () => {
      const pending = imagePaths.filter(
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
          const url = convertFileSrc(cached);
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
  }, [folderPath, entries, imagePaths, registerThumb]);

  /** Before paint so the sharp preview never shows the previous image at full opacity. */
  useLayoutEffect(() => {
    setSharpPreviewReady(false);
    setFullFallbackPath(null);
  }, [selectedPath]);

  /** Bounded preview (~1920px) for the settled selection only (debounced). */
  useEffect(() => {
    if (!debouncedSelectedPath) return;
    if (debouncedSelectedPath !== selectedPath) return;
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
  }, [debouncedSelectedPath, selectedPath, isHot, folderPath]);

  /** Background bounded preview for the rest of the folder — only after all thumbs finished or failed. */
  useEffect(() => {
    if (entries === null || isHot) return;
    if (!thumbPhaseComplete) return;
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    for (const f of imgs) {
      prefetchPreviewIfNeeded(f.path);
    }
  }, [entries, isHot, prefetchPreviewIfNeeded, thumbPhaseComplete]);

  keyboardSnapshotRef.current = {
    folderPath,
    entries,
    libraryRoot,
    imagePaths: images.map((i) => i.path),
    selectedPath,
    ratingMapRef,
  };

  void ratingVersion;
  void previewUrlVersion;

  const selectedImage =
    selectedPath !== null
      ? images.find((i) => i.path === selectedPath) ?? null
      : null;

  /** Low-res underlay from `ensure_thumbnail`; sharp layer is full-res bounded decode or rare full-file fallback. */
  const previewThumbUrl = selectedPath
    ? thumbMapRef.current.get(selectedPath) ?? null
    : null;
  const previewSharpUrl =
    selectedPath && previewUrlMapRef.current.has(selectedPath)
      ? previewUrlMapRef.current.get(selectedPath)!
      : selectedPath &&
          fullFallbackPath === selectedPath &&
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
      <header className="flex shrink-0 flex-wrap items-center gap-2">
        <span className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
          {images.length} image{images.length === 1 ? "" : "s"}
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
        {selectedPath ? (
          <button
            type="button"
            className="rounded border border-amber-400/80 bg-amber-50 px-2 py-0.5 font-mono text-xs text-amber-950 hover:bg-amber-100 dark:border-amber-700 dark:bg-amber-950/50 dark:text-amber-100 dark:hover:bg-amber-900/60"
            onClick={handleDebugSingleFile}
            aria-label="Temporary: log thumbnail pipeline debug JSON for selected file"
          >
            Debug single file
          </button>
        ) : null}
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-900/40">
        <div className="relative min-h-0 flex-1 overflow-hidden bg-zinc-100 dark:bg-zinc-950">
          {selectedImage && (previewThumbUrl || previewSharpUrl) ? (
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
              {images.map((f) => (
                <FilmstripThumb
                  key={f.path}
                  path={f.path}
                  name={f.name}
                  selected={f.path === selectedPath}
                  stars={ratingMapRef.current.get(f.path) ?? 0}
                  onSelectPath={handleSelectFilmstrip}
                  onRateStar={handleRateStar}
                  onThumbReady={registerThumb}
                  onPrefetchPreview={prefetchPreviewIfNeeded}
                  prefetchedUrl={thumbMapRef.current.get(f.path) ?? null}
                  thumbFailed={thumbFailedMapRef.current.has(f.path)}
                />
              ))}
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
