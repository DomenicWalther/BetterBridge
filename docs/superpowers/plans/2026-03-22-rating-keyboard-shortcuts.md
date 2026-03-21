# Rating + filmstrip keyboard shortcuts — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Add global keyboard shortcuts in `FileList` for rating (1–5 / numpad), previous/next image (arrows), and auto-advance to the next image **only after a successful keyboard `set_rating`**, per [2026-03-22-rating-keyboard-shortcuts-design.md](../specs/2026-03-22-rating-keyboard-shortcuts-design.md).

**Architecture:** Pure helpers in `src/lib/filmstripKeyboard.ts` parse `KeyboardEvent` (modifiers, editable focus, `code` for `Digit1`–`Digit5` and `Numpad1`–`Numpad5`, arrows). A `useFilmstripKeyboard` hook registers `window` `keydown` in capture or bubble phase (pick **capture** if needed so `preventDefault` runs before browser scroll), calls `preventDefault` when handling, and delegates navigation/rating to `FileList` via stable refs. `FileList` refactors rating persistence into an **async** path that returns **success/failure** so keyboard flow can **await `set_rating`** and only then advance `selectedPath`. Mouse star clicks keep the current fire-and-forget behavior (no await, no advance).

**Tech Stack:** React 19, TypeScript, Vitest, `@testing-library/react` (optional for hook smoke), existing Tauri `invoke("set_rating", …)`.

---

## File map

| Role | Path |
|------|------|
| Spec | [docs/superpowers/specs/2026-03-22-rating-keyboard-shortcuts-design.md](../specs/2026-03-22-rating-keyboard-shortcuts-design.md) |
| Pure key/routing helpers | `src/lib/filmstripKeyboard.ts` |
| Unit tests (helpers) | `src/lib/filmstripKeyboard.test.ts` |
| Window listener hook | `src/lib/useFilmstripKeyboard.ts` |
| Hook tests (optional) | `src/lib/useFilmstripKeyboard.test.tsx` |
| Wire hook + async rating | `src/components/FileList.tsx` |
| Regression / integration | `src/components/FileList.test.tsx` (extend) |

---

### Task 1: Pure keyboard helpers + tests

**Files:**

- Create: `src/lib/filmstripKeyboard.ts`
- Create: `src/lib/filmstripKeyboard.test.ts`

**Behavior to implement (pure, no DOM events required beyond constructing `KeyboardEvent` in tests):**

1. **`isEditableFocused(activeElement: Element | null): boolean`**  
   Return true if `activeElement` is `input`/`textarea` or `contenteditable` (check `HTMLElement.isContentEditable` when `activeElement` is `HTMLElement`).

2. **`hasBlockingModifiers(e: Pick<KeyboardEvent, "shiftKey" | "ctrlKey" | "metaKey" | "altKey">): boolean`**  
   True if any of Shift/Ctrl/Meta/Alt is pressed.

3. **`parseRatingKey(e: Pick<KeyboardEvent, "code">): number | null`**  
   Map `Digit1`…`Digit5` and `Numpad1`…`Numpad5` → `1`…`5`; else `null`.

4. **`parseArrowStep(e: Pick<KeyboardEvent, "code">): -1 | 1 | null`**  
   `ArrowLeft`/`ArrowUp` → `-1`; `ArrowRight`/`ArrowDown` → `+1`; else `null`.

5. **`resolveToggleRating(currentStars: number, digit: number): number`**  
   `digit` in `1..5`. If `currentStars === digit && digit > 0` return `0`; else return `digit`. (Matches `FilmstripThumb` toggle.)

6. **`nextSelectablePath(imagePaths: string[], selectedPath: string | null, delta: -1 | 1): string | null`**  
   Find index of `selectedPath` in `imagePaths`; if missing or empty list return `null`. Clamp: `nextIndex = index + delta`; if `nextIndex < 0` or `>= length` return `null` (no wrap). Else return `imagePaths[nextIndex]`.

- [ ] **Step 1:** Add `filmstripKeyboard.ts` with the functions above (export each for testing).

- [ ] **Step 2:** Add `filmstripKeyboard.test.ts` covering:
  - `parseRatingKey` for `Digit3` and `Numpad3`
  - `parseArrowStep` four arrows
  - `resolveToggleRating` (3→3 clears, 0→3 sets 3)
  - `nextSelectablePath` no wrap at ends and successful middle step
  - `hasBlockingModifiers` true/false
  - `isEditableFocused` with mocked `document.createElement('input')` etc.

- [ ] **Step 3:** Run `bun run test -- src/lib/filmstripKeyboard.test.ts` (or `npm run test -- …` / `pnpm` per project). Expected: all pass.

- [ ] **Step 4:** Commit

```bash
git add src/lib/filmstripKeyboard.ts src/lib/filmstripKeyboard.test.ts
git commit -m "feat(lib): filmstrip keyboard helpers for ratings and navigation"
```

---

### Task 2: Async `applyRating` (FileList only — no keyboard yet)

**Files:**

- Modify: `src/components/FileList.tsx`

**Goal:** Extract shared persistence used later by the hook. Keep **`handleRateStar`** as the **mouse** entry point (same signature, no auto-advance): internally call **`applyRating(imagePath, stars): Promise<boolean>`** that performs optimistic update, `await invoke("set_rating", …)`, rollback on failure, clears `pendingRatingWritesRef` in `finally`. Return **`true`** iff invoke succeeded.

**Important:** `applyRating` must use **`ratingByPathRef`** for rollback snapshot like today’s `handleRateStar` (lines ~353–376). **Do not** advance `selectedPath` inside `applyRating`—Task 3 will advance only from the keyboard path after `true`.

**Out of scope for this task:** `useFilmstripKeyboard`, digit keys, and auto-advance (those land in Task 3).

- [ ] **Step 1:** Introduce `applyRating` async function inside `FileList` (or `useCallback` with deps `[libraryRoot]`) returning `Promise<boolean>`.

- [ ] **Step 2:** Change `handleRateStar` to call `void applyRating(…)` (ignore promise) so mouse behavior stays fire-and-forget.

- [ ] **Step 3:** Manual smoke: `bun run tauri dev` — star click still rates; no advance.

- [ ] **Step 4:** Commit

```bash
git add src/components/FileList.tsx
git commit -m "refactor(ui): async applyRating for shared set_rating + rollback"
```

---

### Task 3: `useFilmstripKeyboard` hook + keyboard advance

**Files:**

- Create: `src/lib/useFilmstripKeyboard.ts`
- Modify: `src/components/FileList.tsx`

**Hook API (shape can vary; intent is fixed):**

- Args: **`enabled`** boolean or derived inside from refs; **`getState()`** returning `{ folderPath, entries, libraryRoot, imagePaths: string[], selectedPath, ratingByPath }` — use **refs** in `FileList` so the listener does not re-bind every render (`useRef` for latest `images.map(i => i.path)` and `selectedPath`, etc.).
- **`onNavigate(nextPath: string)`** — sets selection to `nextPath` (only called for arrow shortcuts).
- **`onKeyboardRate(path: string, stars: number)`** — async: `await applyRating(path, stars)`; if success && `stars >= 1` && `stars <= 5`, compute `next = nextSelectablePath(imagePaths, path, +1)` using **current** paths after success; if `next`, call `setSelectedPath(next)`.

**Inactive (no `preventDefault`, handler returns immediately):** all of the following must be true for shortcuts to run; otherwise no-op:

- `libraryRoot !== null`
- `entries !== null`
- `folderPath !== null`
- `imagePaths.length > 0`
- `selectedPath !== null`

**Also:** if `isEditableFocused(document.activeElement)` or `hasBlockingModifiers(event)`, no-op.

**Listener:** `window.addEventListener('keydown', handler, true)` (capture) recommended so `preventDefault` applies before scroll; verify in browser. Cleanup on unmount.

**Digit / rating path:** Map `parseRatingKey` → `resolveToggleRating(ratingByPath[selectedPath] ?? 0, digit)` → `onKeyboardRate(selectedPath, stars)`.

- [ ] **Step 1:** Implement `useFilmstripKeyboard.ts`.

- [ ] **Step 2:** Call the hook from `FileList` with refs wired to `applyRating` / `setSelectedPath` / image path list.

- [ ] **Step 3:** Run `bun run test` full suite; fix regressions.

- [ ] **Step 4:** Commit

```bash
git add src/lib/useFilmstripKeyboard.ts src/components/FileList.tsx
git commit -m "feat(ui): filmstrip keyboard shortcuts hook wired in FileList"
```

---

### Task 4: Tests + manual QA

**Files:**

- Modify: `src/components/FileList.test.tsx` (required)
- Create: `src/lib/useFilmstripKeyboard.test.tsx` (optional — only if isolating hook behavior; otherwise cover via `FileList.test.tsx`)

**Required automated coverage (matches [spec §Testing](../specs/2026-03-22-rating-keyboard-shortcuts-design.md)):**

Use the project’s existing Tauri `invoke` mock pattern from `FileList.test.tsx`. Assert:

1. **`set_rating` rejects:** after a keyboard rating attempt, **`selectedPath` is unchanged** from before the attempt (rollback stars per existing tests if applicable).
2. **Last image, successful `set_rating`:** after keyboard rating **1–5**, **`selectedPath` stays** on the same path (no advance).
3. **Handled shortcut:** when shortcuts are active, **`preventDefault`** is invoked on the `keydown` event (spy `preventDefault`).
4. **Editable guard:** with `input` focused, digit/arrow handlers do not **preventDefault** / do not change selection (or assert no navigation/rating side effects).

**Optional:** `preventDefault` + editable skip in a small `useFilmstripKeyboard.test.tsx` if that keeps `FileList.test.tsx` smaller.

- [ ] **Step 1:** Implement the required tests in `src/components/FileList.test.tsx` (extend mocks as needed).

- [ ] **Step 2:** Run `bun run test`; all green.

- [ ] **Step 3:** Manual: `bun run tauri dev` — digits rate, arrows move, last image no advance after rating, input focus disables shortcuts.

- [ ] **Step 4:** Commit

```bash
git add src/components/FileList.test.tsx
# If you added useFilmstripKeyboard.test.tsx:
git add src/lib/useFilmstripKeyboard.test.tsx
git commit -m "test: filmstrip keyboard shortcuts"
```

---

## Verification commands

```bash
bun run test
bun run build
```

Optional: `cd src-tauri && cargo test` (unchanged; no Rust edits expected).

---

## Notes for implementers

- **Race:** If user hammers keys, multiple `applyRating` may overlap for the same path. v1 can mirror current single-flight behavior implicitly; if double-invoke causes visible glitches, serialize keyboard rating (out of scope unless QA finds bugs).
- **Numpad:** Rely on `event.code` (`Numpad1`…), not `event.key`, so Num Lock does not change behavior on most layouts.
- **Spec parity:** Do not auto-advance on `stars === 0` (clear).

---

## Plan review

- After implementation, run **plan-document-reviewer** if available in your environment; otherwise self-check against the spec checklist in [2026-03-22-rating-keyboard-shortcuts-design.md](../specs/2026-03-22-rating-keyboard-shortcuts-design.md).
