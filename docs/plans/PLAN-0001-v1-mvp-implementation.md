# PLAN-0001 — V1.0 MVP 五阶段实施计划书

- **状态**：`Completed (v1.0.0 Ready — M0–M5 已完成，待用户桌面端 L3 交互体验)`
- **基线提交**：`ce9d349`（M0 建仓与蓝图）
- **目标版本**：`v1.0.0`
- **关联文档**：[01-PRD](../01-PRD.md) · [02-ARCHITECTURE](../02-ARCHITECTURE.md) · [03-UX-INTERACTION](../03-UX-INTERACTION.md) · [ADR-0001](../adr/ADR-0001-case-b-compliant-writeback-and-dual-stage-naming.md)

---

## 1. 阶段拆解与门禁路线图

| 阶段 | 目标与交付物 | 主要涉及文件 | 量化退出门禁 |
| :--- | :--- | :--- | :--- |
| **M0（已完成）** | 建仓、工程护栏、全套 V1.0 蓝图文档 | `AGENTS.md`、`.githooks/commit-msg`、`scripts/{validate-commit-msg,setup-git-hooks,check-line-limits}.mjs`、`docs/**`、`config/rename_rules.default.json` | Commit 守卫单测全绿、行数门禁通过、隐私扫描 0 命中 |
| **M1：核心引擎（已完成）** | 规则引擎（v2 兼容 + 防黏连分支）、Transcript/Project 提取器、`node:sqlite` FTS5 + 快照/队列库、`apply-sync.mjs` 与隐式人工锁 | `tsconfig.json`、`src/rules/**`、`src/extract/**`、`src/index/**`、`src/sync/**`、`scripts/apply-sync.mjs`、`test/{rules,extract,index,sync}/**` | `AC-03`、`AC-05`、`AC-06`、`AC-07`、`AC-11`、`AC-12`、`AC-15`、`AC-16` 自动化单测与 mock 集成全绿（22/22 passed，max 408 行） |
| **M2：Stage 1 自动闭环（L2 已就绪，待 L3 真机验收）** | `Stop` Hook 四重防死循环门禁、Stage 1 零 Token 自动立牌与 `apply-sync.mjs` 串联 | `hooks.json`、`src/hooks/**`、`plugin.json`、`test/hooks/**` | `AC-01`、`AC-03`、`AC-04`、`AC-06` L2 集成全绿（全套 26/26 passed，M2 新增 4/4，`stop-handler.ts` 261 行，max 408 行）；真机新会话首轮改名待 L3 验证 |
| **M3：Stage 2 语义精修（L2 已就绪，待 L3 真机验收）** | 2A 对话内零冷启动精修指令 + 2B `agy -p --model gemini-4-hydrogen-low --json-schema` 批量润色封装、防递归门禁与超时容错 | `schemas/stage2-refine.schema.json`、`src/ai/**`、`src/hooks/stop-handler.ts`、`test/ai/**`、`test/hooks/stop-hook.test.mjs` | `AC-02` L2 验证通过（全套 31/31 passed，M3 新增 5/5；`stop-handler.ts` 324 行，max 408 行）；非法输出/超时自动降级回规则标题不报错 |
| **M4：MCP Server 与自适应 UI（L2 已就绪，待 L3 真机验收）** | `stdio` MCP Server（`aux_pane` + `global` entrypoints、`visibility: ["app"]` 工具）、单文件 HTML 双面自适应 UI、主题同步与沙盒试跑 | `mcp_config.json`、`scripts/build-ui.mjs`、`src/mcp/**`、`ui/**`、`test/mcp/**` | `AC-08`~`AC-14` L2 集成全绿（全套 36/36 passed，M4 新增 5/5；`dist/ui/app.html` 341.68 KiB `< 1 MiB`；27 文件 max 437 行；`agy plugin validate --strict` 0 errors/0 warnings）；真机侧栏/明暗主题待 L3 验证 |
| **M5：打包发布与验收（已完成构建/文档，待桌面端 L3）** | 零 `node_modules` 独立插件打包卸载脚本、插件图标、全套发布说明与 `v1.0.0` Annotated Tag（`AC-08`/`AC-09`/`AC-13` 视觉检查待桌面端 L3 体验） | `scripts/install-plugin.mjs`、`assets/logo.svg`、`test/tooling/install-plugin.test.mjs`、`docs/releases/RELEASE-v1.0.0.md`、`v1.0.0` Annotated Tag | 独立打包 E2E、`agy plugin validate --strict`、`AC-01`~`AC-18` 自动化门禁通过；`v1.0.0` 发布文档就绪 |

---

## 2. 风险与回滚预案

| 风险项 | 缓解策略 | 回滚策略 |
| :--- | :--- | :--- |
| **`aux_pane` 中 `app.sendMessage` 写回对主对话的视觉干扰** | M4 实测对比 `target: "new"` 后台静默会话与当前会话触发的真实体感，择优设为默认。 | 可随时切回纯队列模式（由 `/compass-sync` 或下一轮顺带排空），不影响已落盘数据结构。 |
| **`Stop` Hook 触发的额外同步步造成权限弹窗** | 提供精确到单脚本路径的窄白名单建议命令（`command(node *apply-sync.mjs*)`），用户确认一次后长期静默。 | 在插件页一键禁用插件或将 `hooks.json` 置 `enabled: false` 即刻恢复原状。 |
| **高频写入下的 `index.db` 锁竞争** | 开启 `PRAGMA journal_mode = WAL` 与 `busy_timeout = 3000`，仅单写事务更新并短连接释放。 | `index.db` 为可重建本地索引，删除后下次同步即可从 `ConversationService` + `transcript.jsonl` 重建。 |

---

## 3. 审阅检查点（启动 M1 前确认）

请确认以下三项无异议后即可启动 `M1`：
1. 标题默认语法 `【<项目> · <分支>】<动作> <核心对象/单号>` 是否符合你的日常扫视与 `Ctrl+K` 习惯？
2. `M1`–`M5` 分期与 `AC-01`~`AC-18` 门禁是否需要增删条目？
3. `M1` 启用 TypeScript strict（编译到 `dist/`）+ 零多余运行时依赖方案是否确认？
