# Antigravity Session Compass

**Antigravity 2.0 极简无界面、零依赖会话无感自动命名插件**（Lifecycle Hook + 隐式偏好自学习 + CLI/Skill）。

> 自动命名应当彻底隐形：无需打开复杂 UI，无需手动改名；首轮即立精准好标题，多轮切题自动更新，你只要手改一次侧栏，它就学会你的口味。

---

## 核心能力（`v2.0.0`）

- **彻底去 UI 与零外部依赖**：砍除 WebView UI 与常驻 MCP Server，清空全部 npm 运行时依赖，纯 Node `>= 22.5` ESM + 内置 `node:sqlite` 运行，**0 常驻后台进程**。
- **首轮即精准 + 连续多轮演进**：废除 v1.x Stage 1 粗暴正则覆盖与 `stage >= 2` 死锁。`PreInvocation(0)` 注入 3 行（`~85 tokens`）`[TitleSync]` 契约，优先与末批工具并行捎带 `apply-sync.mjs`：
  - 首轮（`rev = 0`）必命名，单轮会话当轮即获 AI 级标题；
  - 第 2 轮（`rev = 1`）零冷却黄金纠偏窗；
  - 第 3 轮起（`rev >= 2`）间隔 `>= 2` 轮（或显式切题）才允许在议题实质转移/实锤真根因时更新，CLI Bigram 相似度 `> 0.75` 自动静默防闪烁。
- **隐式偏好自学习与双层前缀路由**：冷启动从历史手工 `【Tag】Body` 标题自动提炼 `learned_exemplars`（5 道防毒门禁 + 词法同源防误锁）；专仓（如 `PCOS`、`feishu`、`ASC`、`3KU`）锁定前缀，多产品母仓（如 `Inverter(archive)`）按分支/客户词动态路由至 `UPS 1-3K`、`UPS 6-10K`、`BMS` 等。每次你在侧栏手改标题即自动上锁并收入 Few-Shot 范例。
- **6 条命名审美护栏**：强制 `【短前缀】高密度正文`（`】` 后无空格、总视觉宽 `<= 40`、`【】` 禁含分支与 `…`），剥除 `@[...]`、多连写 `/slash` 与 `"Dev_xx分支。"` 铺垫，禁用 `实现/修复/排查/调研/设计/关于` 机械前置动词，过滤行号/封装/文档伪单号。
- **被动 `Stop` 三级自愈与 404 熔断**：`Stop` 恒返 `{}`（0% 回复折叠，兼容 Plan Mode `TERMINAL_STEP_TYPE`）；若首轮漏跑则入队 `stop-fallback`，下次任意会话 `--drain` 按 **`【前缀】` + ① `remote.state.summary` > ② 计划书 `# H1` > ③ 清洗首问** 补齐；`SIDE_QUESTION` HTTP 404 永久置 `ephemeral=1` 静默熔断。
- **100% 合规写回**：所有远端写回均经 `scripts/apply-sync.mjs` 调用官方 `ConversationService/UpdateConversation`，零触碰 `.pb` / `.pbtxt` / 内部数据库。

```mermaid
flowchart LR
  P["PreInvocation(0)"] -->|"3 行 [TitleSync]"| A["Conversation Agent"]
  A -->|"末批并行 apply-sync.mjs"| S["scripts/apply-sync.mjs"]
  H["Stop Hook (恒返 {})"] -->|"rev==0 漏跑入队"| DB["PLUGIN_DATA/index.db"]
  S <-->|"Get/UpdateConversation"| CS["ConversationService"]
  S <-->|"锁定/学习/快照/排空"| DB
  SK["skills/session-compass"] -.->|"口头运维按需触发"| S
```

---

## 文档导航

| 文档 | 类型 | 说明 |
| :--- | :--- | :--- |
| [文档总索引](docs/README.md) | Index | 全仓 7 类文档导航与状态追踪 |
| [01-PRD](docs/01-PRD.md) | PRD | v2.0.0 去 UI 产品范围、6 条命名 DNA 定律与 `AC-01`~`AC-15` |
| [02-ARCHITECTURE](docs/02-ARCHITECTURE.md) | ARCH | `GATE-0` 硬约束、连续演进状态机、SQLite Schema 与 CLI 契约 |
| [03-UX-INTERACTION](docs/03-UX-INTERACTION.md) | UX | 零 UI 无感侧栏体验、手改即教学闭环与对话 Skill 逃生舱 |
| [04-ENGINEERING-STANDARDS](docs/04-ENGINEERING-STANDARDS.md) | STD | 21 文件目录分层、0 依赖、`<= 600` 行门禁与 Windows PS 5.1 防坑 |
| [06-TEST-AND-ACCEPTANCE](docs/06-TEST-AND-ACCEPTANCE.md) | TEST | v2.0.0 测试金字塔、`41/41` 基线与验收追溯矩阵 |
| [ADR-0001](docs/adr/ADR-0001-case-b-compliant-writeback-and-dual-stage-naming.md) | ADR | Case B 合规写回（部分被 `ADR-0002` 演进替代） |
| [ADR-0002](docs/adr/ADR-0002-zero-ui-continuous-naming-and-implicit-preference-learning.md) | ADR | 去 UI、零依赖、连续语义演进与隐式偏好自学习决策 |
| [PLAN-0002](docs/plans/PLAN-0002-v2-headless-continuous-naming.md) | PLAN | V2.0.0 去 UI 连续自动命名实施计划 |
| [PLAN-0001](docs/plans/PLAN-0001-v1-mvp-implementation.md) | PLAN | V1.0 MVP 历史归档实施计划 |
| [RELEASE-v2.0.0](docs/releases/RELEASE-v2.0.0.md) | RELEASE | V2.0.0 破坏性瘦身发布说明、升级与修复指引 |
| [RELEASE-v1.1.0](docs/releases/RELEASE-v1.1.0.md) | RELEASE | V1.1.0 历史归档发布说明 |
| [RELEASE-v1.0.0](docs/releases/RELEASE-v1.0.0.md) | RELEASE | V1.0.0 历史归档发布说明 |

---

## 快速开始（`v2.0.0`）

- **环境要求**：`Node >= 22.5`（ESM）+ `Antigravity 2.0`（Windows PowerShell 使用 `npm.cmd`）。
- **构建与安装**：
  ```powershell
  npm.cmd run build
  npm.cmd run plugin:install
  ```
- **推荐白名单**（复制至命令允许列表即可免弹窗静默写回）：`command(node *apply-sync.mjs*)`。
- **低频对话运维**（触发内置 `session-compass` 技能）：直接说“查看会话命名状态”“预览并修复旧烂标题”“回滚最近一次改名”或“把 `<仓名>` 前缀固定为 `<简称>`”。
- **CLI 常用命令**：
  ```powershell
  node scripts/apply-sync.mjs --data-dir "<PLUGIN_DATA>" --status
  node scripts/apply-sync.mjs --data-dir "<PLUGIN_DATA>" --repair-legacy --dry-run
  node scripts/apply-sync.mjs --data-dir "<PLUGIN_DATA>" --repair-legacy
  node scripts/apply-sync.mjs --data-dir "<PLUGIN_DATA>" --rollback last
  node scripts/apply-sync.mjs --data-dir "<PLUGIN_DATA>" --set-alias "<workspace>=<tag>"
  ```
- **本地门禁校验**：`node scripts/check-line-limits.mjs` 与 `node --test "test/**/*.test.mjs"`。
- **数据保留**：`index.db` 与可选只读 `preferences.json` 存放在 `${PLUGIN_DATA}`（常见 `~/.gemini/antigravity/plugin_data/session-compass`），重装、升级或卸载均不删除。
