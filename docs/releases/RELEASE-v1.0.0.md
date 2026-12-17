# Release v1.0.0 — Antigravity Session Compass

- **Version**: `v1.0.0`
- **Release Date**: `2026-12-17`
- **Target Runtime**: `Node >= 22.5` (ESM) + `Antigravity 2.0`
- **Plugin Name**: `session-compass` (MCP namespace: `session-compass_ui`)

> **Scope Notice**: Automated L1/L2 tests, line-limit checks, and packaging validation are covered by the release pipeline; interactive desktop L3 visual checks (`AC-08`, `AC-09`, `AC-13`) remain pending the user's desktop walkthrough inside Antigravity 2.0.

---

## 1. Delivered Capabilities (M0–M5)

### 1.1 Rule Engine (`src/rules/`)
- **v2 Schema Compatibility**: Imports legacy `rename_rules.json` (`projectAliases`, `multiRepoRules`, `preserveExistingTag`, `includeGitBranch`) and validates regexes on load.
- **Anti-Glued-Chinese Branch Guard**: Rejects zero-space Chinese prose glued after `分支` or `branch` while matching explicit separator patterns (e.g. `分支: feat/auth`).
- **Low-Value Prompt Filter**: Flags greetings and trivial prompts as `isLowValue` so Stage 1 never overwrites meaningful existing titles.
- **High-Entropy Title Synthesizer**: Produces space-delimited `【<project> · <branch>】<action> <topic>` titles aligned with native `Ctrl+K` token matching.

### 1.2 `Stop` Hook Stage 1 (`src/hooks/`, `src/sync/`, `scripts/apply-sync.mjs`)
- **Zero-Token Naming (`<100 ms`)**: Computes deterministic Stage 1 titles and enqueues a sync job on the first idle turn.
- **4-Gate Anti-Loop Filter**: Executes only when `conversationId === rootConversationId`, `terminationReason === "NO_TOOL_CALL"` without error, `fullyIdle === true`, and `continuationActive !== true` (plus `COMPASS_INTERNAL_REFINE=1` anti-recursion guard).
- **Case B Compliant Writeback**: Routes all title/metadata updates through `scripts/apply-sync.mjs` -> `ConversationService/UpdateConversation`, never mutating `.pb`, `.pbtxt`, or Antigravity internal SQLite files.
- **Implicit Human Lock & Snapshots**: Compares live `annotations.title` against `last_auto_title` before writing; any mismatch locks the session (`locked=1`) without overwriting, while valid writes record up to 15 rollback snapshots.

### 1.3 Stage 2 Semantic Refinement (`src/ai/`, `schemas/stage2-refine.schema.json`)
- **Stage 2A (In-Conversation Zero-Cold-Start)**: Prompts the active turn agent to pass `--title`, `--tags`, and `--outcome` into `apply-sync.mjs` once file or ticket signals appear on turns 2–3 (once per session).
- **Stage 2B (Headless Batch Refinement)**: Invokes `agy -p --output-format json --json-schema schemas/stage2-refine.schema.json --disable-slash-commands --model gemini-4-hydrogen-low` with `COMPASS_INTERNAL_REFINE=1` set in child env and automatic deterministic fallback on timeout, schema violation, or non-zero exit.

### 1.4 Dual-Surface Adaptive MCP App UI (`src/mcp/`, `ui/`)
- **Single-File Adaptive Bundle**: Compiles to `dist/ui/app.html` (`341.68 KiB` `< 1 MiB`) and detects host capabilities (`aux_pane` vs `global`).
- **`aux_pane` 1-Second Triage**: Displays recent sessions, candidate title chips, `📌` pin / `⭐` star / `📦` archive / `🔒` lock toggles, 1-line outcome input, and instant Omnibox search.
- **`global` 4-Tab Workbench**: Provides `全维检索与总览` (FTS5 + `<3`-char CJK `LIKE` fallback), `批量改名与 AI 润色`, `规则编辑器与沙盒试跑` (form/JSON dual mode + 20-session dry-run), and `快照与精准回滚`.
- **Host Theme & Persistence Contract**: Binds host theme variables (`applyDocumentTheme`, `applyHostStyleVariables`, `onhostcontextchanged`), writes user metadata immediately via `compass_save_local_meta`, and isolates internal mutations behind `visibility: ["app"]` tools.

### 1.5 Standalone Plugin Packaging (M5)
- **Zero-`node_modules` Install**: `scripts/install-plugin.mjs` copies only compiled runtime assets (`dist/`, `schemas/`, `config/`, `scripts/apply-sync.mjs`, manifests, and `assets/logo.svg`) to the target plugin directory and runs `--validate` (`--uninstall` safely removes the installed copy).

---

## 2. `AC-01` ~ `AC-18` Verification Matrix

| AC | Capability | Automated / CLI Verification | Desktop L3 Status |
| :--- | :--- | :--- | :--- |
| `AC-01` | Stage 1 `<100 ms` naming | L2 `test/hooks/stop-hook.test.mjs` passed | Pending live new-session confirm |
| `AC-02` | Stage 2 semantic refinement | L2 `test/ai/agy-refiner.test.mjs`, `stop-hook.test.mjs`, `mcp-server.test.mjs` passed; live `agy -p` probe in M5 gate | Pending live turn 2–3 confirm |
| `AC-03` | Implicit human lock | L1/L2 `sync-executor.test.mjs` & `stop-hook.test.mjs` passed | Pending desktop manual-rename confirm |
| `AC-04` | Subagent & 4-gate anti-loop | L2 `test/hooks/stop-hook.test.mjs` passed | Automated L2 verified |
| `AC-05` | Anti-glued-Chinese branch guard | L1 `test/rules/rules-engine.test.mjs` passed | Automated L1 verified |
| `AC-06` | Low-value prompt filter | L1/L2 `rules-engine.test.mjs` & `stop-hook.test.mjs` passed | Automated L1/L2 verified |
| `AC-07` | Legacy v2 `rename_rules.json` import | L1/L2 `rules-engine.test.mjs` & `mcp-server.test.mjs` passed | Automated L1/L2 verified |
| `AC-08` | `aux_pane` 1-second triage UI | L2 MCP handshake & `compass_open` `aux_pane` entrypoint passed | **Pending user's desktop L3 walkthrough** |
| `AC-09` | `global` 4-tab workbench UI | L2 MCP handshake & `compass_open` `global` entrypoint passed | **Pending user's desktop L3 walkthrough** |
| `AC-10` | Rules sandbox preview (20 sessions) | L2 `test/mcp/mcp-server.test.mjs` passed (0 disk/DB writes) | Pending desktop UI walkthrough |
| `AC-11` | 15-batch snapshot & rollback | L1/L2 `store.test.mjs`, `sync-executor.test.mjs`, `mcp-server.test.mjs` passed | Pending desktop UI walkthrough |
| `AC-12` | FTS5 search (`<50 ms`) & CJK fallback | L1/L2 `store.test.mjs` & `mcp-server.test.mjs` passed | Automated L1/L2 verified |
| `AC-13` | Dual-surface & light/dark theme sync | `dist/ui/app.html` (`341.68 KiB`) built with host theme variable bindings | **Pending user's desktop L3 light/dark toggle check** |
| `AC-14` | Eager local persistence | L2 `mcp-server.test.mjs` passed across full server restart | Pending desktop reopen confirm |
| `AC-15` | Official `ConversationService` writeback | Code audit + L2 `sync-executor.test.mjs` passed (0 `.pb`/internal DB writes) | Automated L2 verified |
| `AC-16` | `<= 600` physical lines gate | `node scripts/check-line-limits.mjs` passed (`28` files checked, max `437` lines `<= 600`) | Automated gate |
| `AC-17` | Strict plugin validation (`< 1 MiB` UI) | `dist/ui/app.html` `341.68 KiB`; packaged standalone E2E & `agy plugin validate --strict` in M5 gate | Automated M5 packaging gate |
| `AC-18` | Privacy zero-leakage | Private rules confined to `${PLUGIN_DATA}`; repo free of work emails/internal codes | Automated gate |

---

## 3. Quick Install, Verification & Uninstall

### Build & Install (Windows PowerShell)
```powershell
npm.cmd run build
npm.cmd run plugin:install
```

`npm.cmd run plugin:install` invokes `node scripts/install-plugin.mjs --validate` to stage the zero-`node_modules` standalone plugin bundle and run `agy plugin validate --strict`.

### Verify Repo Gates
```powershell
node scripts/check-line-limits.mjs
node --test "test/**/*.test.mjs"
```

### Uninstall
```powershell
npm.cmd run plugin:uninstall
```

`npm.cmd run plugin:uninstall` runs `node scripts/install-plugin.mjs --uninstall` with path safety guards.

### Recommended `run_command` Allowlist
Add this narrow allowlist pattern so Case B `apply-sync.mjs` writes run silently without repeated approval prompts:
```text
command(node *apply-sync.mjs*)
```

---

## 4. Known Boundaries & V1.1 Roadmap

- **Deferred to V1.1**: `conversationGroupId` cross-session task-thread grouping and automated stale/low-value session archive queue recommendations.
- **Desktop L3 Sign-Off**: Visual inspection of `aux_pane` Pin Tab layout (`AC-08`), `global` 4-tab workbench (`AC-09`), and live light/dark theme switching (`AC-13`) is left for the user's desktop verification inside Antigravity 2.0.
