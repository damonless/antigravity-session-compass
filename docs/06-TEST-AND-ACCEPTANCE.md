# 06 — 测试策略与验收追溯矩阵

> **原则**：零外部测试框架，全链路基于 Node 22 内置 `node:test` + `node:assert/strict` 构建三级金字塔。

---

## 1. 三级测试金字塔

| 层级 | 测试文件 | 覆盖重点 |
| :--- | :--- | :--- |
| **L1 单元测试** | `test/rules/rules-engine.test.mjs`、`test/rules/preference-learner.test.mjs`、`test/ai/inline-prompt.test.mjs`、`test/extract/extractors.test.mjs`、`test/index/store-fts.test.mjs`、`test/tooling/commit-msg.test.mjs` | 真实翻车回归（斜杠命令/分支铺垫/疑问句动词/缩写/前缀回声）、伪单号过滤、Bigram 相似度、5 道防毒门禁、词法同源分层路由、3 行 `[TitleSync]` 契约与冷却门控、Plan H1 提取、v1.1.0→v2.0.0 幂等迁移与 15 份快照。 |
| **L2 集成测试** | `test/sync/apply-sync.test.mjs`、`test/hooks/stop-hook.test.mjs`、`test/tooling/install-plugin.test.mjs` | `annotations.title` 与 `state.summary` 列分离、手改上锁 + 范例收割、Bigram 防闪烁跳过、`SIDE_QUESTION` 404 熔断、`stop-fallback` 三级瀑布、`--cid --drain` 联跑、`--repair-legacy` 安全门禁、`--rollback last`、零依赖打包与 `agy plugin validate --strict`。 |
| **L3 实盘验证** | 安装至 `~/.gemini/config/plugins/session-compass/` 实测 | 实时 `GetConversation` + `--repair-legacy --dry-run` / 执行与 `--status` 学习状态核验。 |

---

## 2. `v2.0.0` 发布验证基线

| 门禁项 | 结果 | 说明 |
| :--- | :--- | :--- |
| **TypeScript 编译** | 通过 | `npm.cmd run build` 退出码 `0`。 |
| **单文件行数门禁** | 通过 | `21` 个生产文件（`src/` 16 + `scripts/` 5），max `472 <= 600` 物理行。 |
| **自动化测试套件** | 通过（`41/41`） | 8 份测试文件，`0` 失败、`0` 跳过，耗时 `2.94 s`。 |
| **插件严格校验** | 通过 | 零 `node_modules`、零 UI/MCP，产物 `140,600 B`（`137.3 KiB`，较 `v1.1.0` `1,091.9 KiB` 减重 **87.4%**），`agy plugin validate --strict` 0 告警。 |
| **实盘 `--repair-legacy`** | 通过 | `--dry-run` 准确放过 `16ddc743`（已至 Stage 2 干净标题）与全部 12+ 笔用户手改会话，**0 误覆盖**；实盘运行后自动将手改会话锁定并收割入 `learned_exemplars`，关闭遗留 `includeGitBranch: true`。 |

---

## 3. `AC-01` ~ `AC-15` 可追溯验收矩阵

| AC | 验证手段 | `v2.0.0` 状态 |
| :--- | :--- | :--- |
| `AC-01` | `install-plugin.test.mjs` + `agy plugin validate --strict` | 通过（`137.3 KiB`，0 依赖、0 告警） |
| `AC-02` | `inline-prompt.test.mjs` + `stop-hook.test.mjs` + `install-plugin.test.mjs` | 通过（3 行契约，`Stop` 恒 `{}`） |
| `AC-03` | `inline-prompt.test.mjs` + `stop-hook.test.mjs` + `apply-sync.test.mjs` | 通过（Turn 2 零冷却、Bigram `>0.75` 跳过） |
| `AC-04` | `apply-sync.test.mjs` + 实盘 `--repair-legacy` | 通过（列分离，0 误锁与 0 误覆盖） |
| `AC-05` | `preference-learner.test.mjs` + `store-fts.test.mjs` + `apply-sync.test.mjs` | 通过（冷启动收割 + 手改即时入库） |
| `AC-06` | `preference-learner.test.mjs` | 通过（`PCOS` 锁定、`Inverter(archive)` 动态路由） |
| `AC-07` | `preference-learner.test.mjs` + `apply-sync.test.mjs` | 通过（`--set-alias` 最高优先级） |
| `AC-08` | `rules-engine.test.mjs` | 通过（全翻车样本回归覆盖） |
| `AC-09` | `rules-engine.test.mjs` + `extractors.test.mjs` | 通过（拦截行号/封装/文档号） |
| `AC-10` | `stop-hook.test.mjs` + `apply-sync.test.mjs` | 通过（兼容 `TERMINAL_STEP_TYPE` 与三级瀑布） |
| `AC-11` | `apply-sync.test.mjs` | 通过（404 静默熔断 `failed=0`） |
| `AC-12` | `apply-sync.test.mjs` + 实盘演练 | 通过（仅修未手改旧态/烂标题，建快照） |
| `AC-13` | `store-fts.test.mjs` + `apply-sync.test.mjs` | 通过（15 份快照 + 反向快照 + 防回弹锁） |
| `AC-14` | `node scripts/check-line-limits.mjs` | 通过（21 文件 max `472 <= 600`） |
| `AC-15` | 代码审计 + 隐私边界检查 | 通过（零 `.pb`/内部 DB 读写，数据仅存 `${PLUGIN_DATA}`） |
