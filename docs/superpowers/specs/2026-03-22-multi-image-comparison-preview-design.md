# Multi-image comparison preview — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22

## Context

`FileList.tsx` shows a **single** large preview when one image is selected and a **filmstrip** of thumbnails. Selection is currently a **single** `selectedPath`. This spec adds **multi-select** on the filmstrip and a **comparison grid** in the preview area when **two or more** images are selected. **No Rust changes** — reuse existing `ensure_preview` and `set_rating` / rating loading.

## Requirements summary

| Topic | Decision |
|--------|-----------|
| When grid shows | **Automatically** when `selectedPaths.length >= 2`. **No** separate key to “enter” comparison (no Enter/C to open grid). |
| Single-image preview | When `selectedPaths.length === 1`, behavior matches **today** (debounced `ensure_preview`, thumb underlay + sharp layer, unchanged). |
| Max tiles in grid | **10**. If more than 10 paths are selected, the grid shows the **first 10 in selection order** (order user added picks). Filmstrip may still show full multi-selection. |
| Filmstrip: plain click | Select **only** that path (single-item selection). |
| Filmstrip: Cmd/Ctrl+click | Toggle that path in the ordered selection set. |
| Filmstrip: Shift+click | Range from **anchor** (last non-shift click) to clicked index in **folder `imagePaths` order** (standard range semantics). |
| Active tile | Exactly one **active** path among the grid set (for highlight + keyboard). Defaults to **first path in the capped grid list** when transitioning to 2+ selected or when the capped set updates. |
| Escape | While **multi-selected** (`length >= 2`), **Escape** collapses selection to **only the active path** → single preview, one thumb selected. |
| Enter | **No-op** while the comparison grid is showing (does not open single preview or change selection). |
| Grid layout | CSS Grid, equal cells, **no overflow**; images use `object-fit: contain`. Row/column counts by tile count: 1 → full panel (single mode); 2 → 2×1; 3 → 3×1; 4 → 2×2; 5–6 → 3×2; 7–8 → 4×2; 9–10 → 5×2. |
| Per tile | Full preview via **`ensure_preview`** (not thumbnail); filename below (truncate ellipsis); star rating display; **active** border highlight. |
| Arrows (grid, `length >= 2`) | **Active tile only:** Left/Right = previous/next index in the **capped grid list**; Up/Down = move by **column count** for the current layout (one row). |
| Digits 0–5 (grid) | Apply to **every image in the capped grid set** simultaneously — optimistic updates to `ratingMapRef` for all those paths, **one** `ratingVersion` increment, **one `set_rating` invoke per path** (existing write-behind pattern; no new Rust batch API). |
| Digits (single) | Unchanged: existing filmstrip keyboard behavior for the single selected path (including toggle/advance rules already implemented). |
| Performance | Load grid previews with **`Promise.all`** on the capped set when it becomes needed; skip paths already in `previewUrlMapRef`; use `withSelectedPreviewConcurrency` / existing preview limiter patterns. **`React.memo`** on tile component so unchanged tiles do not re-render when another tile’s props change. |
| Out of scope | Zoom/pan sync, drag-resize tiles, P/X flag shortcuts in this feature, Rust changes, changing single-preview behavior beyond selection model. |

## Architecture

### State model

- Replace lone `selectedPath` with an **ordered** `selectedPaths: string[]` (or derive consistently from `Set` + order array — **order matters** for cap **B** and for active defaults).
- **`activePath`** (or active index into the capped grid list): which tile is highlighted and receives arrow navigation in grid mode.
- **`gridPaths`**: `selectedPaths.slice(0, 10)` — the paths that appear in the grid and receive batch rating.
- **Single mode** when `selectedPaths.length === 1`: `selectedPath` is `selectedPaths[0]` for compatibility with existing preview effects.

### Components

- **`FileList.tsx`**: Owns folder state, `ratingMapRef`, `previewUrlMapRef`, selection handlers, preview-loading effects, keyboard wiring.
- **New presentation component** (e.g. `PreviewGrid.tsx` or `MultiView.tsx`): Receives capped paths, layout dimensions (`columns`, `rows`), `activePath`, image URLs resolved from parent, per-path labels and stars; **memoized** tile inner component with stable callbacks where possible.

### Keyboard

- **Extend or split** `useFilmstripKeyboard` (and/or `filmstripKeyboard` helpers): when `selectedPaths.length >= 2`, handle **Escape** (collapse to active), **arrows** (grid navigation with layout-aware column count), **0–5** (batch rating for `gridPaths`). When `length === 1`, keep current behavior.
- **Do not** treat Enter as entering or exiting comparison (no-op in grid per spec).

### Preview loading

- **Single path:** Keep existing debounced `ensure_preview` for the one selected path when in single mode.
- **Grid:** When `gridPaths` changes, **`Promise.all`** preview loads for paths not in `previewUrlMapRef`; concurrent with existing limiter; no loads for paths outside the current capped set.

### Rating

- **Batch keypath:** For each path in `gridPaths`, update `ratingMapRef`, add to `pendingRatingWritesRef`, bump `ratingVersion` **once** after all in-memory updates, then fire **`set_rating`** per path (same as today’s `applyRating` — sequential or parallel per existing error handling; **no** new Rust API).

### Testing

- **Vitest:** Pure helpers for range selection, capped list, grid index navigation (column count), and keyboard routing conditions.
- **Component tests** where practical: multi-select + Escape collapse; digit batch updates `ratingMapRef` / version behavior (with mocks).

## Error handling

- **`ensure_preview` failure** for a tile: mirror single-preview fallback patterns where applicable (e.g. optional full-file fallback only if consistent with existing code paths); failed tiles show a clear placeholder state in-cell.
- **`set_rating` failure:** Roll back optimistic stars for affected paths (same as single-image path today).

## Success criteria

- Multi-select in filmstrip shows comparison grid automatically at **2+** selections; **one** selection matches current single preview.
- Cap **10** by **selection order**; Escape collapses to **active** only; Enter does **nothing** in grid.
- Batch **0–5** rates all capped grid images with one optimistic version bump and per-path persistence.
- Previews use **`ensure_preview`** concurrently with cache reuse; tiles memoized to avoid unnecessary re-renders.

## Status

Approved in brainstorming (2026-03-22): auto grid on multi-select; no Enter/C entry; cap **10** by selection order; Escape → active only; Enter no-op in grid; `MultiView`/grid component + state in `FileList`; no Rust changes.
