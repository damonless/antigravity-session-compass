# AGENTS.md — Antigravity Session Compass Workspace & Commit Protocol

## 1. Project Overview

- **Repo**: `antigravity-session-compass` (`v2.0.0`) — Zero-UI, zero-dependency Antigravity 2.0 lifecycle plugin for continuous semantic session renaming, implicit preference learning from sidebar edits, and safe CLI/Skill operations.
- **Runtime**: Node `>= 22.5` ESM, strict TypeScript (compiled to `dist/`), built-in `node:sqlite` & `node:test`, **0 external runtime dependencies** (devDeps: `typescript`, `@types/node` only).
- **Windows PowerShell Note**: `npm.ps1` may be blocked by ExecutionPolicy; run `node ...` or `npm.cmd ...` directly, and use `;` instead of `&&` in PowerShell 5.1.

## 2. Hard Architectural Invariants

- `[official-writeback-only]`: Never directly mutate `.pb`, `.pbtxt`, or Antigravity internal SQLite databases; all annotation writes go through `ConversationService/UpdateConversation` via `scripts/apply-sync.mjs`.
- `[implicit-human-lock]`: Separate `remote.annotations.title` from `remote.state.summary` and compare live `annotations.title` against `last_auto_title` / `pending_auto_title` before every auto-write; any human edit locks permanently and feeds `learned_exemplars`.
- `[top-level-only-hooks]`: Lifecycle hooks only act when `conversationId === rootConversationId`, `COMPASS_INTERNAL_REFINE !== "1"`, and (for `Stop`) `fullyIdle === true && continuationActive !== true && !error`.
- `[ps51-safe-title-arg]`: Inline `[TitleSync]` uses single-quoted `--title '【前缀】正文'` banning ASCII `' " $ \` ; | & \`; `normalizeFinalTitle` strips control and shell-unsafe characters on entry.
- `[max-600-lines]`: Every production source/script file strictly `<= 600` physical lines (`src/` and `scripts/`).
- `[no-private-rules-in-git]`: User-specific `preferences.json`, `rename_rules.json`, and `index.db` live exclusively in `${PLUGIN_DATA}` and are never committed.

## 3. Canonical Scopes (Retains `mcp`/`ui` for Historical Commits)

| Scope | Owned Paths |
| :--- | :--- |
| `rules` | `src/rules/**`, `config/rename_rules.default.json`, `test/rules/**` |
| `extract` | `src/extract/**`, `test/extract/**` |
| `index` | `src/index/**`, `test/index/**` |
| `sync` | `src/sync/**`, `scripts/apply-sync.mjs`, `test/sync/**` |
| `ai` | `src/ai/**`, `test/ai/**` |
| `hooks` | `src/hooks/**`, `hooks.json`, `test/hooks/**` |
| `mcp` | *(removed in v2.0.0; kept for commit history compatibility)* |
| `ui` | *(removed in v2.0.0; kept for commit history compatibility)* |
| `plugin` | `plugin.json`, `assets/**`, `skills/**` |
| `tooling` | `scripts/validate-commit-msg.mjs`, `scripts/setup-git-hooks.mjs`, `scripts/check-line-limits.mjs`, `scripts/install-plugin.mjs`, `.githooks/**`, `.gitattributes`, `.gitignore`, `.gitmessage`, `AGENTS.md`, `package.json`, `README.md`, `docs/**`, `test/tooling/**` |
| `multi` | Cross-cutting changes touching `>= 2` scopes (requires `Scopes:` trailer) |

## 4. Commit Message Standard (English, Technical & Concise)

### Header
Format (`<= 72` chars, imperative mood, lowercase subject start, no trailing `.`):
`<type>(<scope>)[!]: <subject>`

- **Tier 2 Types** (Architectural / Feature): `feat`, `refactor`, `perf` (plus any `!` breaking change or `multi` scope).
- **Tier 1 Types** (Light): `fix`, `docs`, `test`, `chore`, `build`, `ci`, `revert`.

### Body & Native Git Trailers
- Body starts with `Why: <motivation or root cause>`.
- Final paragraph after 1 blank line contains native Git trailers:
  - `Verify:` required on ALL commits (`<command + observed result>` or `n/a (<reason>)`).
  - Tier 2 requires `>= 1` of `{Decision, Rejected, Invariant, Supersedes}` with a stable `[kebab-key]`.
  - `Scopes:` required when scope is `multi` (`>= 2` valid non-`multi` scopes).
  - `Breaking:` required when `!` is present.
  - Never add `Model:`, `Assisted-by:`, or `Generated-by:` noise trailers.

## 5. Verification & Hook Rules

- **Required Checks**: `npm.cmd run build`, `node scripts/check-line-limits.mjs`, and `node --test "test/**/*.test.mjs"`.
- **Hook Enforcement**: `.githooks/commit-msg` runs `scripts/validate-commit-msg.mjs`. **Never use `git commit --no-verify`.**
- **Windows Commit Tip**: Use `git commit -F <msg-file>` to avoid PowerShell quoting/newline mangling.
