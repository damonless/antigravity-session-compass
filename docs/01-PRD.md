# 01 — 产品需求文档 (PRD)

> **版本**：V1.1.0 | **状态**：已发布（桌面 WebView 视觉点检待人工确认） | **核心命题**：自动改名只是保底，无感沉淀信号与秒级跨字段检索才是目标。

---

## 1. 背景与核心洞察

1. **默认标题失真**：新会话首轮常以模糊指令（如“帮我看下报错”或 `/project-handoff 恢复`）启动，默认摘要易退化为宽泛英文短句。
2. **外置工具滞后**：跳出软件手动批量整理，无法在对话结束后的 30 秒黄金记忆窗口内完成归类。
3. **原生搜索盲区**（Antigravity 2.0）：
   - 原生 `Ctrl+K` 多词查询要求词项落在同一字段内，跨字段组合易漏召回；
   - 原生搜索不索引改动文件路径、单号、Tags 与 1 句人话结论；
   - 已归档会话仍可被 `Ctrl+K` 搜到，适合用归档清理侧栏噪音。

---

## 2. 产品范围分级（`v1.1.0`）

| 优先级 | 模块 | 核心能力 |
| :--- | :--- | :--- |
| **P0** | **无折叠两阶段自动改名** | `PreInvocation(invocationNum=0)` 注入静默 `apply-sync.mjs` 命令：Stage 1 零 Token 立牌；Stage 2A 对话内精修或 Stage 2B 无头 `agy -p` 精修。`Stop` Hook 被动只读索引并恒返回 `{}`。 |
| **P0** | **三层隐式人工锁** | `auto-rename` 与 `batch-rename` 共享 3 层锁校验：本地 `locked`、`liveTitle != last_auto_title`、未立牌时保留已有 `【...】` 标题。 |
| **P0** | **紧凑规则与冷启动迁移** | 支持 v2 `rename_rules.json`；默认 `includeGitBranch = false`；空库自动回填 `projectsDir` + `brainDir`，并自动迁移旧版 `rename_rules.json`。 |
| **P1** | **`aux_pane` 趁热快改条** | 右侧栏 Pin Tab：Omnibox 快搜、备选标题芯片、`📌`/`⭐`/`📦`/`🔒` 开关、1 句结论即存、5 秒撤销 Toast。 |
| **P1** | **`global` 精简四页工作台** | 左侧栏全页：总览检索（含 `⭐` 标星与行内改名）、批量整理（左表右检联动 + AI 润色）、命名规则（脏状态 + 折叠 JSON + 20 条沙盒）、改名记录（15 份快照反向回滚）。 |
| **P1** | **本地 FTS5 全维索引** | `index.db`（`node:sqlite`）增量提取改动文件、分支、单号（过滤 CSS 十六进制色值与伪单号）、Tags 与结论；`<3` 字 CJK 自动降级 `LIKE`。 |
| **P2** | **连续任务线与治理** | 预留 `group_id` / `conversationGroupId` 聚组字段与低值归档建议（后续版本深化）。 |

### 显式非目标（Non-Goals）
- **不做 OS 级桌面悬浮窗**：以 `aux_pane` Pin Tab 替代。
- **不私改内部存储**：严禁读写 `.pb`、`.pbtxt` 或 Antigravity 内部 SQLite。
- **不迁移无关模块**：不含存储瘦身、ZIP 备份与托盘宿主。

---

## 3. 紧凑高信息熵标题语法

为兼顾侧栏前 20 字辨识度与原生 `Ctrl+K` 命中率，默认格式取消强制分支槽位：

```text
【{project}】{topic}
```

开启 `includeGitBranch: true` 时切换为：

```text
【{project} · {branch}】{topic}
```

- **正例**：
  - `【ASC】修复 幂等回调超时 PROJ-204`
  - `【payments-api · feat/refund】修复 回调超时 PLAT002-123`
- **约束与清洗**：
  - **视觉宽度上限**：`normalizeFinalTitle` 与按字素切分的 `truncateVisualWidth` 严格限制标题视觉宽度 `<= 48`（CJK/Emoji 安全）。
  - **长仓名缩写**：超过 12 字符或视觉宽度 > 16 的项目名自动按分隔符/驼峰首字母缩写（如 `ASC`）。
  - **Handoff 提炼**：`cleanPromptText` 自动提取 `/project-handoff` 消息中的 `核心目标：` 片段。
  - **分支防误捕**：`branch-guard.ts` 拒绝零间隔中文黏连词、移除默认 `docs/` 分支前缀、拦截多段路径与常见文件后缀（`.md`/`.ts`/`.js` 等）。
  - **单号清洗**：`isValidTicketEntity` 过滤 `PH-YYYYMMDD`、`UTF-8`、`NODE-22` 等伪单号，保留 `PLAT002-123`、`PROJ-204` 等合法单号。
  - **保留已有标签**：`preserveExistingTag: true` 时保留已有非占位 `【...】` 标题。

---

## 4. 量化验收标准（`AC-01` ~ `AC-18`）

| 编号 | 验收项 | 量化门禁 |
| :--- | :--- | :--- |
| `AC-01` | Stage 1 无折叠立牌 | 新会话第 1 轮由 `PreInvocation(0)` 注入静默同步命令；`Stop` 恒返回 `{}` 不折叠主回复；`stage` 仅在写回成功后推进。 |
| `AC-02` | Stage 2 语义精修 | 第 2–3 轮或出现文件/单号信号时触发 1 次精修；Stage 2B 默认模型 `gemini-4-hydrogen-low`（支持 `COMPASS_STAGE2_MODEL` 覆盖）。 |
| `AC-03` | 三层隐式人工锁 | `auto-rename` 与 `batch-rename` 均在写前核验人工锁；手改标题后 0 覆写并置 `locked=1`。 |
| `AC-04` | 子代理与防死循环 | 子代理（`conversationId !== rootConversationId`）、`COMPASS_INTERNAL_REFINE=1` 或非 `invocationNum=0` 均 100% 静默放行。 |
| `AC-05` | 分支防误捕 | 拒绝中文黏连词、`docs/` 前缀、多段路径与文件后缀；显式分支（如 `分支: feat/auth`）正常提取。 |
| `AC-06` | 低值会话识别 | 短寒暄标为低值；多轮或含文件/单号/结论的会话不再误标低值。 |
| `AC-07` | 旧规则兼容与迁移 | 无损解析 v2 `rename_rules.json`；冷启动自动迁移一次并隐藏已迁移导入按钮。 |
| `AC-08` | `aux_pane` 趁热条 | 展示快搜、备选芯片、状态开关、1 句结论即存、5 秒撤销 Toast 与仅失败横幅（桌面 WebView 视觉点检待人工确认）。 |
| `AC-09` | `global` 四页工作台 | 总览检索含 `⭐` 与行内改名；批量表右检联动；规则脏徽标与折叠 JSON；快照隐藏原始 ID（桌面 WebView 视觉点检待人工确认）。 |
| `AC-10` | 规则沙盒试跑 | 对最近 20 条真实会话即时预览，零写盘副作用。 |
| `AC-11` | 快照反向回滚 | 保留最近 15 份快照；回滚时写反向快照、按需清空 Tags（`[]`），回滚自动改名时自动锁定防回弹。 |
| `AC-12` | FTS5 全维检索 | 跨字段碎片组合 `<50 ms` 命中；`<3` 字 CJK 自动降级 `LIKE`；未传筛选器时默认包含已归档或按语义正确过滤。 |
| `AC-13` | 宿主自适应渲染 | 自动识别 `aux_pane` / `global` 或 `compass_open.view`，移除顶栏模式切换，响应明暗主题变量（桌面 WebView 视觉点检待人工确认）。 |
| `AC-14` | 状态即写即存 | `saveLocalMeta` 保持 `updatedAt` 不变并实时落盘；关闭面板零丢失。 |
| `AC-15` | 合规写回边界 | 全仓零 `.pb`/`.pbtxt`/内部 DB 读写，所有写回经 `ConversationService/UpdateConversation`。 |
| `AC-16` | 单文件规模门禁 | 34 个生产源码/脚本/UI 文件均 `<= 600` 物理行，`check-line-limits.mjs` 退出码 `0`。 |
| `AC-17` | 插件严格校验 | `agy plugin validate --strict` 零告警；`ui://` HTML `< 1 MiB`。 |
| `AC-18` | 隐私零泄露 | 仓库无雇主代号、私有邮箱或内网域名；私有规则仅存 `${PLUGIN_DATA}`。 |
