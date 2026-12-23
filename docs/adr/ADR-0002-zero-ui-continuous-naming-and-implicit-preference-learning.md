# ADR-0002 — 去 UI 零依赖、连续语义演进与隐式偏好自学习架构决策

- **状态**：Accepted
- **日期**：2026-12-23
- **演进自**：[ADR-0001](ADR-0001-case-b-compliant-writeback-and-dual-stage-naming.md)
- **决策锚点**：`[zero-ui-zero-deps]`、`[continuous-title-evolution]`、`[m2-guarded-inline-sync]`、`[implicit-exemplar-learning]`

---

## 1. 背景与实证发现

对 `v1.1.0` 部署包（`1,091.9 KiB`）与本机 `index.db`（`124` 条会话、`40+` 历史手工标题、`8` 笔 Stage 1 覆写快照）审计后确认：
1. WebView UI（`364.4 KiB`）与常驻 MCP Server（`586.2 KiB`）占总产物 **89.1%**，日常极少被手动打开。
2. Stage 1 在模型读码前用正则截断首句覆写宿主好标题，导致单轮问答永久滞留劣质标题（如斜杠命令泄漏、问句误加“实现 ”前缀、前缀双省略号）。
3. `stage >= 2` 封顶导致长对话切题后标题无法演进更新。
4. `GATE-0` 硬约束不变：Hook 进程无 `ANTIGRAVITY_LS_ADDRESS` / `CSRF_TOKEN`，且合规红线禁止落盘凭据。

---

## 2. 架构决策

1. **彻底砍除 UI 与常驻 MCP Server（`[zero-ui-zero-deps]`）**：清空全部 npm 运行时依赖与 `esbuild`，仅保留 `hooks.json` + 零依赖 `scripts/apply-sync.mjs` + 按需 `skills/session-compass/SKILL.md`，产物降至 `137.3 KiB`（`-87.4%`）。
2. **以 `M2-Guarded` 连续语义演进替代 Stage 1/2 封顶（`[continuous-title-evolution]`）**：
   - `PreInvocation(0)` 注入 3 行（`~85 tokens`）`[TitleSync]` 契约，引导主模型在末批工具调用中并行捎带 `apply-sync.mjs --cid --rev --drain --title`；
   - `rev = 0` 必命名；`rev = 1` 零冷却黄金纠偏窗；`rev >= 2` 间隔 `>= 2` 轮或命中切题词才注入“默认勿调用”条件指令；
   - CLI 对同前缀 Bigram 相似度 `> 0.75` 的微调静默短路，防侧栏闪烁；
   - `Stop` 恒返 `{}`（兼容 Plan Mode `TERMINAL_STEP_TYPE`），首轮漏跑入队 `stop-fallback` 由下次 `--drain` 按 `remote.state.summary > planH1 > firstPrompt` 补齐。
3. **动态样本入 SQLite WAL + 静态别名只读 JSON（`[implicit-exemplar-learning]`）**：
   - 分离 `remote.annotations.title` 与 `remote.state.summary`；手改标题即置 `locked = 1` 并过 5 道防毒门禁入 `learned_exemplars`；
   - 词法同源门禁保证专仓（`PCOS`/`feishu`/`ASC`/`3KU`）锁定不串仓，多产品母仓（`Inverter(archive)`）动态路由硬件标签；
   - `SIDE_QUESTION` HTTP 404 永久置 `ephemeral = 1` 静默熔断。
4. **PS 5.1 安全单引号白名单**：禁止向 LLM 提示心算中文 Base64；契约限定单引号 `--title` 并禁含 `'"$\`;|&\`，CLI 贪婪拼回参数且入口剥离控制与危险字符。

---

## 3. 已否决方案

| 否决方案 | 否决原因 |
| :--- | :--- |
| **Hook 后台进程直连 `ConversationService`** | 违反 `GATE-0` 与凭据隔离红线（Hook 无 LS 地址与 CSRF，严禁落盘偷取 Token）。 |
| **纯前置启发式门控 M1（`Δturn >= 4` / 新文件数）** | `PreInvocation(0)` 发生在读码与看截图之前，必然漏掉 Turn 2 短口语或纯多模态切题。 |
| **保留极薄无界面 MCP Server** | 仍需常驻 stdio 进程与 `@modelcontextprotocol/sdk` + `zod` 依赖，违背零依赖极简原则。 |
| **让 LLM 传递 `--meta-b64` 中文 JSON** | 模型无法稳定心算中文 UTF-8 Base64，高频产生乱码并浪费推理预算。 |
