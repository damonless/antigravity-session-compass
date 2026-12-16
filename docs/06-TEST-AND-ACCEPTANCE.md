# 06 — 测试策略与验收矩阵 (TEST)

---

## 1. 三级测试金字塔

| 层级 | 运行方式 | 覆盖范围 | 退出门禁 |
| :--- | :--- | :--- | :--- |
| **L1：纯函数单测** | `node --test "test/**/*.test.mjs"` | 规则解析/迁移、首问清洗、低值判定、防中文黏连分支正则、标题合成、FTS5 + `<3` 字 CJK `LIKE`、Commit Guard | 100% 通过，零跳过 |
| **L2：契约集成测试** | 本地 Mock HTTP Server + 临时 `PLUGIN_DATA` 目录 | `apply-sync.mjs`（人工锁拦截、快照创建与精准回滚、`UpdateConversation` 幂等）；`Stop` Hook（stdin/stdout 契约、子代理跳过、防死循环）；MCP stdio JSON-RPC 握手与 `ui://` 资源输出；`agy -p` 输出解析容错 | 100% 通过，零真机污染 |
| **L3：真机实盘验收** | 本机 Antigravity `hub-2.40.1` 安装插件并实测 | `agy plugin validate --strict`；新对话 1 轮自动立牌；2–3 轮精修；手改标题后锁定；`aux_pane` Pin Tab 趁热分流；`global` 批量工作台与明暗主题切换 | 全 `AC` 实证截图/日志闭环 |

---

## 2. `AC-01` ~ `AC-18` 全链路可追溯矩阵

| AC 编号 | 验收要点 | 验证层级 | 目标测试文件 / 命令 |
| :--- | :--- | :--- | :--- |
| `AC-01` | Stage 1 第 1 轮自动立牌（`<100ms` 计算） | L1 + L2 + L3 | `test/hooks/stop-handler.test.mjs` |
| `AC-02` | Stage 2 第 2–3 轮或结构化精修（仅 1 次） | L1 + L2 + L3 | `test/ai/stage2-refiner.test.mjs` |
| `AC-03` | 隐式人工锁（侧栏手改后永不覆写） | L1 + L2 + L3 | `test/sync/sync-runner.test.mjs` |
| `AC-04` | 子代理过滤与 `continuationActive` 防死循环 | L1 + L2 | `test/hooks/stop-handler.test.mjs` |
| `AC-05` | 分支防中文零间隔黏连 | L1 | `test/rules/branch-guard.test.mjs` |
| `AC-06` | 低值会话识别与保留策略 | L1 | `test/extract/prompt-cleaner.test.mjs` |
| `AC-07` | 旧版 v2 `rename_rules.json` 无损兼容导入 | L1 | `test/rules/schema.test.mjs` |
| `AC-08` | `aux_pane` 趁热快改、置顶/标星/归档、1 句结论 | L2 + L3 | 真机 `aux_pane` 交互验收 |
| `AC-09` | `global` 批量过滤、左表右检与入队落盘 | L2 + L3 | 真机 `global` 交互验收 |
| `AC-10` | 规则编辑器双模切换与真会话沙盒试跑 | L1 + L3 | `test/mcp/tools.test.mjs` |
| `AC-11` | 15 份快照保存与按条目精准回滚 | L1 + L2 | `test/index/snapshots.test.mjs` & `test/sync/sync-runner.test.mjs` |
| `AC-12` | FTS5 跨文件/分支/单号/结论秒搜与 `<3` 字 CJK 回退 | L1 | `test/index/fts-search.test.mjs` |
| `AC-13` | `aux_pane`/`global` 双面自适应与明暗主题同步 | L3 | 真机切换 Light/Dark 主题检查 |
| `AC-14` | 状态即写即存（无 teardown 丢数防护） | L2 + L3 | `test/mcp/tools.test.mjs` |
| `AC-15` | 零 `.pb`/`.pbtxt`/内部 DB 读写 | L1（静态扫描） | 源码静态检查 `pbtxt`/`state.vscdb` 零命中 |
| `AC-16` | 所有源码/脚本文件 `<= 600` 物理行 | L1 | `node scripts/check-line-limits.mjs` |
| `AC-17` | `agy plugin validate --strict` 通过且 UI `< 1 MiB` | L3 | `agy plugin validate <dir> --strict` |
| `AC-18` | Git 仓零私有邮箱、内网域名或雇主项目代号 | L1（隐私扫描） | `git grep` 隐私词零命中 |
