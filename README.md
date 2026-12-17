# Antigravity Session Compass

**Antigravity 2.0 会话自动命名、趁热 1 秒分流与全维索引罗盘**（MCP App + Lifecycle Hook 插件）。

> 自动改名只是底线；真正决定效率的，是会话刚结束那 30 秒能否顺手沉淀索引信号，以及几周后能否 2 秒反查到那次对话。

---

## 核心定位

- **自动命名（P0）**：`Stop` Hook 驱动两阶段自动命名（Stage 1 零 Token 规则即时立牌 → Stage 2 允许调用轻量模型语义精修），配合**隐式人工锁**，永不覆写手动改过的标题。
- **趁热 1 秒分流（P1）**：在 Antigravity 右侧边栏 `aux_pane`（支持 `Pin Tab` 常驻 + `Ctrl+Shift+B` 秒切）展示最近会话热区，点一下即可改名、置顶、标星、归档或补 1 句人话结论。
- **全维索引检索（P1）**：本地 `node:sqlite` FTS5 索引补齐原生 `Ctrl+K` 盲区（支持按**改动文件、Git 分支、单号、符号、标签、人话结论**跨字段秒搜），配合左侧栏 `global` 全页批量工作台与 15 份快照回滚。
- **100% 合规写回**：基于 `GATE-0` 实盘验证，所有元数据写回严格走官方 `ConversationService/UpdateConversation`，零触碰 `.pb` / `.pbtxt` / 内部数据库。

```mermaid
flowchart LR
  H["Lifecycle Hook (Stop)"] -->|"Stage 1/2 触发"| S["apply-sync.mjs"]
  U["MCP App (aux_pane / global)"] -->|"本地预览 / 检索 / 写队列"| M["Node MCP Server"]
  M <-->|"读写索引与规则"| DB["PLUGIN_DATA (index.db + rules)"]
  S -->|"官方 HTTP+JSON"| CS["ConversationService"]
  S -->|"同步最新会话态"| DB
```

---

## 文档导航

| 文档 | 类型 | 说明 |
| :--- | :--- | :--- |
| [文档总索引](docs/README.md) | Index | 全仓 7 类文档导航与状态追踪 |
| [01-PRD](docs/01-PRD.md) | PRD | 痛点洞察、P0–P2 范围、标题语法与 `AC-01`~`AC-18` 验收标准 |
| [02-ARCHITECTURE](docs/02-ARCHITECTURE.md) | ARCH | `GATE-0` 实证基线、Case B 架构、状态机与 SQLite FTS5 Schema |
| [03-UX-INTERACTION](docs/03-UX-INTERACTION.md) | UX | `aux_pane` / `global` 双面自适应 UI、主题绑定与交互流程 |
| [04-ENGINEERING-STANDARDS](docs/04-ENGINEERING-STANDARDS.md) | STD | 目录分层、≤600 行门禁、命名规范、Windows 防坑与 Commit 规约 |
| [06-TEST-AND-ACCEPTANCE](docs/06-TEST-AND-ACCEPTANCE.md) | TEST | L1/L2/L3 测试金字塔与 `AC-01`~`AC-18` 可追溯矩阵 |
| [ADR-0001](docs/adr/ADR-0001-case-b-compliant-writeback-and-dual-stage-naming.md) | ADR | 采纳 Case B 合规写回与双阶段自动改名的架构决策记录 |
| [PLAN-0001](docs/plans/PLAN-0001-v1-mvp-implementation.md) | PLAN | V1.0 MVP 五阶段（M1–M5）实施计划与门禁 |

---

## 快速开始（`v1.0.0`）

- **运行环境**：`Node >= 22.5`（ESM）+ `Antigravity 2.0`（Windows PowerShell 优先使用 `npm.cmd`）。
- **构建与安装**：
  - `npm.cmd run build`
  - `npm.cmd run plugin:install`（内部执行 `node scripts/install-plugin.mjs --validate`）
- **安全卸载**：
  - `npm.cmd run plugin:uninstall`（内部执行 `node scripts/install-plugin.mjs --uninstall`）
- **本地门禁校验**：
  - `node scripts/check-line-limits.mjs`
  - `node --test "test/**/*.test.mjs"`
- **发布说明**：参见 [RELEASE-v1.0.0](docs/releases/RELEASE-v1.0.0.md)（含 `AC-01`~`AC-18` 验证矩阵与窄白名单提示 `command(node *apply-sync.mjs*)`）。
