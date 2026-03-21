# Rating + filmstrip keyboard shortcuts — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22  
**Supersedes:** — (extends [2026-03-21-step4-star-ratings-design.md](./2026-03-21-step4-star-ratings-design.md); Step 4 listed keyboard shortcuts as out of scope for v1)

## Context

Star ratings and filmstrip navigation live in `FileList` (`selectedPath`, `images` order, `handleRateStar` → `set_rating`). There is no global keyboard handling yet. This spec adds **keyboard shortcuts** for rating (1–5), **previous/next image**, and **auto-advance to the next image after a keyboard-applied rating**.

## Requirements

| Topic | Decision |
|--------|-----------|
| Rating keys | **1–5** (main row) and **Numpad 1–5** set rating on the **currently selected** image |
| Toggle clear | Pressing **n** when current rating is already **n** clears to **0** (same behavior as clicking the same star again in `FilmstripThumb`) |
| Next / previous | **Arrow Right** and **Arrow Down** → next image in filmstrip order; **Arrow Left** and **Arrow Up** → previous |
| Bounds | **No wrap**: at first image, “previous” is a no-op; at last image, “next” is a no-op |
| After keyboard rating | After applying **1–5** via keyboard, **move to next** image; on **last** image, **stay** (no wrap) |
| After mouse rating | **No** auto-advance (star clicks behave as today) |
| Focus guard | Shortcuts **inactive** when focus is in `input`, `textarea`, or `contenteditable` |
| Modifiers | Do **not** handle shortcuts when **Ctrl**, **Meta**, or **Alt** is down (preserve OS/browser bindings). **Shift** is not combined with our shortcuts in v1 (unmodified keys only) |
| Backend | **No** new Tauri commands; reuse existing `set_rating` |

## Architecture

### Module boundary

- **Approach:** Extract shortcut logic into a **dedicated hook** (e.g. `useFilmstripKeyboard` in `src/lib/`) so `FileList` stays readable and **unit tests** can target key handling and edge cases without mounting the full UI.
- **Composition:** `FileList` passes **stable callbacks** (`onRateStars`, `onSelectIndex`, `getState`) or equivalent refs for current `selectedPath`, `images`, `libraryRoot`, and “rating disabled” flags. The hook registers `keydown` on `window` (or a container ref if we later scope focus) and calls into existing selection/rating paths.

### Data flow

1. **Navigation:** Map arrow keys to `selectedPath` changes by index in the `images` array (same order as filmstrip).
2. **Rating:** Map digit keys to `stars` 1–5; invoke the **same** optimistic + `invoke("set_rating", …)` path as `handleRateStar` (either by calling `handleRateStar` with a flag, or by extracting a shared `applyRating(path, stars, { advanceOnSuccess: boolean })` used by both filmstrip clicks and the hook).
3. **Auto-advance:** Only when the rating action originated from **keyboard** and the new value is **1–5** (not a clear-to-0), after the rating is **applied** (optimistic update is acceptable; if `set_rating` fails, revert stars and **do not** advance). On **last** image, **do not** advance after rating.

### Error handling

- If `libraryRoot` is null or ratings are otherwise disabled, key handlers are no-ops.
- Failed `set_rating`: existing rollback of `ratingByPath`; no navigation change beyond what rollback implies.

## Testing

- **Vitest:** Pure functions or hook test utilities for: focus guard (mock `activeElement`), modifier guard, index clamping (no wrap), “same digit clears”, last-image no-advance after keyboard rating.
- **Optional:** Component test that fires synthetic `keydown` on `window` when nothing is focused in an input.

## Out of scope (v1)

- User-configurable key bindings, help overlay, or cheatsheet UI
- Wrapping from last to first (or first to last)
- Auto-advance on mouse-driven rating
- Undo/redo

## Success criteria

- User can rate with **1–5** / numpad and move with **arrows** without using the mouse, with shortcuts disabled while typing in editable fields.
- After a **keyboard** rating of 1–5, focus moves to the **next** image except on the **last** image.
- Mouse star interaction is unchanged (no auto-advance).

## Status

Approved in brainstorming (2026-03-22): **Approach 2** (dedicated hook); auto-advance **only** when rating is applied via **keyboard**.
