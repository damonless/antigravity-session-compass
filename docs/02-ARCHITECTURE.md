# 02 — 系统技术架构文档

> **基线依据**：2026-12-15 在 Antigravity `hub-2.40.1`（Windows）完成的 `GATE-0` 实盘探测结论。`[置信度: HIGH (≥80%)]`

---

## 1. `GATE-0` 平台硬约束基线

| 探测面 | 实测事实 | 对本系统的架构约束 |
| :--- | :--- | :--- |
| **`stdio` MCP Server** | 仅继承 `PLUGIN_ROOT`、`PLUGIN_DATA`；**无** `ANTIGRAVITY_LS_ADDRESS` / `CSRF_TOKEN` | MCP Server 专注本地读盘（`transcript.jsonl`、`projects/*.json`、`index.db`）与队列持久化，不直连 LS。 |
| **MCP `initialize` 能力** | 宿主声明 `io.modelcontextprotocol/ui` + `com.google.antigravity/ui`（`aux_pane`, `global`, `file`）；**无 `sampling`** | 无法用 MCP `sampling` 请求模型；AI 精修走 `agy -p` 或会话内 Agent。 |
| **Lifecycle `hooks.json`** | `Stop` 钩子 `stdin` 含 `conversationId`、`rootConversationId`、`transcriptPath`、`workspacePaths`、`terminationReason`、`fullyIdle`、`continuationActive`；环境仅 `ANTIGRAVITY_CONVERSATION_ID`、`PLUGIN_ROOT`、`PLUGIN_DATA` | Hook 100% 具备读取会话上下文与本地状态能力，但写回须通过 `Stop` 续步委托会话 Agent 调 `apply-sync.mjs`。 |
| **`run_command` 沙箱** | Agent 执行 `run_command` 拥有 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` | 由确定性脚本 `scripts/apply-sync.mjs` 在 `run_command` 中执行 `ConversationService` 读写。 |
| **`agy.exe` 无头模式** | 支持 `agy -p --model <id> --output-format json --json-schema <path> --disable-slash-commands`；`agy conversations` 无改名命令 | Stage 2B 批量/后台语义精修直接调用 `agy -p` 获取严格 JSON。 |

---

## 2. Case B 总体架构图

```mermaid
flowchart TB
  subgraph Host["Antigravity 2.0 Host"]
    UI_AUX["MCP App: aux_pane (Pin Tab)"]
    UI_GLB["MCP App: global (Left Sidebar)"]
    HOOK["Lifecycle Hook: Stop"]
    AGENT["Conversation Agent (run_command)"]
    LS["Language Server: ConversationService"]
  end

  subgraph Plugin["antigravity-session-compass"]
    MCP["MCP Server (stdio, Node 22)"]
    SYNC["scripts/apply-sync.mjs"]
    CORE["Core: rules / extract / index / ai"]
    DATA["PLUGIN_DATA: index.db & rename_rules.json"]
  end

  UI_AUX <-->|"tools/call (app-only)"| MCP
  UI_GLB <-->|"tools/call (app-only)"| MCP
  UI_AUX -->|"app.sendMessage()"| AGENT
  HOOK -->|"Read transcript + rules -> enqueue job"| DATA
  HOOK -->|"decision: continue (1-line cmd)"| AGENT
  AGENT -->|"node apply-sync.mjs --job <id>"| SYNC
  SYNC <-->|"Get/List/UpdateConversation (HTTP+JSON)"| LS
  SYNC <-->|"Write snapshot & FTS5 index"| DATA
  MCP <-->|"Read/Write rules, search FTS5"| DATA
  CORE --- MCP
  CORE --- HOOK
  CORE --- SYNC
```

---

## 3. 六大核心子系统职责

| Scope | 模块目录 | 核心职责 | 严禁越界 |
| :--- | :--- | :--- | :--- |
| `rules` | `src/rules/` | 解析/校验 v2 `rename_rules.json`、别名与多仓匹配、防中文黏连分支正则、生成 `【project · branch】topic` 备选标题 | 严禁读写 `ConversationService` 或 `sqlite` |
| `extract` | `src/extract/` | 增量解析 `transcript.jsonl`（首问清洗、改动文件路径、单号/符号提取、低值判定）与 `~/.gemini/config/projects/*.json` 映射 | 只读解析，不修改原文件 |
| `index` | `src/index/` | 管理 `${PLUGIN_DATA}/index.db`（`node:sqlite`）：会话缓存、FTS5 全文索引、`<3` 字 CJK `LIKE` 兜底、15 份快照、待写队列 | 单文件职责隔离，不依赖外部 SQLite 包 |
| `sync` | `src/sync/` + `scripts/apply-sync.mjs` | 封装 `ConversationService` 客户端；执行**写前人工锁校验 → 写前建快照 → `UpdateConversation` → 回刷 `ListConversations` 入库** | 唯一允许修改远端会话注解的通道 |
| `ai` | `src/ai/` + `schemas/` | 封装 Stage 2B `agy -p --model flash_lite --output-format json --json-schema` 调用与超时/容错兜底 | 严禁在同步 `Stop` Hook 中阻塞调用 |
| `hooks`/`mcp`/`ui` | `src/hooks/`, `src/mcp/`, `ui/` | `Stop` 门禁状态机、MCP `ui://` 资源与双视角工具暴露、单文件自适应 HTML UI | 不绕过 `sync` 直接拼装网络写回 |

---

## 4. 两阶段自动改名状态机

```mermaid
stateDiagram-v2
  [*] --> GateCheck: "Stop Hook Fired"
  GateCheck --> Ignore: "Subagent / Error / continuationActive / !fullyIdle"
  GateCheck --> Stage1: "stage == 0 (First Idle Turn)"
  GateCheck --> Stage2Check: "stage == 1 & turns >= 2 & hasSignal"
  GateCheck --> DrainQueue: "Has pending UI/batch jobs"

  Stage1 --> EnqueueSync: "Build deterministic title (<100ms)"
  Stage2Check --> EnqueueStage2: "Refine title + tags + 1-line outcome"
  Stage2Check --> Ignore: "Already refined or locked"

  EnqueueSync --> ContinueTurn: "Return decision=continue (1-line apply-sync)"
  EnqueueStage2 --> ContinueTurn: "Return decision=continue (with refined metadata)"
  DrainQueue --> ContinueTurn: "Flush pending batch jobs"

  ContinueTurn --> LockCheck: "apply-sync.mjs executes GetConversation"
  LockCheck --> AbortedLocked: "liveTitle != last_auto_title -> set locked=1"
  LockCheck --> WriteBack: "Unlocked -> Snapshot + UpdateConversation"
  WriteBack --> [*]
```

### 防死循环与零打扰硬约束
1. **门禁四重过滤**：仅当 `conversationId === rootConversationId`、`terminationReason === "NO_TOOL_CALL"`、`fullyIdle === true`、`continuationActive !== true` 时放行。
2. **每阶段只触发 1 次**：`sessions.stage` 记录状态（`0` 未命名 → `1` 已立牌 → `2` 已精修），同一阶段写入本地防重标记后不再重复注入 `decision: "continue"`。
3. **Stage 2 双路径**：
   - **Stage 2A（对话内零冷启动）**：当会话第 2–3 轮出现实质文件/单号信号时，由 Hook 提示当前热上下文 Agent 在调用 `apply-sync.mjs` 时一并传入 `--title`、`--tags`、`--outcome` 参数，零额外进程启动；
   - **Stage 2B（后台/批量无头精修）**：用户在 `global` 工作台点击“AI 批量润色”时，由后台异步任务调用 `agy -p --model flash_lite --output-format json --json-schema schemas/stage2-refine.schema.json --disable-slash-commands`。

---

## 5. 本地存储 Schema（`${PLUGIN_DATA}/index.db`）

```sql
-- 会话主表与隐式人工锁状态
CREATE TABLE IF NOT EXISTS sessions (
  conversation_id TEXT PRIMARY KEY,
  project_id      TEXT,
  project_name    TEXT,
  git_branch      TEXT,
  live_title      TEXT,
  last_auto_title TEXT,
  locked          INTEGER NOT NULL DEFAULT 0, -- 1=人工已改，永不自动覆写
  stage           INTEGER NOT NULL DEFAULT 0, -- 0=未处理 1=Stage1 2=Stage2
  pinned          INTEGER NOT NULL DEFAULT 0,
  starred         INTEGER NOT NULL DEFAULT 0,
  archived        INTEGER NOT NULL DEFAULT 0,
  tags_json       TEXT NOT NULL DEFAULT '[]',
  group_id        TEXT,
  first_prompt    TEXT,
  outcome_summary TEXT,                       -- Stage 2 或用户手写的1句人话结论
  user_note       TEXT,
  touched_files_json TEXT NOT NULL DEFAULT '[]',
  entities_json   TEXT NOT NULL DEFAULT '[]', -- 单号/符号/分支线索
  updated_at      TEXT NOT NULL
);

-- FTS5 全维检索虚拟表（<3字 CJK 查询由代码自动降级 LIKE）
CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
  conversation_id UNINDEXED,
  project_name,
  git_branch,
  live_title,
  tags_text,
  outcome_summary,
  user_note,
  touched_files_text,
  entities_text,
  first_prompt
);

-- 15 份批次快照表（支持按批次或单条精准回滚）
CREATE TABLE IF NOT EXISTS snapshots (
  snapshot_id     TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  prev_title      TEXT,
  new_title       TEXT,
  prev_tags_json  TEXT,
  created_at      TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, conversation_id)
);

-- 待落盘任务队列（Hook / global UI 写入，apply-sync.mjs 消费）
CREATE TABLE IF NOT EXISTS pending_jobs (
  job_id          TEXT PRIMARY KEY,
  payload_json    TEXT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pending', -- pending | done | failed
  created_at      TEXT NOT NULL
);
```

---

## 6. 安全与 Windows 边界防护

1. **凭据隔离**：`apply-sync.mjs` 仅在内存中读取 `ANTIGRAVITY_CSRF_TOKEN`，严禁写入日志文件、`index.db` 或 `stdout`。
2. **禁止直改 `config.json`**：只读 `~/.gemini/config/projects/*.json`，绝不触碰 `~/.gemini/config/config.json`。
3. **头字段精确区分**：`ConversationService` 使用 `Connect-Protocol-Version: 1` + `x-antigravity-csrf-token`；`RefreshMcpServers`（仅开发调试脚本使用）使用 `x-codeium-csrf-token`。
4. **CSP 与并发限制**：`ui://` HTML 单文件内联打包，不放开额外 `connectDomains`；所有 UI 数据加载聚合为单次 `tools/call`，确保并发数严格 `<= 4`。
