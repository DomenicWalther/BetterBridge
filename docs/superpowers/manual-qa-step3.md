# Manual QA — Step 3 (thumbnail pipeline)

Standard gate checklist. Copy commands as needed.

## 1. Dev app

```bash
bun run tauri dev
```

(`npm run tauri dev` if you use npm.)

## 2. Large folder

Open a folder with many images; scroll quickly. UI stays responsive; thumbnails load as rows enter view (not whole folder at once).

## 3. Cache revisit

Leave the folder and open it again. Second visit should feel faster (disk cache under `~/.betterbridge/thumbnails/` or `BETTERBRIDGE_THUMBNAIL_CACHE` if set).

## 4. Mixed files

Folder with images + non-images: non-images show without `ensure_thumbnail` (filename only).

## 5. Failure path

A file that cannot be thumbnailed still shows the filename; optional: no broken `<img>` (see `src/components/FileList.test.tsx` — “thumbnail generation fails”).

## 6. (Optional) RAW

If you have one: RAW with embedded JPEG preview should show a thumb or placeholder per spec.

---

**Automated checks first:** `./scripts/verify-step3.sh` from repo root.
