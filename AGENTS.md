# AGENTS.md — Antigravity Session Compass Workspace & Commit Protocol

## 1. Project Overview

- **Repo**: `antigravity-session-compass` — Antigravity 2.0 MCP App + Lifecycle Hook plugin for two-stage automatic session renaming, fresh-memory 1-second triage, and local `node:sqlite` FTS5 cross-dimensional session indexing.
- **Runtime**: Node `>= 22.5` ESM, strict TypeScript (compiled to `dist/`), built-in `node:sqlite` & `node:test`, minimal runtime dependencies (`@modelcontextprotocol/sdk` and `@modelcontextprotocol/ext-apps` only).
- **Windows PowerShell Note**: `npm.ps1` may be blocked by ExecutionPolicy; run `node ...` or `npm.cmd ...` directly, and use `;` instead of `&&` in PowerShell 5.1.

## 2. Hard Architectural Invariants

- `[official-writeback-only]`: Never directly mutate `.pb`, `.pbtxt`, or Antigravity internal SQLite databases; all annotation writes go through `ConversationService/UpdateConversation` via `apply-sync.mjs`.
- `[implicit-human-lock]`: Compare live `annotations.title` against `last_auto_title` before every auto-write; any mismatch locks the session permanently against auto-overwrite.
- `[top-level-only-hooks]`: Lifecycle hooks only act when `conversationId === rootConversationId`, `terminationReason === "NO_TOOL_CALL"`, `fullyIdle === true`, and `continuationActive !== true`.
- `[max-600-lines]`: Every production source/script file strictly `<= 600` physical lines.
- `[no-private-rules-in-git]`: User-specific `rename_rules.json` lives exclusively in `${PLUGIN_DATA}` and is never committed.

## 3. Canonical 11 Scopes

| Scope | Owned Paths |
| :--- | :--- |
| `rules` | `src/rules/**`, `config/rename_rules.default.json`, `test/rules/**` |
| `extract` | `src/extract/**`, `test/extract/**` |
| `index` | `src/index/**`, `test/index/**` |
| `sync` | `src/sync/**`, `scripts/apply-sync.mjs`, `test/sync/**` |
| `ai` | `src/ai/**`, `schemas/**`, `test/ai/**` |
| `hooks` | `src/hooks/**`, `hooks.json`, `test/hooks/**` |
| `mcp` | `src/mcp/**`, `test/mcp/**` |
| `ui` | `ui/**`, `test/ui/**` |
| `plugin` | `plugin.json`, `mcp_config.json`, `assets/**` |
| `tooling` | `scripts/validate-commit-msg.mjs`, `scripts/setup-git-hooks.mjs`, `scripts/check-line-limits.mjs`, `.githooks/**`, `.gitattributes`, `.gitignore`, `.gitmessage`, `AGENTS.md`, `package.json`, `README.md`, `docs/**`, `test/tooling/**` |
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

- **Required Checks**: `node --test "test/**/*.test.mjs"` and `node scripts/check-line-limits.mjs`.
- **Hook Enforcement**: `.githooks/commit-msg` runs `scripts/validate-commit-msg.mjs`. **Never use `git commit --no-verify`.**
- **Windows Commit Tip**: Use `git commit -F <msg-file>` to avoid PowerShell quoting/newline mangling.
