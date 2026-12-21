# Release v1.1.0 — Antigravity Session Compass

- **Version**: `v1.1.0`
- **Release Date**: `2026-12-21`
- **Upgrade From**: `v1.0.0`
- **Target Runtime**: `Node >= 22.5` (ESM) + `Antigravity 2.0`
- **Plugin Name**: `session-compass`（MCP namespace：`session-compass_ui`）

> **Scope Notice**：自动化测试、单文件行数门禁、`agy plugin validate --strict` 与实时 `RefreshMcpServers` + `compass_open` 冒烟已纳入发布验证；**桌面 WebView 视觉点击检查**（`aux_pane`、`global` 四页与明暗主题切换）仍待用户在客户端内手动确认。

---

## 1. 变更日志（`v1.0.0` → `v1.1.0`）

### 1.1 无折叠两阶段命名与 Hook 稳定性（`28f18cc` + `e654193`）
- 迁移 Stage 1 与 Stage 2A 自动命名注入至 `PreInvocation(invocationNum=0)`（严格限定 `conversationId === rootConversationId`）；`Stop` Hook 降级为被动只读信号索引并恒返回 `{}`，消除主回复折叠进 `Worked for Xm >` 的问题。
- `stage` 仅在 `apply-sync.mjs` 成功写回后推进；入队前经 `supersedePendingJobsForConversation` 取消过期挂起 `auto-rename` 任务。
- 执行端新增 `skipped_stale_stage`（拒绝 `item.stage < local.stage`），`--job` 对已 `done`/`cancelled` 任务幂等返回成功。
- `batch-rename` 与 `auto-rename` 共享同一套三层隐式人工锁校验与 `lastAutoTitle` 更新逻辑。

### 1.2 紧凑标题合成与 Stage 2B 精修
- `DEFAULT_RULES.includeGitBranch` 默认改为 `false`（默认格式 `【{project}】{topic}`），分支仍写入索引并展示于备选芯片。
- 长仓名自动缩写（如 `ASC`）；`cleanPromptText` 提取 `/project-handoff` 消息中的 `核心目标：`；`branch-guard.ts` 移除默认 `docs/` 前缀并拦截多段路径与常见文件后缀。
- 新增 `src/rules/title-normalizer.ts`：`normalizeFinalTitle` 与字素安全 `truncateVisualWidth`（视觉宽度 `<= 48`，CJK/Emoji 安全）及 `isValidTicketEntity`（过滤 `PH-YYYYMMDD`、`UTF-8` 等伪单号，保留 `PLAT002-123`、`PROJ-204`）。
- Stage 2B 默认模型设为 `gemini-4-hydrogen-low`（支持 `COMPASS_STAGE2_MODEL` 覆盖），透传用户规则与中文约束，新增 Windows `.exe`/`.cmd`/`.bat` shim 解析（`resolveWindowsExecutable`）。
- `transcript-extractor.ts` 支持 `> 2 MiB` 头尾双段读取，过滤 CSS 十六进制色值（如 `#333`）并保留 `#42` 等工单/Issue 引用。

### 1.3 数据库、冷启动与同步安全
- `src/index/schema.ts` 启用 `PRAGMA synchronous = NORMAL` 与幂等列迁移 `ensureColumns`：`sessions` 新增 `sync_status`、`sync_error`、`user_turn_count`；`snapshots` 新增 `prev_locked`、`prev_stage`、`prev_last_auto_title`、`source_kind`。
- 回滚新增反向快照、按需清空 Tags（`[]`），回滚自动改名记录时自动置 `locked=true` 防回弹。
- 新增 `sync_meta` 键：`bootstrapped_at`、`needs_initial_refresh`、`initial_refresh_attempted`、`initial_refresh_done`、`last_refresh_at`、`legacy_rules_migrated_at`。
- 新增 `src/extract/cold-bootstrap.ts`：空库从 `projectsDir` + `brainDir` 自动回填，配合一次性分页 `refreshConversationsCache`（`nextPageToken`）与旧版 `rename_rules.json` 自动迁移；独立运行回退 `~/.gemini/plugin-data/session-compass`（宿主 `${PLUGIN_DATA}` 常见为 `~/.gemini/antigravity/plugin_data/session-compass`）。
- `scripts/apply-sync.mjs` 改进 `parseArgs`，新增 `--meta-b64` / `--meta-file`，支持 `--job` + `--drain` + `--refresh-once` 组合执行与 `--refresh-only`。

### 1.4 MCP Server（10 工具）与精简 UI
- 暴露 10 个工具：`compass_open`（新增 `view` → `initialView` 与 Top-5 中文查询摘要）+ 9 个 `app-only` 工具（新增 `compass_manage_jobs`，支持 `retry` / `cancel` / `retry_all` / `dismiss_failed`）。
- 乐观本地写回 + `sync_status` 圆点；非重叠键 `manual-update` 合并保护（重叠键合并取代，如 `starred` 与 `pinned` 保持独立挂起）；`PreInvocation` 即使在锁定/Stage 2/低值轮次仍静默排空 UI 任务。
- 修复 `saveLocalMeta` 保留 `updatedAt`、未传筛选器时 `searchSessions` `includeArchived` 语义及多轮会话误标 `isLowValue`。
- UI 拆分模块化标签页（`global-batch-tab.ts`、`global-rules-tab.ts`、`global-snapshots-tab.ts`）；移除顶栏模式切换、常规队列/CLI 横幅、`ms` 耗时、原始 `snapshotId` 与 `${PLUGIN_DATA}` 字面量。
- 新增仅失败任务横幅（`重试`/`忽略`）、固定底部 5 秒撤销 Toast、行内确认条、总览 `⭐ 标星` 与行内改名、批量左表右检实时同步与自动勾选、规则脏徽标与折叠 `<details>` JSON 配置、已迁移/已保存时隐藏旧版导入按钮。
- `plugin.json` 更新为中文 `description` 与 3 条 `suggestedPrompts`。

### 1.5 安装器与发布体验
- `scripts/install-plugin.mjs` 在 `os.tmpdir()` 中暂存与备份，Windows 文件占用/跨盘（`EBUSY`/`EPERM`/`EACCES`/`EXDEV`）自动回退原地热覆盖。
- 默认输出改为人类友好中文摘要（含窄白名单与数据保留提示），保留 `--json` 供脚本与测试解析。

---

## 2. 安装、升级、检查与回滚（Windows PowerShell）

### 构建与升级安装
```powershell
npm.cmd run build
npm.cmd run plugin:install
```

脚本调用示例：
```powershell
node scripts/install-plugin.mjs --check --validate --json
node scripts/install-plugin.mjs --validate --json
```

### 卸载与数据保留
```powershell
npm.cmd run plugin:uninstall
```
重装、升级或卸载均**不会**删除历史索引（`index.db`）与私有规则（`rename_rules.json`），数据仍保留于宿主 `${PLUGIN_DATA}`（常见 `~/.gemini/antigravity/plugin_data/session-compass`；独立运行回退 `~/.gemini/plugin-data/session-compass`）。

### 回滚至 `v1.0.0`
```powershell
git checkout v1.0.0
npm.cmd run build
npm.cmd run plugin:install
```

---

## 3. 推荐命令白名单

在 Antigravity 命令允许列表中配置以下窄模式，即可免弹窗静默写回会话元数据：

```text
command(node *apply-sync.mjs*)
```

---

## 4. 验证汇总

| 检查项 | 结果 |
| :--- | :--- |
| 自动化测试套件 | `53/53` 通过（9 份测试文件，`0` 失败、`0` 跳过） |
| `node scripts/check-line-limits.mjs` | `34` 个生产文件（`src/` 19 + `scripts/` 6 + `ui/` 9），max `475 <= 600` 物理行 |
| `agy plugin validate --strict` | 0 告警通过（无 `node_modules`，MCP `586.2 KiB`，UI `364.37 KiB` `< 1 MiB`） |
| 实时宿主冒烟 | `RefreshMcpServers` + `compass_open` 验证通过 |
| 桌面 WebView 视觉点检 | **待人工确认** |

---

## 5. 已知说明与后续事项

- **桌面端人工验收**：请在 Antigravity 2.0 桌面端手动点击检查 `aux_pane`、`global` 四页、行内确认条、5 秒撤销 Toast 与明暗主题切换。
- **Schema 描述文本**：`schemas/stage2-refine.schema.json` 中 `title` 描述仍标注 `<= 72 chars`，实际 Prompt 与 `normalizeFinalTitle` 均按视觉宽度 `<= 48`（约 28 汉字）截断。
- **后续演进**：`conversationGroupId` 跨会话任务线聚组与低值自动归档建议留待后续小版本推进。
