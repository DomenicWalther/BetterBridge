import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import { isImageFilename } from "../lib/isImageFilename";
import { withThumbnailConcurrency } from "../lib/thumbnailLimiter";
import type { FsEntry } from "../types";

function ThumbnailCell({ path, name }: { path: string; name: string }) {
  const containerRef = useRef<HTMLLIElement>(null);
  const [inView, setInView] = useState(false);
  const [src, setSrc] = useState<string | null>(null);
  const [loadError, setLoadError] = useState(false);

  // Layout effect so the ref is attached before we observe; useEffect can run with ref still null.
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
  }, [path, inView]);

  return (
    <li
      ref={containerRef}
      className="rounded border border-zinc-300 border-l-[3px] border-l-blue-600 bg-white px-2.5 py-1.5 font-mono text-sm text-zinc-950 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100"
    >
      {src && !loadError ? (
        <img
          src={src}
          alt={`Thumbnail of ${name}`}
          className="mb-1 h-24 w-full max-w-[200px] rounded object-cover"
        />
      ) : null}
      <span className="break-all">{name}</span>
    </li>
  );
}

interface FileListProps {
  folderPath: string | null;
}

export function FileList({ folderPath }: FileListProps) {
  const [entries, setEntries] = useState<FsEntry[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!folderPath) {
      setEntries(null);
      setError(null);
      return;
    }
    let cancelled = false;
    setEntries(null);
    setError(null);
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

  const files = entries.filter((e) => !e.isDirectory);
  const images = files.filter((f) => isImageFilename(f.name));
  const other = files.filter((f) => !isImageFilename(f.name));

  return (
    <div>
      <header className="mb-2.5">
        <span className="text-sm font-medium text-zinc-600 dark:text-zinc-400">
          {images.length} image{images.length === 1 ? "" : "s"}
          {other.length > 0
            ? ` · ${other.length} other file${other.length === 1 ? "" : "s"}`
            : ""}
        </span>
      </header>
      <ul className="m-0 grid list-none gap-0.5 p-0">
        {images.map((f) => (
          <ThumbnailCell key={f.path} path={f.path} name={f.name} />
        ))}
        {other.map((f) => (
          <li
            key={f.path}
            className="rounded border border-zinc-300 bg-white px-2.5 py-1.5 font-mono text-sm text-zinc-950 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-100"
          >
            <span className="break-all">{f.name}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
