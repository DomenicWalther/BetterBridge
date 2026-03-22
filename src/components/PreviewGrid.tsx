import { memo, useCallback } from "react"
import { gridDimensions } from "../lib/filmstripSelection"

const PreviewTile = memo(function PreviewTile({
  path,
  name,
  imageUrl,
  stars,
  isActive,
  onImageLoad,
}: {
  path: string
  name: string
  imageUrl: string | null
  stars: number
  isActive: boolean
  onImageLoad?: () => void
}) {
  const handleLoad = useCallback(() => {
    onImageLoad?.()
  }, [onImageLoad])

  return (
    <div
      className={`flex min-h-0 min-w-0 flex-col overflow-hidden rounded-md border-2 bg-white shadow-sm transition-[border-color,box-shadow] dark:bg-zinc-900 ${
        isActive
          ? "border-blue-600 ring-2 ring-blue-500/40 dark:border-blue-500"
          : "border-zinc-300 dark:border-zinc-600"
      }`}
      data-preview-path={path}
      aria-current={isActive ? "true" : undefined}
    >
      <div className="relative min-h-0 flex-1 overflow-hidden bg-zinc-50 dark:bg-zinc-950">
        {imageUrl ? (
          <img
            src={imageUrl}
            alt=""
            className="h-full w-full object-contain"
            decoding="async"
            loading="eager"
            onLoad={handleLoad}
          />
        ) : (
          <div className="flex h-full min-h-[4rem] items-center justify-center p-2 text-center font-mono text-xs text-zinc-500 dark:text-zinc-400">
            …
          </div>
        )}
      </div>
      <p
        className="shrink-0 border-t border-zinc-200 bg-white px-1 py-0.5 text-center font-mono text-[10px] leading-tight text-zinc-700 dark:border-zinc-600 dark:bg-zinc-900 dark:text-zinc-300"
        title={name}
      >
        <span className="block truncate">{name}</span>
      </p>
      <div
        className={`relative z-10 flex min-h-[1.5rem] shrink-0 justify-center gap-px border-t py-0.5 ${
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
          <span
            key={n}
            className={`min-w-0 flex-1 px-0 py-0.5 text-center text-[11px] leading-none ${
              n <= stars
                ? "text-amber-500 dark:text-amber-400"
                : "text-zinc-300 dark:text-zinc-600"
            }`}
            aria-hidden
          >
            {n <= stars ? "★" : "☆"}
          </span>
        ))}
      </div>
    </div>
  )
})

export const PreviewGrid = memo(function PreviewGrid({
  paths,
  pathToName,
  getPreviewUrl,
  getStars,
  activePath,
}: {
  paths: string[]
  pathToName: (path: string) => string
  getPreviewUrl: (path: string) => string | null
  getStars: (path: string) => number
  activePath: string | null
}) {
  const n = paths.length
  const { columns, rows } = gridDimensions(n)

  return (
    <div
      className="grid h-full min-h-0 w-full gap-1 p-1"
      style={{
        gridTemplateColumns: `repeat(${columns}, minmax(0, 1fr))`,
        gridTemplateRows: `repeat(${rows}, minmax(0, 1fr))`,
      }}
      role="region"
      aria-label={`Comparison grid, ${n} images`}
    >
      {paths.map((path) => (
        <PreviewTile
          key={path}
          path={path}
          name={pathToName(path)}
          imageUrl={getPreviewUrl(path)}
          stars={getStars(path)}
          isActive={activePath === path}
        />
      ))}
    </div>
  )
})
