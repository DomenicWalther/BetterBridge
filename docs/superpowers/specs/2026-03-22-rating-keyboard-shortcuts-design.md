# Rating + filmstrip keyboard shortcuts — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22  
**Relates to:** [2026-03-21-step4-star-ratings-design.md](./2026-03-21-step4-star-ratings-design.md) (Step 4 listed keyboard shortcuts as out of scope for v1; this spec adds them)

## Context

Star ratings and filmstrip navigation live in `FileList` (`selectedPath`, `images` order, `handleRateStar` → `set_rating`). There is no global keyboard handling yet. This spec adds **keyboard shortcuts** for rating (1–5), **previous/next image**, and **auto-advance to the next image after a keyboard-applied rating**.

## Requirements

| Topic | Decision |
|--------|-----------|
| Rating keys | **1–5** (main row) and **Numpad 1–5** set rating on the **currently selected** image |
| Toggle clear | Pressing **n** when current rating is already **n** clears to **0** (same behavior as clicking the same star again in `FilmstripThumb`) |
| Next / previous | **Arrow Right** and **Arrow Down** → next image in filmstrip order; **Arrow Left** and **Arrow Up** → previous |
| Bounds | **No wrap**: at first image, “previous” is a no-op; at last image, “next” is a no-op |
| After keyboard rating | After a **successful** `set_rating` that sets **1–5** via keyboard, advance **selection** to the next image; on **last** image, **stay** (no wrap). Clear-to-0 never advances. |
| After mouse rating | **No** auto-advance (star clicks behave as today) |
| Focus guard | Shortcuts **inactive** when focus is in `input`, `textarea`, or `contenteditable` |
| Modifiers | Shortcuts run only for **unmodified** keys: if **Shift**, **Ctrl**, **Meta**, or **Alt** is down, **do not** handle (preserve OS/browser bindings and avoid ambiguous Shift+Arrow behavior) |
| Inactive states | No-ops when: **`libraryRoot` is null** (same gate as `handleRateStar`), **`entries === null`** (loading), **`folderPath` is null**, **`images.length === 0`**, or **`selectedPath` is null** |
| `preventDefault` | When a shortcut is **handled** (navigation or rating), call **`preventDefault()`** on the event so arrow keys do not scroll the page or a scrollable ancestor unexpectedly |
| Backend | **No** new Tauri commands; reuse existing `set_rating` |

**Global behavior:** Listeners are on **`window`**. Except for the editable-field guard, shortcuts apply even when **focus is on a button** (e.g. filmstrip or stars)—this is intentional so triage works without first focusing the background.

## Architecture

### Module boundary

- **Approach:** Extract shortcut logic into a **dedicated hook** (e.g. `useFilmstripKeyboard` in `src/lib/`) so `FileList` stays readable and **unit tests** can target key handling and edge cases without mounting the full UI.
- **Composition:** `FileList` passes **stable callbacks** (`onRateStars`, `onSelectIndex`, `getState`) or equivalent refs for current `selectedPath`, `images`, `libraryRoot`, and loading/folder flags. The hook registers `keydown` on `window` (or a container ref if we later scope focus) and calls into existing selection/rating paths.

### Data flow

1. **Navigation:** Map arrow keys to `selectedPath` changes by index in the `images` array (same order as filmstrip).
2. **Rating:** Map digit keys to `stars` 1–5; share the **same** optimistic `ratingByPath` update + `invoke("set_rating", …)` path as `handleRateStar`, extended so the keyboard path can request **advance selection on success** only.
3. **Auto-advance timing:** For keyboard-applied **1–5**, update stars optimistically as today, **await** `set_rating`; on **success**, change **`selectedPath`** to the next image (unless at last index). On **failure**, roll back **`ratingByPath` only**—**selection never changes** because advance was never committed.

### Error handling

- If any **inactive-state** condition applies (see table), key handlers are no-ops.
- Failed `set_rating`: revert **`ratingByPath`** per existing behavior; **selection** unchanged.

## Testing

- **Vitest:** Pure functions or hook test utilities for: focus guard (mock `activeElement`), modifier guard, index clamping (no wrap), “same digit clears”, last-image no-advance after successful keyboard rating, **no selection change** when `set_rating` fails (mock rejection).
- **Optional:** Component test that fires synthetic `keydown` on `window` when focus is not in an input.

## Out of scope (v1)

- User-configurable key bindings, help overlay, or cheatsheet UI
- Wrapping from last to first (or first to last)
- Auto-advance on mouse-driven rating
- Undo/redo

## Success criteria

- User can rate with **1–5** / numpad and move with **arrows** without using the mouse, with shortcuts disabled while typing in editable fields.
- After a **successful** keyboard-driven rating of **1–5**, **selection** moves to the **next** image except on the **last** image.
- Mouse star interaction is unchanged (no auto-advance).

## Status

Approved in brainstorming (2026-03-22): **Approach 2** (dedicated hook); auto-advance **only** when rating is applied via **keyboard**, and **only after** successful `set_rating`.
