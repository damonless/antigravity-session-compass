# 06 — 测试策略与验收追溯矩阵

> **原则**：零外部测试框架，全链路基于 Node 22 内置 `node:test` + `node:assert/strict` 构建三级金字塔。

---

## 1. 三级测试金字塔

| 层级 | 范围与运行方式 | 覆盖重点 | 目标耗时 |
| :--- | :--- | :--- | :--- |
| **L1 单元测试** | `node --test "test/rules/rules-engine.test.mjs" "test/extract/extractors.test.mjs" "test/index/store-fts.test.mjs" "test/tooling/commit-msg.test.mjs" "test/tooling/install-plugin.test.mjs"` | 防黏连/去 `docs/` 分支过滤、视觉宽度截断、伪单号与 CSS 色值过滤、`>2 MiB` 头尾双读、冷启动回填、FTS5 与 `<3` 字 CJK `LIKE`、15 份快照与幂等列迁移、Commit 校验、安装器输出与 `--json` 契约 | `< 2 s` |
| **L2 集成测试** | `node --test "test/sync/apply-sync.test.mjs" "test/hooks/stop-hook.test.mjs" "test/mcp/mcp-server.test.mjs" "test/ai/stage2-refine.test.mjs"` | Mock `ConversationService` 闭环、三层人工锁、`skipped_stale_stage`、幂等 `--job`、组合 `--drain`/`--refresh-once`、反向快照、`PreInvocation(0)` 注入与被动 `Stop` `{}`、10 个 MCP 工具与重叠键合并、`agy -p` `gemini-4-hydrogen-low` Schema 校验与 Windows shim 解析 | `< 5 s` |
| **L3 真机验收** | 安装至 `~/.gemini/config/plugins/session-compass/` 实测 | `agy plugin validate --strict`、实时 `RefreshMcpServers` + `compass_open` 调用、桌面 WebView `aux_pane`/`global` 视觉点击与明暗主题切换 | 人工 + 脚本 |

---

## 2. `v1.1.0` 发布验证基线

| 门禁项 | 状态 | 说明 |
| :--- | :--- | :--- |
| **自动化测试套件** | 通过（`53/53`） | 覆盖 9 个测试文件（`M5-1`~`M5-5` 含人类友好安装输出与 `--json` 契约），`0` 失败、`0` 跳过。 |
| **单文件行数门禁** | 通过 | `34` 个生产源码/脚本/UI 文件（`src/` 19 + `scripts/` 6 + `ui/` 9），max `475 <= 600` 物理行。 |
| **插件严格校验** | 通过 | `agy plugin validate --strict` 0 告警，无 `node_modules`，`dist/ui/app.html` `364.37 KiB`（`< 1 MiB`）。 |
| **实时宿主冒烟** | 通过 | 已完成 `RefreshMcpServers` 与 `compass_open` 实时验证。 |
| **桌面 WebView 视觉点检** | **待人工确认** | 需用户在 Antigravity 2.0 桌面端手动点击验收 `aux_pane`、`global` 四页与明暗主题切换。 |

---

## 3. `AC-01` ~ `AC-18` 可追溯验收矩阵

| AC | 阶段 | 自动 / 宿主验证手段 | `v1.1.0` 状态 |
| :--- | :--- | :--- | :--- |
| `AC-01` | M2 / W1 | `test/hooks/stop-hook.test.mjs` | 自动通过（`PreInvocation(0)` 注入 + `Stop` 恒 `{}`） |
| `AC-02` | M3 / W2 | `test/ai/stage2-refine.test.mjs` + `stop-hook.test.mjs` | 自动通过（默认 `gemini-4-hydrogen-low` + `COMPASS_STAGE2_MODEL` 覆盖） |
| `AC-03` | M1–W2 | `test/sync/apply-sync.test.mjs` + `stop-hook.test.mjs` | 自动通过（`auto-rename` 与 `batch-rename` 共享 3 层锁） |
| `AC-04` | M2 / W1 | `test/hooks/stop-hook.test.mjs` | 自动通过（子代理 / `COMPASS_INTERNAL_REFINE=1` / 非 0 步静默） |
| `AC-05` | M1 / W1 | `test/rules/rules-engine.test.mjs` | 自动通过（防中文黏连、去 `docs/`、拦截多段路径与后缀） |
| `AC-06` | M1 / W2 | `test/rules/rules-engine.test.mjs` + `mcp-server.test.mjs` | 自动通过（修复多轮误判低值） |
| `AC-07` | M1 / W2 | `test/rules/rules-engine.test.mjs` + `mcp-server.test.mjs` | 自动通过（冷启动自动迁移一次并隐藏已迁移按钮） |
| `AC-08` | M4 / W2 | `test/mcp/mcp-server.test.mjs` + 实时 `compass_open` | 自动/冒烟通过；**桌面 WebView 视觉点检待人工确认** |
| `AC-09` | M4 / W2 | `test/mcp/mcp-server.test.mjs` + 实时 `compass_open` | 自动/冒烟通过；**桌面 WebView 视觉点检待人工确认** |
| `AC-10` | M4 / W2 | `test/mcp/mcp-server.test.mjs` | 自动通过（20 条真实会话零写盘预览） |
| `AC-11` | M1 / W2 | `test/index/store-fts.test.mjs` + `apply-sync.test.mjs` | 自动通过（15 份快照、反向快照、清 Tags 与防回弹锁定） |
| `AC-12` | M1 / W2 | `test/index/store-fts.test.mjs` + `mcp-server.test.mjs` | 自动通过（FTS5 + `<3` 字 CJK `LIKE` + `includeArchived` 修复） |
| `AC-13` | M4 / W3 | `dist/ui/app.html`（`< 1 MiB`）+ 主题变量绑定 | 自动构建通过；**桌面 WebView 明暗切换点检待人工确认** |
| `AC-14` | M4 / W2 | `test/mcp/mcp-server.test.mjs` | 自动通过（`saveLocalMeta` 保留 `updatedAt` 且即时落盘） |
| `AC-15` | M1–W3 | 代码审计 + `test/sync/apply-sync.test.mjs` | 自动通过（零 `.pb`/`.pbtxt`/内部 DB 读写） |
| `AC-16` | M0–W3 | `node scripts/check-line-limits.mjs` | 自动通过（`34` 文件 `<= 600` 行） |
| `AC-17` | M5 / W3 | `agy plugin validate --strict` + `install-plugin.test.mjs` | 自动通过（0 告警） |
| `AC-18` | M0–W3 | 仓库隐私关键词扫描 + `git log` 核验 | 自动通过（私有规则仅存 `${PLUGIN_DATA}`） |
