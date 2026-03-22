# Multi-image comparison preview — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add filmstrip multi-select and an automatic comparison grid in the preview panel when two or more images are selected, with keyboard and rating behavior per `docs/superpowers/specs/2026-03-22-multi-image-comparison-preview-design.md`.

**Architecture:** Keep `ratingMapRef`, `previewUrlMapRef`, and Tauri invokes in `FileList.tsx`; extract pure selection/grid math to testable modules; add a memoized `PreviewGrid` (or `MultiView`) component for layout and tiles; extend `useFilmstripKeyboard` + snapshot types so single-select behavior stays unchanged when `selectedPaths.length === 1`.

**Tech stack:** React 19, TypeScript, Vitest, Tauri `invoke`, existing `withSelectedPreviewConcurrency` / `withBackgroundPreviewConcurrency` from `src/lib/previewLimiter.ts`.

**Spec:** `docs/superpowers/specs/2026-03-22-multi-image-comparison-preview-design.md`

---

## File map

| File | Role |
|------|------|
| `src/lib/filmstripSelection.ts` (new) | Pure helpers: toggle path, shift-range in `imagePaths`, cap to 10 preserving order, grid column count from tile count, arrow navigation indices |
| `src/lib/filmstripSelection.test.ts` (new) | Unit tests for helpers |
| `src/components/PreviewGrid.tsx` (new) | CSS grid layout, memoized tile: image, filename, stars, active border |
| `src/components/FileList.tsx` | Replace `selectedPath` with `selectedPaths` + `activePath`; filmstrip pointer modifiers; conditional preview (single vs grid); grid `ensure_preview` effect |
| `src/lib/useFilmstripKeyboard.ts` | Snapshot + Escape / arrows / digits branching for `selectedPaths.length >= 2` |
| `src/lib/filmstripKeyboard.ts` | Optional small exports (e.g. `gridLayoutDimensions(count)`) if not placed in `filmstripSelection.ts` |
| `src/components/FileList.test.tsx` | Extend mocks/tests for multi-select and keyboard where feasible |

---

### Task 1: Pure selection + grid layout helpers

**Files:**
- Create: `src/lib/filmstripSelection.ts`
- Create: `src/lib/filmstripSelection.test.ts`

- [ ] **Step 1: Write tests first** for:
  - `capGridPaths(selectedPaths: string[], max: number): string[]` — order preserved, slice first N
  - `gridDimensions(tileCount: number): { columns: number; rows: number }` — match spec (2→2×1, 3→3×1, 4→2×2, 5–6→3×2, 7–8→4×2, 9–10→5×2; for `tileCount === 1` return 1×1 for callers that branch on single vs multi)
  - `navigateGridIndex(index, deltaCol, deltaRow, columns, length)` — clamp at edges
  - `rangeSelect(anchorIndex, clickIndex, imagePaths): string[]` — inclusive range in folder order
  - `togglePathInOrder(currentOrdered, path): string[]` — add/remove preserving relative order of others

- [ ] **Step 2: Run tests** — `pnpm exec vitest run src/lib/filmstripSelection.test.ts` — expect FAIL until implementation exists

- [ ] **Step 3: Implement** minimal functions in `filmstripSelection.ts`

- [ ] **Step 4: Run tests** — expect PASS

- [ ] **Step 5: Commit** — `git add src/lib/filmstripSelection.ts src/lib/filmstripSelection.test.ts && git commit -m "feat: add filmstrip selection and grid layout helpers"`

---

### Task 2: State model in FileList — multi-select without grid UI

**Files:**
- Modify: `src/components/FileList.tsx`

- [ ] **Step 1:** Introduce `selectedPaths: string[]` and `activePath: string | null` state (or derive `activePath` from index — spec requires stable active for Escape). When folder loads / entries change, migrate existing effect: if previous selection invalid, default to `imgs[0].path` as **single** `[path]`.

- [ ] **Step 2:** Replace `setSelectedPath` usages with:
  - Plain click → `[path]`
  - Cmd/Ctrl+click → `togglePathInOrder(selectedPaths, path)` (only paths in `imagePaths`)
  - Shift+click → range from stored **anchor** (ref: last non-shift click path or index) to clicked path

- [ ] **Step 3:** Derive `selectedPath = selectedPaths[0] ?? null` **only** when `length === 1` for existing single-preview code paths **or** update all consumers to use `selectedPaths[0]` explicitly — goal: **single mode** when `length === 1` identical to today.

- [ ] **Step 4:** Set `activePath` when entering multi-select: when `length` goes from 1 to 2+, set `activePath` to `gridPaths[0]` (first in capped list). When capped list identity changes, reset active if current active not in list.

- [ ] **Step 5:** Update `FilmstripThumb` props: `selected={selectedPaths.includes(path)}`, add `isActive={path === activePath}` (or single `selectionState`) for stronger highlight on active thumb when `length >= 2`.

- [ ] **Step 6:** Update `keyboardSnapshotRef`, `selectedPathForThumbPriorityRef`, `useNavigationHeat` input — use **`activePath` when `length >= 2`**, else `selectedPaths[0]` for heat/thumb priority consistency.

- [ ] **Step 7:** Run `pnpm exec vitest run` and fix regressions in `FileList.test.tsx`

- [ ] **Step 8:** Commit — `git commit -am "feat(filmstrip): multi-select state and filmstrip handlers"`

---

### Task 3: PreviewGrid component

**Files:**
- Create: `src/components/PreviewGrid.tsx`

- [ ] **Step 1:** Implement grid container with `gridTemplateColumns` / `gridTemplateRows` from `gridDimensions(gridPaths.length)`; `min-h-0` / `overflow-hidden` so tiles never spill.

- [ ] **Step 2:** `PreviewTile` as `memo` child: props `path`, `name`, `imageUrl | null`, `stars`, `isActive`, `onImageLoad?`. Tailwind: `object-contain`, filename `truncate`, star row read-only (match `FilmstripThumb` styling loosely).

- [ ] **Step 3:** Active tile: distinct ring/border classes (match design language with existing blue selection).

- [ ] **Step 4:** Export `PreviewGrid`; no Tauri in this file.

- [ ] **Step 5:** Commit — `git add src/components/PreviewGrid.tsx && git commit -m "feat: add PreviewGrid for multi-image comparison"`

---

### Task 4: Grid preview loading + render branch

**Files:**
- Modify: `src/components/FileList.tsx`

- [ ] **Step 1:** Compute `gridPaths = capGridPaths(selectedPaths, 10)`.

- [ ] **Step 2:** When `selectedPaths.length >= 2`, render `<PreviewGrid paths={gridPaths} ... />` in the preview panel instead of single-image stack. Pass URLs from `previewUrlMapRef.current.get(path)`; show loading placeholder per tile until URL exists.

- [ ] **Step 3:** Add `useEffect` (or single async on dependency change): when `gridPaths` changes, `Promise.all` for each path not in `previewUrlMapRef`, each wrapped in `withSelectedPreviewConcurrency` + `ensurePreviewForMain`, then `setPreviewUrlVersion` **once** after all settle (or bump per success — avoid N full re-renders if possible; batching version bump is OK).

- [ ] **Step 4:** **Do not** run single-image debounced preview effect when `selectedPaths.length >= 2` (guard early return).

- [ ] **Step 5:** `useLayoutEffect` clearing sharp/fallback: run for **active** path in single mode; in grid mode either omit single-preview sharp state or reset per-tile local state inside `PreviewGrid`.

- [ ] **Step 6:** Commit — `git commit -am "feat: load grid previews and render PreviewGrid in FileList"`

---

### Task 5: Keyboard — Escape, arrows, batch ratings

**Files:**
- Modify: `src/lib/useFilmstripKeyboard.ts`
- Modify: `src/lib/filmstripKeyboard.ts` (if needed)
- Modify: `src/components/FileList.tsx` — pass `applyRatingBatch` or extend `applyRating`

- [ ] **Step 1:** Extend `FilmstripKeyboardSnapshot` with `selectedPaths`, `activePath`, `setActivePath`, `gridPaths`, `setSelectedPaths`, and `gridColumns` (or pass `navigateActive` callback from FileList to avoid duplicating layout).

- [ ] **Step 2:** When `selectedPaths.length >= 2` and not editable focused:
  - **Escape** → `setSelectedPaths([activePath])` and `activePath` that path (or clear multi to single)
  - **Arrows** → update `activePath` only (no filmstrip list navigation); use `navigateGridIndex` + `gridDimensions(gridPaths.length).columns`
  - **Digits 0–5** → call new **`applyRatingGrid(gridPaths, stars)`**: update `ratingMapRef` for each path, **single** `setRatingVersion(v+1)`, then `Promise.all` or sequential `invoke('set_rating', ...)` per path with `pendingRatingWritesRef` — mirror rollback on failure per path

- [ ] **Step 3:** When `length === 1`, existing arrow/digit behavior unchanged (reuse `nextSelectablePath`, `resolveToggleRating`, advance after rating).

- [ ] **Step 4:** Ensure **Enter** does not trigger special handling in grid (no default button focus steal — grid is not a form).

- [ ] **Step 5:** Add tests in `filmstripKeyboard.test.ts` or new file for pure navigation helpers; manual or component test for Escape.

- [ ] **Step 6:** Commit — `git commit -am "feat: keyboard for comparison grid (Escape, arrows, batch ratings)"`

---

### Task 6: Tests, a11y, and polish pass

- [ ] **Step 1:** `aria-label` on preview region for grid vs single; active tile `aria-current` or roving tabindex if timeboxed (minimum: labels match spec intent).

- [ ] **Step 2:** Run full `pnpm exec vitest run` and `pnpm run build` (or project equivalent).

- [ ] **Step 3:** Fix any `React.memo` prop churn — stable `useCallback` for tile handlers from parent.

- [ ] **Step 4:** Final commit — `git commit -am "test: cover multi-image comparison and polish a11y"`

---

## Verification commands

```bash
pnpm exec vitest run
pnpm run build
# If Tauri dev check needed:
pnpm exec tauri build --debug
```

---

## Plan review loop

After implementation, re-read the spec and this plan; ensure cap-by-selection-order, Enter no-op, and single-preview unchanged for one selection.
