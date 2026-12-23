# 02 — 系统技术架构文档

> **基线依据**：Antigravity `hub-2.40.1`（Windows）`GATE-0` 实盘探测 + `v2.0.0` 去 UI 连续语义演进契约。`[置信度: HIGH (≥80%)]`

---

## 1. 平台硬约束基线

| 探测面 | 实测事实 | 架构约束 |
| :--- | :--- | :--- |
| **`hooks.json` 进程** | 仅继承 `ANTIGRAVITY_CONVERSATION_ID`、`PLUGIN_ROOT`、`PLUGIN_DATA`；无 LS 地址与 CSRF | Hook 只读写本地 SQLite 与注入 `[TitleSync]`，不直连 LS。 |
| **`run_command` 沙箱** | 原生拥有 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN` | `scripts/apply-sync.mjs` 为唯一合规远端写回通道（禁落盘凭据）。 |
| **折叠机制** | `Stop(continue)` 会将主回复折叠进 `Worked for Xm >` | 自动改名统一由 `PreInvocation(0)` 注入并在正文前执行；`Stop` 恒返 `{}`。 |
| **PS 5.1 传参边界** | `node.exe` 会展开双引号 `$`、拆解嵌套引号，且 LLM 心算中文 Base64 易乱码 | 内联契约限定单引号 `--title '【前缀】正文'` 并禁用 `'"$\`;|&\`；CLI 贪婪拼回 `--title` 参数并入口硬清洗。 |

---

## 2. 总体架构与连续演进状态机

```mermaid
stateDiagram-v2
  [*] --> PreGate: "PreInvocation(invocationNum=0)"
  PreGate --> Silent: "子代理 / COMPASS_INTERNAL_REFINE=1"
  PreGate --> DrainOnly: "locked=1 / ephemeral=1 / 冷却期 (仅在有 pending_jobs 时)"
  PreGate --> Turn1Inject: "rev == 0 (非低值问候)"
  PreGate --> EvolveInject: "rev == 1 (零冷却) 或 rev >= 2 (间隔 >= 2 轮或切题词)"

  Turn1Inject --> AgentTurn: "3 行 [TitleSync] (必改)"
  EvolveInject --> AgentTurn: "3 行 [TitleSync] (默认勿调用)"
  AgentTurn --> ApplySync: "末批工具并行 apply-sync.mjs --cid --rev --drain --title"

  ApplySync --> Ephemeral404: "HTTP 404 / SIDE_QUESTION -> ephemeral=1, exit 0"
  ApplySync --> HarvestLock: "ann.title != lastAutoTitle -> locked=1 + learned_exemplars"
  ApplySync --> NoOpGuard: "相同或同前缀 Bigram > 0.75 -> 0 RPC"
  ApplySync --> UpdateRPC: "UpdateConversation + Snapshot + rev++"

  AgentTurn --> PassiveStop: "Stop (恒返 {}, 兼容 TERMINAL_STEP_TYPE)"
  PassiveStop --> StopFallback: "rev==0 未命名 -> 入队 pending_jobs (含 Plan H1)"
  StopFallback --> ApplySync: "下次任意会话 --drain 三级瀑布补齐"
```

---

## 3. 子系统职责（21 个生产文件）

| Scope | 目录/文件 | 核心职责 |
| :--- | :--- | :--- |
| `rules` | `src/rules/{branch-guard,rules-loader,title-normalizer,title-synthesizer,preference-learner,types}.ts` | 分支防误捕、命名归一化与 Bigram 相似度、Prompt 去噪与缩写、5 道防毒校验与词法同源双层前缀路由。 |
| `extract` | `src/extract/{transcript-extractor,project-registry,cold-bootstrap}.ts` | 头尾双段读取 `transcript.jsonl`（含 `recentUserPrompts`）、计划书 `# H1` 提取、项目注册表解析与空库冷启动。 |
| `index` | `src/index/{schema,store,types}.ts` | 幂等 v2.0.0 Schema 迁移（删 `sessions_fts`、`stage → rev`、收割 `learned_exemplars`）、15 份快照、待办队列。 |
| `ai` | `src/ai/inline-prompt.ts` | `shouldInjectTitleSync` 门控与 3 行（`~85 tokens`）`[TitleSync]` 内联指令构建。 |
| `hooks` | `src/hooks/stop-handler.ts` | 统一处理 `PreInvocation(0)` 与被动 `Stop`（含 `TERMINAL_STEP_TYPE` 放行与 `stop-fallback` 入队）。 |
| `sync` | `src/sync/{conversation-client,sync-executor}.ts` + `scripts/apply-sync.mjs` | 唯一远端写回入口：列分离、404 熔断、相似度防抖、三级兜底、崩溃前 `pending_auto_title`、管理 CLI 子命令。 |
| `plugin` | `plugin.json`、`hooks.json`、`skills/session-compass/SKILL.md` | 插件清单、钩子挂载与按需对话运维技能。 |

---

## 4. 双层前缀路由与隐式偏好自学习

1. **存储切分**：动态自学习样本 100% 写入 WAL `index.db` 的 `learned_exemplars` 表（杜绝 Windows 多窗口并发写 JSON 抢锁）；人类显式固定别名存于只读 `${PLUGIN_DATA}/preferences.json`（`workspaceTags` / `tagCues` / `ignoreTags`）。
2. **三层优先级**：
   - **Priority 1**：`preferences.json` 中 `workspaceTags` 显式固定；
   - **Priority 2（Tier 1 专仓锁定）**：仅当 `纯度 >= 0.85 且 词法同源`（如 `Personal Cognitive OS ↔ PCOS`、`feishu-agy-copilot ↔ feishu`、`antigravity-session-compass ↔ ASC`、`3KU ↔ 3KU/3KU_BOOT`）或 `样本 >= 4 且 纯度 >= 0.90` 时锁定，防止专仓提及其他产品词被串仓劫持；
   - **Priority 3（Tier 2 多产品/空仓动态路由）**：排除非同源的软件专仓标签，按 `分支词元(×3) + 文件目录(×2) + Prompt/实体(×1.5)` 及内置领域线索计分，向模型提供最多 4 个候选前缀与 Top-3 黄金范例。
3. **5 道防毒门禁**（`validateExemplar`）：格式合法（无 `…`/`·`/`/` 与占位符）、正文不含斜杠命令/机械问句、非首句原话前缀复读（重合率 `<80%`）、非纯数字/噪声词。

---

## 5. SQLite Schema（`${PLUGIN_DATA}/index.db`）

```sql
-- 建表前：PRAGMA journal_mode = WAL; synchronous = NORMAL; busy_timeout = 3000;
-- 迁移时自动 DROP TABLE IF EXISTS sessions_fts;

sessions (
  conversation_id PK, project_id, project_name, git_branch,
  live_title, last_auto_title, pending_auto_title, remote_summary,
  locked, ephemeral, stage, rev, last_renamed_turn,
  pinned, starred, archived, tags_json, group_id,
  first_prompt, outcome_summary, user_note, touched_files_json, entities_json,
  sync_status, sync_error, user_turn_count, updated_at
)

learned_exemplars (
  conversation_id PK, project_name, git_branch, tag, body,
  old_auto_title, cue_tokens_json, source, updated_at
)

snapshots (snapshot_id, conversation_id, prev_title, new_title, prev_tags_json,
           prev_locked, prev_stage, prev_last_auto_title, source_kind, created_at)
pending_jobs (job_id PK, payload_json, status, summary_json, created_at, updated_at)
sync_meta (key PK, value, updated_at) -- 含 v2_migrated_at
```

---

## 6. `scripts/apply-sync.mjs` CLI 契约

| 参数组合 | 需要 LS 凭据 | 说明 |
| :--- | :--- | :--- |
| `--status [--limit <n>]` | 否 | 输出统计、学到的工作区映射、Top 标签、最近范例与快照。 |
| `--set-alias "<ws>=<tag>"` | 否 | 原子写入 `preferences.json` 的 `workspaceTags`。 |
| `--cid <id> [--rev <n>] [--drain] --title '<t>'` | 是 | 取消本会话旧 fallback 后立即改名，并最多顺带排空 5 条他会话待办。 |
| `--drain` | 是 | 最多排空 5 条待办（`stop-fallback` 按 `summary > planH1 > firstPrompt` 补齐）。 |
| `--repair-legacy [--dry-run] [--limit <n>]` | 是 | 安全修复 `remote.annotations.title === last_auto_title` 且未锁定的旧态/烂标题，顺带将遗留 `rename_rules.json` 的 `includeGitBranch` 置 `false`。 |
| `--rollback <last\|snapshotId> [--cid <id>]` | 是 | 执行反向快照回滚；自动改名来源回滚后自动置 `locked=1` 防回弹。 |
| `--job <id>` / `--refresh-only` / `--refresh-once` | 是 | 兼容队列任务幂等执行与分页缓存刷新。 |
