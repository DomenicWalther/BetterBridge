---
name: batch-conventional-commits
description: Splits large working-tree changes into multiple conventional commits, excludes paths that must not ship (ignored artifacts, secrets, noise), and sequences commits safely. Use when many agent-made changes need splitting before commit, or when the user asks to batch commits, split conventional commits, or commit agent work without bundling everything into one commit.
---

# Batch conventional commits (agent-sized diffs)

## When to use

- Working tree has many unrelated edits (typical after agents touched multiple areas)
- User wants **several small conventional commits** instead of one giant commit
- Need to **keep junk out** of history (build outputs, env files, accidental files)

## Iron rules

1. **Never commit** what `.gitignore` (and project policy) excludes — if something is tracked but should not be, stop and tell the user instead of force-adding
2. **Never commit** secrets: `.env`, `*.pem`, API keys, tokens, credentials, private keys, cookie stores
3. **Prefer excluding** generated or disposable files even if untracked: `target/`, `dist/`, `node_modules/`, coverage, `.DS_Store`, editor swap files, `*.log`
4. **One logical change per commit** — if a commit message needs "and also", split it

## Workflow

### 1. Inventory

- Run `git status` and skim **untracked + modified** paths
- Read `.gitignore` and any project docs (e.g. `CONTRIBUTING`) for commit policy
- If the project uses hooks or formatters, note whether to run them **before** staging (match existing repo practice)

### 2. Classify paths

Group changes into buckets, for example:

| Bucket | Typical `type` | Examples |
|--------|------------------|----------|
| App behavior | `feat` / `fix` | `src/`, `src-tauri/` |
| Tests only | `test` | `*.test.ts`, `tests/` |
| Tooling / CI | `chore` / `ci` | `.github/`, config |
| Docs only | `docs` | `README`, `docs/` |
| Refactors (no behavior change) | `refactor` | internal moves, renames |

Use **`scope`** when the repo already uses scopes (e.g. `feat(ui):`, `fix(tauri):`).

### 3. Exclude before staging

- **Do not** `git add .` on agent runs unless the tree is known clean
- **Stage intentionally**: `git add -- path1 path2` or `git add -p` for mixed files
- For a file with mixed concerns, **split with** `git add -p` **or** ask the user if a quick follow-up commit is acceptable

### 4. Commit order

Prefer an order that keeps the tree buildable/testable after each commit when possible:

1. Pure refactors or renames (if isolated)
2. Core behavior + types
3. Tests proving the behavior
4. Docs / changelog (if required by project)

If order does not matter, group by **area** (frontend vs Rust vs config) to simplify review.

### 5. Message format

Follow project conventions. Default shape:

```text
<type>[optional scope]: <imperative description>

[Optional body: what and why, not a dump of file names]
```

- No period at end of subject
- Imperative mood ("add", "fix", not "added", "fixes")

Common types: `feat`, `fix`, `docs`, `style`, `refactor`, `perf`, `test`, `chore`, `ci`, `build`, `revert`

### 6. Verify between commits

After each commit:

- `git status` — only remaining work should be what you plan for the next commit
- If pre-commit hooks fail, **fix or split** the commit; do not `--no-verify` unless the user explicitly allows it

### 7. Finish

- End with **clean** `git status` (or clearly listed intentionally left unstaged paths)
- Summarize for the user: list of commits (subject lines) and anything excluded or left unstaged

## Anti-patterns

- One commit titled `agent changes` spanning 50 files
- Staging `target/` or `dist/` because "the build changed"
- Putting unrelated `feat` and `fix` in the same commit to save time
- Using `git commit -a` without reviewing the full diff first on large agent runs

## Optional: commit plan first

On very large diffs, output a **short numbered plan** (bucket → paths → proposed message) and execute commits in that order. If the user prefers approval, wait; otherwise proceed.

## Related checks

- Large binary additions: confirm they are intentional assets, not accidental dumps
- Lockfile-only changes: usually `chore(deps):` or grouped with the dependency change that motivated them
