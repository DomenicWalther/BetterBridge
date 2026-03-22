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
import { THUMBNAIL_MAX_CONCURRENT, withThumbnailConcurrency } from "../lib/thumbnailLimiter";
import { useDebouncedValue } from "../lib/useDebouncedValue";
import { useNavigationHeat } from "../lib/useNavigationHeat";
import {
  useFilmstripKeyboard,
  type FilmstripKeyboardSnapshot,
} from "../lib/useFilmstripKeyboard";
import type { FsEntry } from "../types";

type RatingRow = { path: string; stars: number };

/** Settled selection before loading bounded preview (~1920px) so rapid arrow keys skip decode work. */
const SETTLE_PREVIEW_MS = 400;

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
  const [thumbByPath, setThumbByPath] = useState<Record<string, string>>({});
  /** Paths where `ensure_thumbnail` failed — counts toward “thumb phase done”. */
  const [thumbFailedByPath, setThumbFailedByPath] = useState<Record<string, true>>({});
  /** Full-res viewer URLs per path (bounded ~1920px Rust JPEG). */
  const [previewUrlByPath, setPreviewUrlByPath] = useState<Record<string, string>>({});
  /** Last resort: load original via asset protocol when bounded preview fails (rare). */
  const [fullFallbackPath, setFullFallbackPath] = useState<string | null>(null);
  const [ratingByPath, setRatingByPath] = useState<Record<string, number>>({});
  const ratingByPathRef = useRef(ratingByPath);
  ratingByPathRef.current = ratingByPath;
  /** Paths with a `set_rating` in flight — `get_ratings` must not clobber optimistic stars. */
  const pendingRatingWritesRef = useRef<Set<string>>(new Set());
  const keyboardSnapshotRef = useRef<FilmstripKeyboardSnapshot>({
    folderPath: null,
    entries: null,
    libraryRoot: null,
    imagePaths: [],
    selectedPath: null,
    ratingByPath: {},
  });
  /** Sharp preview layer finished decoding (on top of filmstrip thumb underlay). */
  const [sharpPreviewReady, setSharpPreviewReady] = useState(false);
  const [otherFilesListHidden, setOtherFilesListHidden] = useState(false);

  const isHot = useNavigationHeat(selectedPath);
  const isHotRef = useRef(isHot);
  isHotRef.current = isHot;

  /** Thumb wave order follows selection but must not restart the worker on each arrow key. */
  const selectedPathForThumbPriorityRef = useRef(selectedPath);
  selectedPathForThumbPriorityRef.current = selectedPath;

  const registerThumb = useCallback((path: string, url: string) => {
    setThumbByPath((prev) => (prev[path] === url ? prev : { ...prev, [path]: url }));
  }, []);

  const thumbRef = useRef(thumbByPath);
  thumbRef.current = thumbByPath;

  const thumbFailedRef = useRef(thumbFailedByPath);
  thumbFailedRef.current = thumbFailedByPath;

  const previewUrlRef = useRef(previewUrlByPath);
  previewUrlRef.current = previewUrlByPath;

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
    if (previewUrlRef.current[path]) return;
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
        setPreviewUrlByPath((prev) =>
          prev[path] ? prev : { ...prev, [path]: url },
        );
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
      setThumbByPath({});
      setThumbFailedByPath({});
      setPreviewUrlByPath({});
      setFullFallbackPath(null);
      setRatingByPath({});
      setOtherFilesListHidden(false);
      prefetchingPreviewRef.current.clear();
      return;
    }
    let cancelled = false;
    resetMediaFolderThumbProgress();
    setEntries(null);
    setError(null);
    setThumbByPath({});
    setThumbFailedByPath({});
    setPreviewUrlByPath({});
    setFullFallbackPath(null);
    setRatingByPath({});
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

  const thumbPhaseComplete =
    images.length > 0 &&
    images.every(
      (i) => Boolean(thumbByPath[i.path]) || Boolean(thumbFailedByPath[i.path]),
    );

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
      (i) => thumbByPath[i.path] || thumbFailedByPath[i.path],
    ).length;
    setMediaFolderThumbProgress({ total: imgs.length, ready });
  }, [folderPath, entries, thumbByPath, thumbFailedByPath]);

  useEffect(() => {
    if (!libraryRoot || entries === null) {
      if (!libraryRoot) {
        setRatingByPath({});
      }
      return;
    }
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    if (imgs.length === 0) {
      setRatingByPath({});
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
        setRatingByPath((prev) => {
          const next = { ...prev };
          for (const r of rows) {
            if (pendingRatingWritesRef.current.has(r.path)) continue;
            next[r.path] = r.stars;
          }
          return next;
        });
      } catch (err) {
        console.error(err);
        if (!cancelled) {
          setRatingByPath({});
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
      const prev = ratingByPathRef.current[imagePath] ?? 0;
      pendingRatingWritesRef.current.add(imagePath);
      setRatingByPath((map) => ({ ...map, [imagePath]: stars }));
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
        setRatingByPath((map) => ({ ...map, [imagePath]: prev }));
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

  /** Center-out waves of `ensure_thumbnail` until every image has a thumb or failure. */
  useEffect(() => {
    if (!folderPath || entries === null || imagePaths.length === 0) return;
    let cancelled = false;
    const run = async () => {
      while (!cancelled) {
        const pending = imagePaths.filter(
          (p) => !thumbRef.current[p] && !thumbFailedRef.current[p],
        );
        if (pending.length === 0) return;
        const ordered = sortPathsByThumbPriority(
          pending,
          selectedPathForThumbPriorityRef.current,
        );
        const wave = ordered.slice(0, THUMBNAIL_MAX_CONCURRENT);
        await Promise.all(
          wave.map(async (path) => {
            if (cancelled) return;
            try {
              const cached = await withThumbnailConcurrency(() =>
                invoke<string>("ensure_thumbnail", { path }),
              );
              if (cancelled) return;
              const url = convertFileSrc(cached);
              registerThumb(path, url);
              thumbRef.current = { ...thumbRef.current, [path]: url };
            } catch {
              if (!cancelled) {
                setThumbFailedByPath((prev) =>
                  prev[path] ? prev : { ...prev, [path]: true },
                );
                thumbFailedRef.current = { ...thumbFailedRef.current, [path]: true };
              }
            }
          }),
        );
      }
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
    if (previewUrlRef.current[debouncedSelectedPath]) return;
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
        setPreviewUrlByPath((prev) =>
          prev[path] === url ? prev : { ...prev, [path]: url },
        );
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
    ratingByPath,
  };

  const selectedImage =
    selectedPath !== null
      ? images.find((i) => i.path === selectedPath) ?? null
      : null;

  /** Low-res underlay from `ensure_thumbnail`; sharp layer is full-res bounded decode or rare full-file fallback. */
  const previewThumbUrl = selectedPath ? thumbByPath[selectedPath] : null;
  const previewSharpUrl =
    selectedPath && previewUrlByPath[selectedPath]
      ? previewUrlByPath[selectedPath]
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
                  stars={ratingByPath[f.path] ?? 0}
                  onSelectPath={handleSelectFilmstrip}
                  onRateStar={handleRateStar}
                  onThumbReady={registerThumb}
                  onPrefetchPreview={prefetchPreviewIfNeeded}
                  prefetchedUrl={thumbByPath[f.path] ?? null}
                  thumbFailed={Boolean(thumbFailedByPath[f.path])}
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
