# Navigation heat & preview priority — implementation plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Pause folder-wide thumbnail warming and preview prefetch while navigation is “hot,” cap concurrent preview IPC while hot, and resume background warming when idle — so the fastest perceived UX for rapid arrow-key browsing (see spec).

**Architecture:** A small `useNavigationHeat` hook derives **hot** from `selectedPath` changes (skip first mount) and a single **idle timer** (reset on each change). `FileList` gates bulk `Promise.all` warming and neighbor `ensure_preview` prefetch on `!isHot`. Main-viewer `ensure_preview` runs through a **preview concurrency helper** with **max 1** while hot and a higher cap (or no extra cap) when cold. Rust/Tauri commands stay unchanged; JS cancellation only avoids applying stale results.

**Tech stack:** React 19, TypeScript, Vitest, `@testing-library/react`, Tauri v2 `invoke` (unchanged).

**Spec:** [../specs/2026-03-22-navigation-heat-preview-priority-design.md](../specs/2026-03-22-navigation-heat-preview-priority-design.md)

---

## File map

| File | Role |
|------|------|
| `src/lib/useNavigationHeat.ts` | Hook: `isHot` from selection churn + idle timeout |
| `src/lib/useNavigationHeat.test.ts` | Tests for hook behavior |
| `src/lib/previewLimiter.ts` | `withPreviewConcurrency(fn, max)` — same pattern as `thumbnailLimiter.ts` (separate max for hot vs cold passed by caller) |
| `src/components/FileList.tsx` | Wire hook; gate bulk warm + neighbor prefetch; wrap preview `invoke` path |
| `src/components/FileList.test.tsx` | Adjust mocks/expectations if `invoke` counts change |

---

### Task 1: `useNavigationHeat` hook

**Files:**
- Create: `src/lib/useNavigationHeat.ts`
- Create: `src/lib/useNavigationHeat.test.ts`

- [ ] **Step 1: Write failing tests**

Cover:

- First assignment of `selectedPath` after `null` does **not** set hot (initial folder selection).
- Changing `selectedPath` from A → B sets `isHot` true.
- After `idleMs` (use fake timers) with no further changes, `isHot` becomes false.
- Each new selection change resets the idle timer (stays hot while “holding” navigation).

```ts
// Example assertions (adapt to your test utilities)
expect(result.current.isHot).toBe(false);
rerender({ selectedPath: "/a" });
expect(result.current.isHot).toBe(false);
rerender({ selectedPath: "/b" });
expect(result.current.isHot).toBe(true);
vi.advanceTimersByTime(300);
expect(result.current.isHot).toBe(false);
```

- [ ] **Step 2: Run tests — expect FAIL**

Run: `bun run test -- src/lib/useNavigationHeat.test.ts`  
Expected: FAIL (module missing or assertions fail)

- [ ] **Step 3: Implement hook**

Behavior:

- Parameters: `selectedPath: string | null`, options e.g. `{ idleMs?: number }` default **280** (tune 250–300; spec: err toward staying hot longer).
- On `selectedPath` transition: treat **first** non-null selection after `null` as initial only (no hot). Any subsequent **change** to a different string → `isHot = true`, (re)start `setTimeout` for `idleMs` then `isHot = false`.
- Cleanup timeouts on unmount and when `selectedPath` changes.
- Use `useState` + `useRef` for previous path and timer id.

- [ ] **Step 4: Run tests — expect PASS**

Run: `bun run test -- src/lib/useNavigationHeat.test.ts`  
Expected: PASS

- [ ] **Step 5: Commit**

```bash
git add src/lib/useNavigationHeat.ts src/lib/useNavigationHeat.test.ts
git commit -m "feat: useNavigationHeat for idle-after-navigation"
```

---

### Task 2: Preview concurrency limiter

**Files:**
- Create: `src/lib/previewLimiter.ts`

- [ ] **Step 1: Add limiter (same semantics as `thumbnailLimiter.ts`)**

Export `withPreviewConcurrency<T>(maxConcurrent: number, fn: () => Promise<T>): Promise<T>` **or** a factory `createPreviewLimiter(max)` returning `run<T>(fn: () => Promise<T>)` so `FileList` can call with `max = isHot ? 1 : 4` (pick a small cold cap e.g. **4** for prefetch + main so IPC stays bounded).

Recommendation: **factory** `createPreviewLimiter(max)` stored in a `useRef` updated when `isHot` flips — **or** pass `max` into a single function that reads `ref.current` to avoid stale closures. Simplest: `withPreviewConcurrency(fn, max)` where `max` is read at **acquire** time from a ref `previewMaxRef.current` set each render from `isHot ? 1 : 4`.

Actually the thumbnail limiter uses a fixed MAX at module level. For dynamic max, use a **class or closure** holding `let max = 4` and `setMax(n)` **or** pass `max` into `withPreviewConcurrency` per call (implementation must respect dynamic max on wait queue — see `thumbnailLimiter` pattern with per-invocation max).

Minimal approach: duplicate the semaphore pattern from `thumbnailLimiter.ts` but take `maxConcurrent` as argument each call:

```ts
export async function withPreviewConcurrency<T>(
  maxConcurrent: number,
  fn: () => Promise<T>,
): Promise<T> { /* same as thumbnailLimiter with MAX = arg */ }
```

- [ ] **Step 2: Commit**

```bash
git add src/lib/previewLimiter.ts
git commit -m "feat: preview concurrency limiter for ensure_preview"
```

(Optional: add `previewLimiter.test.ts` mirroring throttle tests — YAGNI if `FileList` integration tests suffice.)

---

### Task 3: Wire `FileList`

**Files:**
- Modify: `src/components/FileList.tsx`
- Modify: `src/components/FileList.test.tsx`

- [ ] **Step 1: Import and call `useNavigationHeat(selectedPath)`**

- [ ] **Step 2: Bulk thumbnail warm `useEffect` (~lines 430–457)**

Add guard: if `isHot`, return early (do not `Promise.all` the folder). When `isHot` becomes false, effect re-runs and warming proceeds.

- [ ] **Step 3: Neighbor prefetch `useEffect` (~508–517)**

If `isHot`, return immediately (no `prefetchPreviewIfNeeded` for neighbors).

- [ ] **Step 4: Main preview `useEffect` (~486–506)**

Wrap `ensurePreviewForMain(path)` in `withPreviewConcurrency(isHot ? 1 : 4, () => ...)`. Keep existing `cancelled` flag so stale results do not apply.

- [ ] **Step 5: `prefetchPreviewIfNeeded` (hover)**

Spec: visible filmstrip + hover prefetch — while hot, optional: skip hover prefetch too (same as neighbors) for strictest UX. **Recommended:** skip prefetch when `isHot` by passing `isHot` into a wrapper or checking inside callback from ref `isHotRef.current` so hover doesn’t compete. Simplest: pass `prefetchPreviewIfNeeded` that no-ops if `isHotRef.current`.

- [ ] **Step 6: Run tests**

Run: `bun run test`  
Expected: all pass; fix `FileList.test.tsx` if mocks assume unconditional bulk warm.

- [ ] **Step 7: Commit**

```bash
git add src/components/FileList.tsx src/components/FileList.test.tsx src/lib/previewLimiter.ts
git commit -m "feat: gate thumbnail warm and prefetch on navigation heat"
```

---

### Task 4: Manual QA + doc touch

**Files:**
- Optional: `docs/superpowers/manual-qa-step3.md` — add one bullet for rapid arrow through cold folder

- [ ] **Step 1: Manual check** (human): large folder, hold right arrow — main preview should feel less contended; after release, filmstrip fills.

- [ ] **Step 2: Optional README/spec line** — link implementation to spec (only if project convention).

---

## Verification commands

```bash
cd /path/to/betterbridge
bun run test
cd src-tauri && cargo test
```

---

## Plan review loop

After implementation, re-read this plan against the spec (north star: fastest UX). No separate `plan-document-reviewer` asset in repo — human review is sufficient.

---

## Execution handoff

**Plan complete and saved to `docs/superpowers/plans/2026-03-22-navigation-heat-preview-priority.md`. Two execution options:**

**1. Subagent-driven (recommended)** — Fresh subagent per task, review between tasks.

**2. Inline execution** — Execute tasks in this session using executing-plans-style checkpoints.

**Which approach?**
