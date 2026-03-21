# Navigation heat & preview priority — design spec

**Project:** BetterBridge  
**Date:** 2026-03-22  
**Builds on:** [2026-03-21-thumbnail-pipeline-design.md](./2026-03-21-thumbnail-pipeline-design.md)

## North star (non-negotiable)

**#1 priority: the absolute fastest perceived experience for the user** — responsive filmstrip navigation and the shortest practical path to a sharp main preview for the **currently selected** image. Any trade-off between “background work completes sooner” and “the active image feels instant” **must** favor the active image and overall UI responsiveness.

This does **not** require “more Tokio” by default: Rust already uses `tokio::task::spawn_blocking` for `ensure_thumbnail` / `ensure_preview`. The main levers are **fewer concurrent IPC jobs**, **strict prioritization**, and **pausing eager background fan-out** while the user is navigating quickly.

## Problem

Rapid navigation (e.g. holding an arrow key) across **uncached** images fans out many `invoke` calls: folder-wide thumbnail warming, unbounded preview work, and neighbor prefetch. That competes for IPC and renderer capacity, so **both** the main preview and the **whole window** can feel sluggish — not because decode must run on “the same core as the UI,” but because **too much work is scheduled at once**.

## Approach (chosen)

**Frontend coordination with aggressive “hot navigation” back-pressure** (see brainstorming: alternatives were a Rust-wide priority queue or pool-only tuning; this option maximizes UX speed with the smallest moving parts).

- **Hot navigation:** detected by rapid `selectedPath` changes and/or keyboard repeat within a short window.
- **While hot:**  
  - **Pause** the folder-wide `Promise.all` thumbnail warm (do not queue one job per file).  
  - **Do not** run neighbor `ensure_preview` prefetch.  
  - **Preview lane:** prioritize `ensure_preview` for the **selected** path; optionally **one-step lookahead** (next image only) only if it does not delay the current image (implementation may use a **concurrency cap of 1** for preview IPC while hot so the current selection always wins).  
  - **Visible filmstrip** cells may still load via IntersectionObserver + `withThumbnailConcurrency` (visibility-gated); the costly “warm everything” path is what we stop.
- **When cold** (user idles briefly): resume **background** folder warming at the existing concurrent thumbnail limit so the strip catches up.

Tuning constants (heat thresholds, idle ms, preview cap while hot) should err on the side of **staying hot longer** if that preserves snappiness under real keyboards.

## Out of scope (v1)

- **Rust-side cancellation** of in-flight `spawn_blocking` work (JS cancellation only skips applying stale results).  
- **Rust central job queue** (revisit only if profiling shows blocking-pool saturation after this ships).  
- **Mouse-only “heat”** (optional follow-up if needed).

## Success criteria

- Holding arrow through a **cold** large folder: **selection updates stay responsive**; main preview moves toward sharp as fast as the single priority path allows.  
- After navigation **stops**, filmstrip thumbnails **fill in** without requiring an app restart.  
- No change to thumbnail cache keying or on-disk layout.

## Implementation notes (non-binding)

- New hook or logic: e.g. `useNavigationHeat` — exposes `isHot` from selection churn + keyboard signals wired from existing filmstrip keyboard handling.  
- `FileList` gates bulk warm and neighbor prefetch on `!isHot`; preview path uses stricter concurrency while hot.  
- Tests: unit-test heat detection; component/integration tests assert fewer `invoke` patterns when hot (where practical).

## Status

**Approved** — principle and approach locked; implementation plan to follow (`writing-plans`).
