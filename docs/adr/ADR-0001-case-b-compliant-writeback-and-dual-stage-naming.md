# ADR-0001 — 采用 Case B 合规写回与两阶段自动命名架构

- **状态**：Partially Superseded by [ADR-0002](ADR-0002-zero-ui-continuous-naming-and-implicit-preference-learning.md)（`[case-b-compliant-writeback]` 与 `[implicit-human-lock]` 保留生效；两阶段规则立牌被 v2.0.0 连续语义演进替代）
- **日期**：2026-12-16
- **决策锚点**：`[case-b-compliant-writeback]`、`[dual-stage-auto-naming]`、`[implicit-human-lock]`

---

## 1. 背景与实证上下文（`GATE-0`）

在 Antigravity `hub-2.40.1`（Windows）上执行临时只读插件 `gate0-spike` 实测，得到以下不可绕过的平台硬事实：

1. 插件的 `stdio` MCP Server 仅继承 `PLUGIN_ROOT` 与 `PLUGIN_DATA`，**不继承** `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`。
2. 插件的 `hooks.json` 命令钩子仅继承 `ANTIGRAVITY_CONVERSATION_ID`、`PLUGIN_ROOT`、`PLUGIN_DATA`，同样**不继承** LS 地址与 CSRF 凭据；但 `stdin` 完整提供 `conversationId`、`rootConversationId`、`transcriptPath`、`workspacePaths`、`terminationReason`、`fullyIdle`、`continuationActive`。
3. 宿主 `initialize` 声明支持 `io.modelcontextprotocol/ui` 与 `com.google.antigravity/ui`（`aux_pane`、`global`、`file`），**未声明 `sampling`**。
4. 仅 Agent 会话内 `run_command` 拥有 `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`，可直连官方 `product.v1.ConversationService/{ListConversations,GetConversation,UpdateConversation}`。
5. `agy.exe` 支持无头模型调用 `agy -p --model <id> --output-format json --json-schema <path> --disable-slash-commands`。

---

## 2. 架构决策

1. **采用 Case B 唯一合规写回通道（`apply-sync.mjs`）**：
   - Hook 与 MCP Server 仅负责本地读盘（`transcript.jsonl`、`projects/*.json`、`index.db`）和将变更写入 `${PLUGIN_DATA}` 待执行队列；
   - 所有对 Antigravity 会话的写操作（改名、置顶、标星、归档、打标、回滚）统一通过 `run_command` 调用确定性 Node 22 脚本 `scripts/apply-sync.mjs`，经官方 `ConversationService` 完成写回与缓存同步。
2. **采用两阶段自动命名 + 隐式人工锁**：
   - Stage 1（第 1 轮 `Stop` Hook）：`<100 ms` 零 Token 规则引擎立即立牌；
   - Stage 2（第 2–3 轮或实质文件/单号信号）：最多触发 1 次精修（在线热上下文 2A 或 `agy -p` 无头批量 2B）；
   - 写前比对 `live_title === last_auto_title`，任何人工修改即自动永久锁定。

---

## 3. 已否决的替代方案

| 否决方案 | 否决原因 |
| :--- | :--- |
| **直接读写 `.pb` / `.pbtxt` / 内部 SQLite** | 强耦合私有二进制布局，易在版本升级时损坏项目归属，且绕过 LS 内存缓存导致侧栏不同步。 |
| **仅做手动 MCP App（无自动触发）** | 违背核心价值——每次对话结束仍需人工操作，无法持续维持侧栏整洁与索引完备。 |
| **在同步 `Stop` Hook 中直接阻塞调 `agy -p`** | Hook 同步阻塞 Agent 主循环（默认 30s 超时），每次停顿等待数秒模型冷启动严重劣化对话手感。 |

---

## 4. 长期不变量

- `[official-writeback-only]`：全仓禁止任何直接修改 Antigravity 内部存储文件的代码。
- `[top-level-only-hooks]`：Hook 仅在顶层会话正常空闲结束且非 `continuationActive` 时触发。
- `[implicit-human-lock]`：自动改名不得覆盖任何经过用户手动修改的标题。
