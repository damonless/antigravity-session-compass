# 01 — 产品需求文档 (PRD)

> **版本**：V2.0.0 | **状态**：Released | **核心命题**：砍掉一切冗余界面，只把“无感自动起好名、学会你的口味、随对话演进更新”做到极致。

---

## 1. 背景与 v1.x 实证痛点

基于本机 `index.db` 全部 `124` 条会话与 `v1.1.0` 部署包（`1,091.9 KiB`）复盘：
1. **界面冗余无人使用**：MCP Server（`586.2 KiB`）与 WebView UI（`364.4 KiB`）占打包体积 **89.1%**，核心命名与同步逻辑仅 **10.9%**；日常没人愿意打开侧栏工作台手动改名。
2. **Stage 1 规则粗暴覆盖好标题**：模型尚未思考前用正则截断首句覆盖宿主原生摘要（如 `"3KU板卡K版本检索配置"` 被改坏成 `"【3KU】/ceo-team-orchestrator 请查看@你的会话了…"`）；单轮问答永不触发 Stage 2。
3. **二阶封顶无法演进**：`stage >= 2` 后永久停机，长对话中途切题或定位真根因后标题不再刷新。
4. **审美与前缀失配**：机械前置动词（如把问句“目前项目开发进度如何？”改成 `【ASC】实现 目前项目开发进度如何？`）、错误缩写（`Personal Cognitive OS → PCO`）、前缀双省略号（`【Inverter(archiv… · Cust…】`）与伪单号误捕（`L783-853`、`TO-247`、`ADR-0001`）。

---

## 2. 产品范围（`v2.0.0`）

| 优先级 | 模块 | 核心能力 |
| :--- | :--- | :--- |
| **P0** | **零 UI 极简架构** | 仅保留 `hooks.json` + `scripts/apply-sync.mjs` + 按需 `skills/session-compass/SKILL.md`；0 外部运行时依赖、0 常驻进程。 |
| **P0** | **首轮即精准 + 多轮演进** | `PreInvocation(0)` 注入 3 行（`~85 tokens`）`[TitleSync]` 契约：`rev = 0` 必命名；`rev = 1` 零冷却纠偏；`rev >= 2` 冷却 `>= 2` 轮或切题词放行，Bigram 相似度 `> 0.75` 自动静默防闪烁。 |
| **P0** | **手改锁与隐式偏好学习** | 严格分离 `annotations.title` 与 `state.summary`；手改 1 字立即置 `locked=1` 并自动写入 `learned_exemplars`，冷启动收割存量手工标题并做词法同源分层路由。 |
| **P0** | **`Stop` 三级自愈与 404 熔断** | `Stop` 恒返 `{}`（兼容 Plan Mode `TERMINAL_STEP_TYPE`），首轮漏跑则入队 `stop-fallback` 由后续 `--drain` 补齐；`SIDE_QUESTION` 404 永久静默熔断。 |
| **P1** | **CLI / Skill 低频运维** | 提供 `--status`、`--rollback last|<id>`、`--repair-legacy [--dry-run]`、`--set-alias <ws>=<tag>`。 |

### 显式非目标（Non-Goals）
- 不提供 WebView UI 面板、FTS5 全文工作台、批量润色前端或常驻 MCP Server。
- 不直接读写 `.pb` / `.pbtxt` / Antigravity 内部 SQLite。
- 不向主模型提示心算 Base64 参数，不用 `Stop(continue)` 折叠主回复。

---

## 3. 个人命名 DNA（6 条审美定律）

从 `40+` 条历史黄金手写标题（如 `【3KU】Boost 充电电流振荡`、`【UPS 1-3K】YLCK-EOD点放宽及BMS协议设置优化`、`【PCOS】推广计划`、`【feishu】工作流拓展方向`）提炼：
1. **短稳前缀**：`【Tag】` 仅放产品域/子系统简称，严禁分支名与 `…`，`】` 后无空格。
2. **零机械前置动词**：禁止以 `实现/修复/排查/调研/设计/关于` 开头（复合名词如 `设计变更表` 保留）。
3. **高熵短语**：正文 4–14 字，总视觉宽 `<= 40`；剥尽 `@[...]`、多连写 `/slash`、`Dev_xx分支。` 与句尾问号/未闭合括号。
4. **客户锚点与动作后置**：排障写“客户短名 + 物理现象”，变更写“核心对象 + 后置动作名词”。
5. **保留英文原词**：原样保留 `Boost`、`BID`、`LN`、`DL2.5`、`ms级`、`EOD`、`PYL`、`RTO` 等专业术语。
6. **过滤伪单号与重复前缀**：排除 `L<n>-<n>`、器件封装与文档号；自动去除 `【3KU】3KU板卡...` 等前缀回声。

---

## 4. 量化验收标准（`AC-01` ~ `AC-15`）

| 编号 | 验收项 | 量化门禁 |
| :--- | :--- | :--- |
| `AC-01` | 零 UI 零依赖打包 | 0 `dependencies`、0 `node_modules`、无 `ui/`/`mcp_config.json`，`agy plugin validate --strict` 0 告警。 |
| `AC-02` | 首轮精准无折叠 | `PreInvocation(0)` 注入 3 行 `[TitleSync]`，有工具轮可并行捎带，`Stop` 恒返 `{}`。 |
| `AC-03` | 多轮演进与防抖 | `rev=1` 零冷却；`rev>=2` 冷却 `>= 2` 轮（切题词例外）；同前缀 Bigram `> 0.75` 静默跳过。 |
| `AC-04` | 人工锁与列分离 | 仅比对 `annotations.title` 与 `last_auto_title`/`pending_auto_title`，`state.summary` 不误锁。 |
| `AC-05` | 隐式偏好自学习 | 存量手工标题与未来每次手改自动过 5 道防毒门禁入 `learned_exemplars`。 |
| `AC-06` | 双层前缀路由 | 词法同源专仓（`PCOS`/`feishu`/`ASC`/`3KU`）锁定不串仓；`Inverter(archive)` 动态路由硬件标签。 |
| `AC-07` | 静态覆盖优先级 | 可选只读 `preferences.json` 的 `workspaceTags` 拥有最高优先级。 |
| `AC-08` | 提示词与标题清洗 | 剥除 `@[...]`、多连写 `/slash`、`Dev_xx分支。`、机械动词、前缀回声、未闭合括号与危险元字符。 |
| `AC-09` | 伪单号过滤 | 拒绝 `L783-853`、`TO-247`、`SOT-23`、`ADR-0001`、`ECO-2026`，保留 `PLAT002-123`、`PROJ-204`。 |
| `AC-10` | `Stop` 三级兜底 | `rev=0` 漏跑（含 Plan Mode）入队 `stop-fallback`，`--drain` 按 `summary > planH1 > firstPrompt` 补齐。 |
| `AC-11` | 404 永久熔断 | `SIDE_QUESTION` HTTP 404 置 `ephemeral=1, locked=1`，`failed=0`，退出码 `0`。 |
| `AC-12` | 历史烂标题修复 | `--repair-legacy` 仅修 `remote.annotations.title === last_auto_title` 且命中旧态/指纹的会话，建回滚快照。 |
| `AC-13` | 快照回滚与防回弹 | 保留 15 份快照；`--rollback last` 写反向快照并锁定自动改名来源防回弹。 |
| `AC-14` | 单文件规模门禁 | 全部 `src/` 与 `scripts/` 文件（21 个）`<= 600` 物理行。 |
| `AC-15` | 合规与隐私边界 | 零 `.pb`/`.pbtxt`/内部 DB 读写；个人规则与数据库仅存 `${PLUGIN_DATA}`。 |
