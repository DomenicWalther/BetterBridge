import {
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type MouseEvent,
} from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { isImageFilename } from "../lib/isImageFilename";
import { withThumbnailConcurrency } from "../lib/thumbnailLimiter";
import type { FsEntry } from "../types";

type RatingRow = { path: string; stars: number };

/** Selection: bypass filmstrip queue so the next thumb resolves ASAP. */
async function ensureThumbnailForPreview(path: string): Promise<string> {
  const cached = await invoke<string>("ensure_thumbnail", { path });
  return convertFileSrc(cached);
}

function FilmstripThumb({
  path,
  name,
  selected,
  stars,
  onSelect,
  onRateStar,
  onThumbReady,
  prefetchedUrl,
}: {
  path: string;
  name: string;
  selected: boolean;
  stars: number;
  onSelect: () => void;
  onRateStar: (path: string, stars: number) => void;
  onThumbReady?: (path: string, url: string) => void;
  prefetchedUrl?: string | null;
}) {
  const containerRef = useRef<HTMLLIElement>(null);
  const [inView, setInView] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);

  useLayoutEffect(() => {
    setInView(false);
    setSrc(null);
    setLoadError(false);
    const el = containerRef.current;
    if (!el) {
      setInView(true);
      return;
    }

    if (typeof IntersectionObserver === "undefined") {
      setInView(true);
      return;
    }

    const obs = new IntersectionObserver(
      (entries) => {
        const e = entries[0];
        if (e?.isIntersecting) {
          setInView(true);
        }
      },
      { root: null, rootMargin: "300px", threshold: 0 },
    );
    obs.observe(el);
    return () => obs.disconnect();
  }, [path]);

  useEffect(() => {
    if (prefetchedUrl) {
      setSrc(prefetchedUrl);
      setLoadError(false);
      return;
    }
    if (!inView) return;
    let cancelled = false;
    void (async () => {
      try {
        const cached = await withThumbnailConcurrency(() =>
          invoke<string>("ensure_thumbnail", { path }),
        );
        if (!cancelled) {
          setSrc(convertFileSrc(cached));
        }
      } catch {
        if (!cancelled) setLoadError(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [path, inView, prefetchedUrl]);

  useEffect(() => {
    if (src && onThumbReady) {
      onThumbReady(path, src);
    }
  }, [src, path, onThumbReady]);

  const onStarClick = (n: number) => (e: MouseEvent) => {
    e.stopPropagation();
    if (stars === n && n > 0) {
      onRateStar(path, 0);
    } else {
      onRateStar(path, n);
    }
  };

  return (
    <li ref={containerRef} className="shrink-0">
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
          onClick={onSelect}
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
}

interface FileListProps {
  folderPath: string | null;
  /** Library root from “Open folder…” — ratings DB lives under `{libraryRoot}/.betterbridge/`. */
  libraryRoot: string | null;
}

export function FileList({ folderPath, libraryRoot }: FileListProps) {
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [selectedPath, setSelectedPath] = useState<string | null>(null);
  const [thumbByPath, setThumbByPath] = useState<Record<string, string>>({});
  const [ratingByPath, setRatingByPath] = useState<Record<string, number>>({});
  const ratingByPathRef = useRef(ratingByPath);
  ratingByPathRef.current = ratingByPath;
  /** Full-resolution preview decoded in the webview (EXIF-oriented by the engine). */
  const [fullPreviewReady, setFullPreviewReady] = useState(false);

  const registerThumb = useCallback((path: string, url: string) => {
    setThumbByPath((prev) => (prev[path] === url ? prev : { ...prev, [path]: url }));
  }, []);

  const thumbRef = useRef(thumbByPath);
  thumbRef.current = thumbByPath;

  useEffect(() => {
    if (!folderPath) {
      setEntries(null);
      setError(null);
      setSelectedPath(null);
      setThumbByPath({});
      setRatingByPath({});
      return;
    }
    let cancelled = false;
    setEntries(null);
    setError(null);
    setThumbByPath({});
    setRatingByPath({});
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
          rootPath: libraryRoot,
          paths: imgs.map((i) => i.path),
        });
        if (cancelled) return;
        // Merge so a slow get_ratings response cannot wipe a newer optimistic rating.
        setRatingByPath((prev) => {
          const next = { ...prev };
          for (const r of rows) {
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

  const handleRateStar = useCallback(
    async (imagePath: string, stars: number) => {
      if (!libraryRoot) return;
      const prev = ratingByPathRef.current[imagePath] ?? 0;
      setRatingByPath((map) => ({ ...map, [imagePath]: stars }));
      try {
        await invoke("set_rating", {
          rootPath: libraryRoot,
          path: imagePath,
          stars,
        });
      } catch (e) {
        console.error(e);
        setRatingByPath((map) => ({ ...map, [imagePath]: prev }));
      }
    },
    [libraryRoot],
  );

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

  /** After listing completes, warm thumbnails for the whole folder in the background. */
  useEffect(() => {
    if (entries === null) return;
    const imgs = entries
      .filter((e) => !e.isDirectory)
      .filter((f) => isImageFilename(f.name));
    if (imgs.length === 0) return;
    let cancelled = false;
    void Promise.all(
      imgs.map((f) =>
        withThumbnailConcurrency(async () => {
          if (cancelled) return;
          if (thumbRef.current[f.path]) return;
          try {
            const cached = await invoke<string>("ensure_thumbnail", {
              path: f.path,
            });
            if (cancelled) return;
            registerThumb(f.path, convertFileSrc(cached));
          } catch {
            /* skip failed files */
          }
        }),
      ),
    );
    return () => {
      cancelled = true;
    };
  }, [entries, registerThumb]);

  /** Resolve selection thumb immediately (not behind filmstrip concurrency). */
  useEffect(() => {
    if (!selectedPath) return;
    if (thumbRef.current[selectedPath]) return;
    let cancelled = false;
    const path = selectedPath;
    void (async () => {
      try {
        const url = await ensureThumbnailForPreview(path);
        if (cancelled) return;
        registerThumb(path, url);
      } catch {
        /* no thumbnail — preview falls back below */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [selectedPath, registerThumb]);

  /** Before paint so full-res never paints the previous file at full opacity. */
  useLayoutEffect(() => {
    setFullPreviewReady(false);
  }, [selectedPath]);

  const selectedImage =
    selectedPath !== null
      ? images.find((i) => i.path === selectedPath) ?? null
      : null;

  /** Fast path: Rust cache JPEG (EXIF-corrected). High-res: original file via asset protocol. */
  const previewThumbUrl = selectedPath ? thumbByPath[selectedPath] : null;
  const previewFullSrc = selectedImage ? convertFileSrc(selectedImage.path) : null;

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
      <header className="shrink-0">
        <span className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
          {images.length} image{images.length === 1 ? "" : "s"}
          {other.length > 0
            ? ` · ${other.length} other file${other.length === 1 ? "" : "s"}`
            : ""}
        </span>
      </header>

      <div className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden rounded-lg border border-zinc-200 bg-white shadow-sm dark:border-zinc-700 dark:bg-zinc-900/40">
        <div className="relative min-h-0 flex-1 overflow-hidden bg-zinc-100 dark:bg-zinc-950">
          {selectedImage && previewFullSrc ? (
            <>
              {/*
                Full-res must stay *under* the thumb until decode completes. A full-size
                img with opacity-0 on top still composites above the thumb in WebKit → black flash.
                Thumb z-[2] while loading; full uses visibility:hidden until onLoad, then swaps.
              */}
              {previewThumbUrl ? (
                <img
                  src={previewThumbUrl}
                  alt=""
                  decoding="async"
                  className={`absolute inset-0 h-full w-full object-contain ${
                    fullPreviewReady ? "z-0 opacity-0" : "z-[2] opacity-100"
                  }`}
                  aria-hidden
                />
              ) : null}
              <img
                src={previewFullSrc}
                alt={`Preview of ${selectedImage.name}`}
                loading="eager"
                decoding="async"
                fetchPriority="high"
                className={`absolute inset-0 h-full w-full object-contain ${
                  fullPreviewReady
                    ? "z-[2] opacity-100"
                    : "pointer-events-none invisible z-[1] opacity-0"
                }`}
                onLoad={() => setFullPreviewReady(true)}
              />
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
                  onSelect={() => setSelectedPath(f.path)}
                  onRateStar={handleRateStar}
                  onThumbReady={registerThumb}
                  prefetchedUrl={thumbByPath[f.path] ?? null}
                />
              ))}
            </ul>
          </div>
        ) : null}
      </div>

      {other.length > 0 ? (
        <ul className="m-0 max-h-40 shrink-0 list-none space-y-0.5 overflow-y-auto p-0">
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
