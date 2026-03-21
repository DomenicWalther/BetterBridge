# Close Step 3 (thumbnail pipeline) — verification and ship

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Confirm the thumbnail pipeline matches [2026-03-21-thumbnail-pipeline-design.md](../specs/2026-03-21-thumbnail-pipeline-design.md), keep automated tests green, and complete Standard-gate manual QA before treating Step 3 as shipped.

**Architecture:** No new runtime architecture. The app already implements Approach A (on-demand `ensure_thumbnail`, disk cache under `~/.betterbridge/thumbnails/` or `BETTERBRIDGE_THUMBNAIL_CACHE`, lazy `IntersectionObserver`, `convertFileSrc` + asset protocol). This plan is verification, documentation, and optional process (git, CI).

**Tech Stack:** Tauri 2, Rust (`image`, `turbojpeg`, `sha2`), React 19 + Vite + Vitest, Tailwind 4.

---

## File map (reference)

| Area | Files |
|------|--------|
| Thumbnail generation | [src-tauri/src/thumbnail.rs](../../../src-tauri/src/thumbnail.rs) |
| Commands | [src-tauri/src/lib.rs](../../../src-tauri/src/lib.rs) |
| Asset protocol | [src-tauri/tauri.conf.json](../../../src-tauri/tauri.conf.json) |
| UI | [src/components/FileList.tsx](../../../src/components/FileList.tsx), [src/lib/thumbnailLimiter.ts](../../../src/lib/thumbnailLimiter.ts) |
| Frontend tests | [src/components/FileList.test.tsx](../../../src/components/FileList.test.tsx) |
| Spec | [2026-03-21-thumbnail-pipeline-design.md](../specs/2026-03-21-thumbnail-pipeline-design.md) |

---

### Task 1: Automated verification (Rust)

**Files:**

- Run: `src-tauri/` (crate tests)

- **Canonical automated check (Tasks 1–2):** from repo root, run `./scripts/verify-step3.sh` — runs `cargo test` in `src-tauri/` and frontend tests (`bun run test`, or `npm run test` if `bun` is unavailable).

- [x] **Step 1: Run Rust tests**

```bash
cd src-tauri && cargo test
```

Expected: all tests pass (`lib` tests: `list_directory`, `thumbnail` cache / embedded JPEG / `ensure_thumbnail` with temp cache).

**Note:** Unit tests set `BETTERBRIDGE_THUMBNAIL_CACHE` so the cache writes to a temp directory (sandbox-safe).

---

### Task 2: Automated verification (frontend)

**Files:**

- Run: repo root

- **Automated:** same `./scripts/verify-step3.sh` as Task 1 (covers Vitest).

- [x] **Step 1: Run Vitest**

```bash
bun run test
```

(or `npm run test` — `vitest run`)

Expected: all tests pass (including `FileList` thumbnail invoke / `convertFileSrc` mocks).

---

### Task 3: Manual QA (Standard gate — human)

**Files:**

- Human checklist (copy-paste): [manual-qa-step3.md](../manual-qa-step3.md)

- [ ] **Step 1: Dev app**

```bash
bun run tauri dev
```

(Or `npm run tauri dev` if you use npm.)

- [ ] **Step 2: Large folder** — Open a folder with many images; scroll quickly. UI should stay responsive; thumbnails load as rows enter view (no need to decode entire folder at once).

- [ ] **Step 3: Cache revisit** — Navigate away and back to the same folder; second visit should feel fast (disk cache hit under `~/.betterbridge/thumbnails/` or your `BETTERBRIDGE_THUMBNAIL_CACHE` if set).

- [ ] **Step 4: Mixed files** — Folder with images + non-images; non-images appear without calling `ensure_thumbnail` for them (only filenames).

- [ ] **Step 5: Failure path** — A file that cannot be thumbnailed should still show the filename; optional: no `<img>` (see `FileList.test.tsx` “thumbnail generation fails”).

- [ ] **Step 6 (optional): RAW** — If available, a RAW with embedded JPEG preview should show a thumb or placeholder per spec.

---

### Task 4: Documentation and spec alignment

**Files:**

- Modify: [spec](../specs/2026-03-21-thumbnail-pipeline-design.md) — verification section

- [x] **Step 1: Spec lists automated results and manual QA pending** — Done in this session (re-run dates when you complete manual QA).

- [ ] **Step 2: After manual QA** — Update the spec line “**Manual QA:** Pending human run” to note completion date or findings.

---

### Task 5: Commit (optional)

**Files:**

- Repository root

- [ ] **Step 1: Commit**

```bash
git add scripts/verify-step3.sh src-tauri/src/thumbnail.rs docs/superpowers/
git commit -m "fix(test): allow BETTERBRIDGE_THUMBNAIL_CACHE for thumbnail tests; docs: Step 3 verification plan"
```

Adjust paths if your repo layout differs. Initialize git first if needed: `git init`. Include `scripts/verify-step3.sh` whenever that file ships with the change.

---

## Plan review

- **Spec:** [2026-03-21-thumbnail-pipeline-design.md](../specs/2026-03-21-thumbnail-pipeline-design.md)
- **This plan:** [2026-03-21-close-step3-verification.md](./2026-03-21-close-step3-verification.md)

---

## Execution handoff

After manual QA and any spec date bump, Step 3 is **closed** for Standard gate B. Next product work can follow a new brainstorming cycle for Step 4+.

**Plan complete and saved to** `docs/superpowers/plans/2026-03-21-close-step3-verification.md`. Two execution options:

1. **Subagent-driven (recommended)** — Dispatch a fresh subagent per remaining checkbox (e.g. manual QA only), review between tasks.
2. **Inline execution** — Run the dev app and manual QA in this session, then update the spec footer.

**Which approach?** (For the remaining manual QA + optional commit steps.)
