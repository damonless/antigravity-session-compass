# 02 — 系统技术架构文档

> **基线依据**：Antigravity `hub-2.40.1`（Windows）`GATE-0` 实盘探测 + `v1.1.0`（Wave 1–3）落地契约。`[置信度: HIGH (≥80%)]`

---

## 1. 平台硬约束基线（`GATE-0` + Wave 1 实证）

| 探测面 | 实测事实 | 架构约束 |
| :--- | :--- | :--- |
| **`stdio` MCP Server** | 仅继承 `PLUGIN_ROOT`、`PLUGIN_DATA`；无 `ANTIGRAVITY_LS_ADDRESS` / `CSRF_TOKEN` | MCP Server 专注本地读盘、FTS5 检索、队列持久化与 `agy -p` 批量润色，不直连 LS。 |
| **MCP `initialize` 能力** | 宿主声明 `io.modelcontextprotocol/ui` + `com.google.antigravity/ui`（`aux_pane`, `global`, `file`）；无 `sampling` | AI 精修走 `PreInvocation` 热上下文（Stage 2A）或 `agy -p`（Stage 2B）。 |
| **`PreInvocation` vs `Stop`** | `Stop` 续步会导致主回复折叠进 `Worked for Xm >`；`PreInvocation(invocationNum=0)` 可通过 `injectSteps` 静默注入单行命令 | 自动改名与队列排空统一由 `PreInvocation(0)` 驱动；`Stop` 仅做只读信号索引并恒返回 `{}`。 |
| **`run_command` 沙箱** | 拥有 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` | 由确定性脚本 `scripts/apply-sync.mjs` 执行 `ConversationService` 读写。 |
| **`agy.exe` 无头模式** | 支持 `agy -p --output-format json --json-schema <path> --disable-slash-commands --model <id>` | Stage 2B 默认模型 `gemini-4-hydrogen-low`（`COMPASS_STAGE2_MODEL` 覆盖），Windows 经 `resolveWindowsExecutable` 解析 `.exe`/`.cmd`/`.bat`。 |

---

## 2. Case B 无折叠总体架构

```mermaid
flowchart TB
  subgraph Host["Antigravity 2.0 Host"]
    UI_AUX["MCP App: aux_pane (Pin Tab)"]
    UI_GLB["MCP App: global (Left Sidebar)"]
    PRE["Hook: PreInvocation(invocationNum=0)"]
    STOP["Hook: Stop (Passive Read-Only)"]
    AGENT["Conversation Agent (run_command)"]
    LS["Language Server: ConversationService"]
  end

  subgraph Plugin["antigravity-session-compass (v1.1.0)"]
    MCP["MCP Server (stdio, 10 Tools)"]
    SYNC["scripts/apply-sync.mjs"]
    CORE["Core: rules / extract / index / ai"]
    DATA["PLUGIN_DATA: index.db & rename_rules.json"]
  end

  UI_AUX <-->|"app-only tools"| MCP
  UI_GLB <-->|"app-only tools"| MCP
  UI_AUX -->|"app.sendMessage()"| AGENT
  PRE -->|"Enqueue / check pending / injectSteps"| DATA
  PRE -->|"Silent 1-line command"| AGENT
  STOP -->|"Index signals, return {}"| DATA
  AGENT -->|"node apply-sync.mjs --job/--drain"| SYNC
  SYNC <-->|"Get/List/UpdateConversation"| LS
  SYNC <-->|"Lock check / snapshot / refresh"| DATA
  MCP <-->|"Read/Write rules, search FTS5"| DATA
  CORE --- MCP
  CORE --- PRE
  CORE --- SYNC
```

---

## 3. 六大子系统职责

| Scope | 目录 | 核心职责 |
| :--- | :--- | :--- |
| `rules` | `src/rules/` | `rules-loader.ts`（`DEFAULT_RULES.includeGitBranch = false`，`defaultFormat = '【{project}】{topic}'`）、`branch-guard.ts`（防黏连、去 `docs/` 前缀、过滤多段路径与文件后缀）、`title-normalizer.ts`（`normalizeFinalTitle`、字素安全 `truncateVisualWidth`、`isValidTicketEntity`）、`title-synthesizer.ts`（长仓名缩写、`/project-handoff` `核心目标：` 提取）。 |
| `extract` | `src/extract/` | `transcript-extractor.ts`（`> 2 MiB` 头尾双段读取、过滤 CSS 十六进制色值 `#333` 并保留 `#42`）、`project-registry.ts`、`cold-bootstrap.ts`（空库从 `projectsDir` + `brainDir` 回填，独立回退 `~/.gemini/plugin-data/session-compass`）。 |
| `index` | `src/index/` | `schema.ts`（`PRAGMA synchronous = NORMAL`、幂等 `ensureColumns`）、`store.ts`（会话缓存、FTS5、`<3` 字 CJK `LIKE` 降级、15 份快照、`pending_jobs`、`sync_meta`、`supersedePendingJobsForConversation`、`retryJob`/`cancelJob`）。 |
| `sync` | `src/sync/` + `scripts/apply-sync.mjs` | 唯一允许写回远端注解的通道。`executeSyncJob` 执行 `skipped_stale_stage`、三层人工锁、写前快照与反向快照；`refreshConversationsCache` 支持 `nextPageToken` 分页并沿用人工锁检测。 |
| `ai` | `src/ai/` + `schemas/` | `stage2-prompt.ts` 与 `agy-refiner.ts`（默认 `gemini-4-hydrogen-low`，支持 `COMPASS_STAGE2_MODEL` 覆盖；透传用户规则与中文约束；超时 `15s`、并发 `2`、Windows shim 解析与确定性降级）。 |
| `hooks` / `mcp` / `ui` | `src/hooks/`, `src/mcp/`, `ui/` | `hooks.json` 挂载 `PreInvocation` + `Stop` 均指向 `dist/hooks/stop-handler.js`；MCP 暴露 10 个工具；前端拆分为 `main.ts`、`aux-view.ts`、`global-view.ts` 与 3 个独立标签页模块。 |

---

## 4. 状态机与同步安全不变量

```mermaid
stateDiagram-v2
  [*] --> PreGate: "PreInvocation(invocationNum=0)"
  PreGate --> Ignore: "Subagent / COMPASS_INTERNAL_REFINE=1 / invocationNum!=0"
  PreGate --> DrainMaint: "locked or stage>=2 (only if UI jobs or bootstrap refresh)"
  PreGate --> Stage1: "stage == 0 & non-low-value"
  PreGate --> Stage2A: "stage == 1 & hasStage2Signal"

  Stage1 --> EnqueueJob: "supersede stale pending auto-rename; keep local stage unchanged"
  Stage2A --> EnqueueJob: "supersede stale pending auto-rename; pass --stage 2 hints"
  EnqueueJob --> SilentInject: "injectSteps (optional --drain --refresh-once)"
  DrainMaint --> SilentInject: "maintenance cmd (--drain / --refresh-only)"

  SilentInject --> LockCheck: "apply-sync.mjs executes GetConversation"
  LockCheck --> SkipStale: "auto-rename item.stage < local.stage -> skipped_stale_stage"
  LockCheck --> SkipLocked: "3-layer human lock -> markLocked (auto-rename & batch-rename)"
  LockCheck --> WriteBack: "UpdateConversation + Snapshot + advance stage"
  WriteBack --> [*]
```

### 核心安全不变量
1. **`stage` 仅在写回成功后推进**：入队时保持原 `stage` 与 `lastAutoTitle`，防止命令被拒或中断后永久卡死。
2. **过期任务自动淘汰**：新 `auto-rename` 入队时调用 `supersedePendingJobsForConversation` 取消旧挂起任务；执行端对 `item.stage < local.stage` 返回 `skipped_stale_stage`。
3. **三层人工锁统一**：`auto-rename` 与 `batch-rename` 共享 ① `local.locked`、② `liveTitle !== local.lastAutoTitle`（自动置锁）、③ 无 `lastAutoTitle` 且开启 `preserveExistingTag` 时跳过已有 `【...】` 标题。
4. **乐观写入与非重叠键合并**：`queueSync` 立即乐观更新本地 `sessions` 并置 `sync_status='pending'`；`coalescePendingManualUpdate` 合并并取代键重叠的 `manual-update` 任务，互不重叠的键（如 `starred` 与 `pinned`）保留为独立挂起任务。
5. **维护排空全覆盖**：即使当前会话处于 `locked`、`stage >= 2` 或低值跳过状态，只要存在挂起 UI 任务或首次缓存刷新标记，`PreInvocation(0)` 仍注入静默维护命令。
6. **反向快照与防回弹**：回滚 `rollback` 时记录反向快照并按需清空 Tags（`[]`）；回滚来源为 `auto-rename` / `batch-rename` 时自动置 `locked=true`，防止下一轮再次改回。
7. **`saveLocalMeta` 保留排序**：局部写入结论、备注、锁定或 Tags 时传 `touchUpdatedAt: false`，不扰动会话时间排序。
8. **幂等与容错 CLI**：`scripts/apply-sync.mjs` 对已 `done`/`cancelled` 的 `--job` 幂等返回成功（仍可组合 `--drain` / `--refresh-once`）。

### `scripts/apply-sync.mjs` CLI 参数表

| 参数 | 作用 |
| :--- | :--- |
| `--job <id>` | 执行指定任务；对 `done`/`cancelled` 幂等 |
| `--drain` | 顺序排空全部 `pending` 任务（可与 `--job` 组合） |
| `--refresh-only` | 仅拉取分页 `ListConversations` 刷新本地缓存 |
| `--refresh-once` | 在 `--job` / `--drain` 后尽力执行一次缓存刷新 |
| `--rollback <snapshotId>` | 按批次或配合 `--cid` 生成并执行反向快照回滚 |
| `--cid <id>` | 单条内联写回或限制 `--rollback` 目标 |
| `--title` / `--tags` / `--outcome` / `--stage` | 覆盖单条待写元数据（`--tags` 为逗号分隔） |
| `--meta-b64 <base64>` / `--meta-file <path>` | 安全传入含引号或 `$` 的 UTF-8 JSON 覆盖字段 |
| `--data-dir <dir>` | 指定数据目录（默认 `PLUGIN_DATA`，再回退 `~/.gemini/plugin-data/session-compass`） |

---

## 5. 本地存储 Schema（`${PLUGIN_DATA}/index.db`）

独立运行回退目录：`~/.gemini/plugin-data/session-compass`（宿主 `${PLUGIN_DATA}` 常见为 `~/.gemini/antigravity/plugin_data/session-compass`）。建表前执行：

```sql
PRAGMA journal_mode = WAL;
PRAGMA synchronous = NORMAL;
PRAGMA busy_timeout = 3000;
PRAGMA foreign_keys = ON;
```

```sql
CREATE TABLE IF NOT EXISTS sessions (
  conversation_id    TEXT PRIMARY KEY,
  project_id         TEXT,
  project_name       TEXT,
  git_branch         TEXT,
  live_title         TEXT,
  last_auto_title    TEXT,
  locked             INTEGER NOT NULL DEFAULT 0,
  stage              INTEGER NOT NULL DEFAULT 0,
  pinned             INTEGER NOT NULL DEFAULT 0,
  starred            INTEGER NOT NULL DEFAULT 0,
  archived           INTEGER NOT NULL DEFAULT 0,
  tags_json          TEXT NOT NULL DEFAULT '[]',
  group_id           TEXT,
  first_prompt       TEXT,
  outcome_summary    TEXT,
  user_note          TEXT,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  entities_json      TEXT NOT NULL DEFAULT '[]',
  sync_status        TEXT NOT NULL DEFAULT 'synced', -- synced | pending | failed
  sync_error         TEXT,
  user_turn_count    INTEGER NOT NULL DEFAULT 0,
  updated_at         TEXT NOT NULL
);

CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  conversation_id UNINDEXED,
  project_name, git_branch, live_title, tags_text,
  outcome_summary, user_note, touched_files_text, entities_text, first_prompt
);

CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id          TEXT NOT NULL,
  conversation_id      TEXT NOT NULL,
  prev_title           TEXT,
  new_title            TEXT,
  prev_tags_json       TEXT,
  prev_locked          INTEGER NOT NULL DEFAULT 0,
  prev_stage           INTEGER NOT NULL DEFAULT 0,
  prev_last_auto_title TEXT,
  source_kind          TEXT,
  created_at           TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, conversation_id)
);

CREATE TABLE IF NOT EXISTS pending_jobs (
  job_id       TEXT PRIMARY KEY,
  payload_json TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending', -- pending | done | failed | cancelled
  summary_json TEXT,
  created_at   TEXT NOT NULL,
  updated_at   TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS sync_meta (
  key        TEXT PRIMARY KEY,
  value      TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
```

- **幂等列迁移**：`ensureColumns` 自动补齐旧库缺失的 `sessions`（`sync_status`、`sync_error`、`user_turn_count`）与 `snapshots`（`prev_locked`、`prev_stage`、`prev_last_auto_title`、`source_kind`）列。
- **`sync_meta` 键清单**：`bootstrapped_at`、`needs_initial_refresh`、`initial_refresh_attempted`、`initial_refresh_done`、`last_refresh_at`、`legacy_rules_migrated_at`。

---

## 6. MCP Server 工具契约（共 10 个）

| 工具名 | 可见性 | 职责说明 |
| :--- | :--- | :--- |
| `compass_open` | `model`, `app` | 打开 `aux_pane` / `global` UI；新增 `view`（映射到 `initialView`：`aux_pane`/`global`/`search`/`batch`/`rules`/`snapshots`）及中文 Top-5 查询摘要。 |
| `compass_get_state` | `app` | 获取会话、项目、规则、挂起/失败任务、15 份快照与迁移标志。 |
| `compass_search_sessions` | `app` | FTS5 + `<3` 字 CJK `LIKE` 检索；修复未传筛选器时 `includeArchived` 默认语义。 |
| `compass_save_local_meta` | `app` | 即时持久化 `outcomeSummary`/`userNote`/`locked`/`tags`（保留 `updatedAt`）。 |
| `compass_queue_sync` | `app` | 入队 `manual-update`/`batch-rename`/`rollback`，执行乐观本地写入与重叠键合并。 |
| `compass_manage_jobs` | `app` | 管理同步任务：`retry` / `cancel` / `retry_all` / `dismiss_failed`。 |
| `compass_save_rules` | `app` | 校验并原子写盘 `rename_rules.json`。 |
| `compass_import_rules` | `app` | 导入旧版 `companion-vault/rename_rules.json` 并标记 `legacy_rules_migrated_at`。 |
| `compass_sandbox_preview` | `app` | 对最多 50 条（默认 20 条）真实会话零写盘试跑规则。 |
| `compass_ai_polish_batch` | `app` | 最多 20 条会话调用 `agy -p`（`gemini-4-hydrogen-low`）精修，异常自动确定性降级。 |

---

## 7. 安全、安装与 Windows 边界

1. **凭据隔离**：`ANTIGRAVITY_CSRF_TOKEN` 仅内存使用，严禁落盘或打印。
2. **安装原子性与热升级**：`scripts/install-plugin.mjs` 在 `os.tmpdir()` 中暂存与备份，遇 Windows 文件占用/跨盘（`EBUSY`/`EPERM`/`EACCES`/`EXDEV`）自动回退原地热覆盖。
3. **头字段区分**：`ConversationService` 使用 `Connect-Protocol-Version: 1` + `x-antigravity-csrf-token`；调试用 `RefreshMcpServers` 使用 `x-codeium-csrf-token`。
4. **CSP 与并发**：`ui://compass/app.html` 单文件内联打包（`< 1 MiB`），前端 `inFlightCalls` 并发限流 `<= 2`。
5. **中文入口发现**：`plugin.json` 提供中文 `description` 与 3 条 `suggestedPrompts`。
