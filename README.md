# Antigravity Session Compass

**Antigravity 2.0 会话自动命名、趁热 1 秒分流与全维索引罗盘**（MCP App + Lifecycle Hook 插件）。

> 自动改名只是底线；真正决定效率的，是会话刚结束那 30 秒能否顺手沉淀索引信号，以及几周后能否 2 秒反查到那次对话。

---

## 核心定位（`v1.1.0`）

- **无折叠两阶段自动命名（P0）**：`PreInvocation(invocationNum=0)` 注入静默 `apply-sync.mjs` 命令（Stage 1 零 Token 规则立牌 → Stage 2A 会话内语义精修 / Stage 2B 无头 `agy -p` 批量精修）。`Stop` Hook 仅做只读信号索引并恒返回 `{}`，消除主回复折叠进 `Worked for Xm >` 的问题。
- **紧凑标题与三层人工锁（P0）**：默认模板 `【{project}】{topic}`（`includeGitBranch = false`，分支仍写入索引并展示于备选芯片），视觉宽度 `<= 48`，支持长仓名自动缩写（如 `ASC`）、单号清洗与三层隐式人工锁（`auto-rename` 与 `batch-rename` 共享）。
- **趁热 1 秒分流（P1）**：右侧边栏 `aux_pane`（支持 `Pin Tab` 常驻）提供快搜、备选芯片、置顶/标星/归档/锁定与 1 句结论即存。
- **全维索引与精简工作台（P1）**：本地 `node:sqlite` FTS5 索引（`<3` 字 CJK 自动降级 `LIKE`）支持空库冷启动回填；左侧栏 `global` 4 页工作台（总览检索 / 批量整理 / 命名规则 / 改名记录）支持 15 份快照反向回滚与 5 秒撤销 Toast。
- **100% 合规写回**：所有远端写回均经 `scripts/apply-sync.mjs` 调用官方 `ConversationService/UpdateConversation`，零触碰 `.pb` / `.pbtxt` / 内部数据库。

```mermaid
flowchart LR
  P["PreInvocation(0)"] -->|"注入静默单行命令"| A["Conversation Agent"]
  A -->|"node apply-sync.mjs"| S["apply-sync.mjs"]
  H["Stop Hook (被动只读)"] -->|"索引信号，恒返回 {}"| DB["PLUGIN_DATA (index.db + rules)"]
  U["MCP App (aux_pane / global)"] <-->|"10 个 MCP 工具"| M["Node MCP Server"]
  M <-->|"读写索引与规则"| DB
  S -->|"官方 HTTP+JSON"| CS["ConversationService"]
  S <-->|"锁校验 / 快照 / 回刷"| DB
```

---

## 文档导航

| 文档 | 类型 | 说明 |
| :--- | :--- | :--- |
| [文档总索引](docs/README.md) | Index | 全仓 7 类文档导航与状态追踪 |
| [01-PRD](docs/01-PRD.md) | PRD | 痛点洞察、P0–P2 范围、紧凑标题语法与 `AC-01`~`AC-18` 验收标准 |
| [02-ARCHITECTURE](docs/02-ARCHITECTURE.md) | ARCH | `GATE-0` 实证基线、Case B 无折叠架构、10 工具契约与 Schema |
| [03-UX-INTERACTION](docs/03-UX-INTERACTION.md) | UX | `aux_pane` / `global` 自适应精简 UI、模块拆分与交互规范 |
| [04-ENGINEERING-STANDARDS](docs/04-ENGINEERING-STANDARDS.md) | STD | 34 文件目录分层、`<= 600` 行门禁、Windows 防坑与 Commit 规约 |
| [06-TEST-AND-ACCEPTANCE](docs/06-TEST-AND-ACCEPTANCE.md) | TEST | 三级测试金字塔、`v1.1.0` 验证基线与 `AC-01`~`AC-18` 矩阵 |
| [ADR-0001](docs/adr/ADR-0001-case-b-compliant-writeback-and-dual-stage-naming.md) | ADR | 采纳 Case B 合规写回与双阶段自动改名的架构决策记录 |
| [PLAN-0001](docs/plans/PLAN-0001-v1-mvp-implementation.md) | PLAN | V1.0 MVP 五阶段（M1–M5）实施计划与门禁 |
| [RELEASE-v1.1.0](docs/releases/RELEASE-v1.1.0.md) | RELEASE | V1.1.0 变更说明、安装/升级/回滚指引与验证汇总 |
| [RELEASE-v1.0.0](docs/releases/RELEASE-v1.0.0.md) | RELEASE | V1.0.0 历史归档发布说明 |

---

## 快速开始（`v1.1.0`）

- **运行环境**：`Node >= 22.5`（ESM）+ `Antigravity 2.0`（Windows PowerShell 优先使用 `npm.cmd`）。
- **构建与安装**：
  - `npm.cmd run build`
  - `npm.cmd run plugin:install`（默认输出人类友好摘要、窄白名单提示与数据保留说明；脚本解析加 `--json`）
- **检查与卸载**：
  - `node scripts/install-plugin.mjs --check --validate`
  - `npm.cmd run plugin:uninstall`（卸载不删除历史索引与私有规则）
- **数据目录**：宿主 `${PLUGIN_DATA}` 常见为 `~/.gemini/antigravity/plugin_data/session-compass`；独立运行回退 `~/.gemini/plugin-data/session-compass`。
- **推荐命令白名单**：`command(node *apply-sync.mjs*)`。
- **本地门禁校验**：
  - `node scripts/check-line-limits.mjs`
  - `node --test "test/**/*.test.mjs"`
- **中文宿主入口**：`plugin.json` 已提供中文 `description` 与 3 条 `suggestedPrompts`，支持直接唤醒检索、批量整理与规则/快照管理。
- **发布说明**：参见 [RELEASE-v1.1.0](docs/releases/RELEASE-v1.1.0.md)。
