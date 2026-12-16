# PLAN-0001: Antigravity Session Compass V1.0 MVP 实施计划书

- **文档状态**：`Proposed`（M0 蓝图待用户审阅确认后进入 M1 编码）
- **基线范围**：覆盖 `01-PRD.md` 定义的 P0 + P1 全部能力（`AC-01` ~ `AC-18`）

---

## 阶段路线图

| 里程碑 | 核心交付 | 目标 Scope | 退出门禁 (GATE) |
| :--- | :--- | :--- | :--- |
| **M1：核心引擎底座** | `rules`（v2 规则 + 分支防黏连 + 标题合成）、`extract`（首问清洗 + `transcript.jsonl` 文件/单号抽取 + `projects/*.json`）、`index`（`node:sqlite` + FTS5 + 15 份快照 + `pending_jobs`）、`sync`（`ConversationService` 客户端 + `apply-sync.mjs` 人工锁闭环） | `rules`, `extract`, `index`, `sync` | L1 单测 + Mock `ConversationService` L2 集成测试全绿；`check-line-limits.mjs` 通过 |
| **M2：自动改名闭环** | `hooks.json` + `stop-handler.ts`（四重门禁过滤 + Stage 1 自动立牌 + 防死循环）与真机首轮自动改名验证 | `hooks`, `plugin` | 真机新对话第 1 轮自动立牌；手改标题后锁定零覆写（`AC-01`, `AC-03`, `AC-04`） |
| **M3：Stage 2 语义精修** | `ai` 模块（2A 会话内热上下文精修 + 2B `agy -p --model flash_lite --json-schema` 批量结构化精修）+ `schemas/stage2-refine.schema.json` | `ai`, `hooks` | 第 2–3 轮有实质产出时自动精修 1 次并回填 Tags 与 1 句人话结论（`AC-02`） |
| **M4：MCP App 双面工作台** | `mcp`（stdio Server + `ui://compass/app.html` + `app-only` 工具）+ `ui`（`aux_pane` Pin Tab 趁热快改分流条 + `global` 全页 FTS5 检索/批量工作台/规则沙盒/快照回滚） | `mcp`, `ui`, `plugin` | 单文件 HTML `< 1 MiB`；明暗主题自适应；并发调用 `<= 4`；即写即存（`AC-08`~`AC-14`） |
| **M5：打包验收与发布** | `plugin.json` / `mcp_config.json` / `assets/logo.svg`；`agy plugin validate --strict`；全量 `AC-01`~`AC-18` 实盘回归；`RELEASE-v1.0.0.md` 与 Milestone Tag `v1.0.0` | `plugin`, `tooling` | 18 项 `AC` 全绿 + 隐私扫描 0 命中 + 推送 GitHub |

---

## 回滚与风险控制

- 每个里程碑按单逻辑提交推进，均受 `.githooks/commit-msg` 与 `check-line-limits.mjs` 守卫；
- M2/M4 真机验证前均先在临时测试会话校验，不污染既有工作会话标题；
- 若真机实测 `app.sendMessage` 体验需要静默后台化，可在 M4 结束后评估 `target: "new"` 参数，不阻塞 M1–M4 主干交付。
