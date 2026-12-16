# 06 — 测试策略与验收追溯矩阵

> **原则**：零外部测试框架，全链路基于 Node 22 内置 `node:test` + `node:assert/strict` 构建三级金字塔。

---

## 1. 三级测试金字塔

| 层级 | 范围与运行方式 | 覆盖重点 | 目标耗时 |
| :--- | :--- | :--- | :--- |
| **L1 单元测试** | `node --test "test/rules/*.test.mjs" "test/extract/*.test.mjs" "test/index/*.test.mjs" "test/tooling/*.test.mjs"` | 首问清洗、防中文黏连分支正则、人工标题锁、低值判定、v2 规则解析、FTS5 与 `<3` 字 CJK `LIKE` 降级、Commit 校验与行数检查 | `< 2 s` |
| **L2 集成测试** | `node --test "test/sync/*.test.mjs" "test/hooks/*.test.mjs" "test/mcp/*.test.mjs" "test/ai/*.test.mjs"` | 本地 HTTP mock `ConversationService` 闭环、`apply-sync.mjs` 人工锁保护与 15 份快照回滚、`Stop` Hook 四重防死循环门禁、MCP stdio JSON-RPC 握手与 `app-only` 工具、`agy -p` Schema 解析与超时降级 | `< 5 s` |
| **L3 真机验收** | 安装至 `~/.gemini/config/plugins/antigravity-session-compass/` 实测 | `agy plugin validate --strict`、新会话第 1 轮自动改名、手改后二轮零覆写、`aux_pane`（Pin Tab + 明暗主题切换）与 `global` 批量入队排空、原生 `Ctrl+K` 命中验证 | 人工 + 脚本约 5 分钟 |

---

## 2. `AC-01` ~ `AC-18` 可追溯验收矩阵

| AC | 所属阶段 | 自动/真机验证手段 | 通过标准 |
| :--- | :--- | :--- | :--- |
| `AC-01` | M2 | L2 Hook 集成 + L3 真机新会话 | 第 1 轮 `Stop` `<100 ms` 完成计算并写回规范标题 |
| `AC-02` | M3 | L2 AI Mock + L3 真机第 2–3 轮 | 触发 1 次精修，`agy -p --json-schema` 输出合法 JSON |
| `AC-03` | M1/M2 | L1/L2 `human-lock.test` + L3 手改复测 | `live_title != last_auto_title` 时 0 覆写并置 `locked=1` |
| `AC-04` | M2 | L2 `stop-hook.test` | 子代理 / 错误终止 / `continuationActive=true` 均返回 `{}` |
| `AC-05` | M1 | L1 `branch-guard.test` | 零间隔中文词拒捕，带分隔符有效分支 100% 命中 |
| `AC-06` | M1 | L1 `low-value.test` | 短寒暄标为低值，不覆写非空旧标题 |
| `AC-07` | M1 | L1 `rules-import.test` | 完整导入 v2 `rename_rules.json` 并通过 Schema 校验 |
| `AC-08` | M4 | L3 `aux_pane` 真机检查 | 侧栏展示最近会话、备选芯片、置顶/标星/归档/锁定与结论框 |
| `AC-09` | M4 | L3 `global` 真机检查 | 左侧栏全页完成筛选、左表右检编辑与批量入队 |
| `AC-10` | M4 | L2 MCP 工具 + L3 沙盒试跑 | 20 条真会话即时预览且不修改远端会话或磁盘规则 |
| `AC-11` | M1/M4 | L2 `snapshot-rollback.test` + L3 复测 | 保留最近 15 份快照，单条回滚精确还原原标题 |
| `AC-12` | M1/M4 | L1 `fts-search.test` | 文件/分支/单号/结论跨字段 `<50 ms` 命中；`<3` 字 CJK 可搜 |
| `AC-13` | M4 | L3 明暗主题切换检查 | `aux_pane` 与 `global` 切换主题样式即时跟随无硬编码残影 |
| `AC-14` | M4 | L2/L3 关窗重开复测 | 编辑规则/备忘后直接关闭侧栏再打开，数据 100% 保留 |
| `AC-15` | M1–M5 | 代码审计 + 静态扫描 | 全仓无 `.pb`/`.pbtxt`/内部 SQLite 写操作代码 |
| `AC-16` | M0–M5 | `node scripts/check-line-limits.mjs` | 退出码 `0`，全仓源码均 `<= 600` 行 |
| `AC-17` | M5 | `agy plugin validate --strict` | 零错误；`ui://` HTML `< 1 MiB` |
| `AC-18` | M0–M5 | 仓库隐私关键词扫描 + `git log` 核验 | 0 私有敏感词，提交作者不含内网工作邮箱 |
