# ADR-0001: 采纳 Case B 合规写回与双阶段自动命名架构

- **状态**：Accepted（基于 2026-12-15 `GATE-0` 实盘探测结论）
- **关联 Scope**：`hooks`, `sync`, `mcp`, `ai`, `ui`

---

## 1. 上下文与问题

旧版工具通过逆向写入 `.pb` / `.pbtxt` / `conversation_summaries.db` 改名，在 Antigravity 2.0 中不仅脆性极高，且与宿主内存态冲突。`GATE-0` 实盘探测进一步确认了两项硬约束：
1. Antigravity `stdio` MCP Server 与 `hooks.json` 子进程均**不继承** `ANTIGRAVITY_LS_ADDRESS` 与 `ANTIGRAVITY_CSRF_TOKEN`；
2. 宿主 MCP `initialize` **未声明 `sampling`** 能力，但 Agent `run_command` 沙箱拥有完整的 `ConversationService` 环境变量，且本机 `agy -p --output-format json --json-schema` 可用。

---

## 2. 决策

1. **Case B 合规写回通道 (`[case-b-compliant-writeback]`)**：
   - 严禁私改内部 `.pb`/`.pbtxt`/SQLite；
   - `Stop` Hook 与 `aux_pane` UI 将变更意图写入 `${PLUGIN_DATA}` 的 `pending_jobs` 后，委托会话内 Agent 执行 1 条确定性命令 `node "<PLUGIN_ROOT>/scripts/apply-sync.mjs" --job "<jobId>"`，通过官方 `ConversationService/UpdateConversation` 完成写回与索引回刷。
2. **两阶段自动命名 (`[dual-stage-auto-rename]`)**：
   - Stage 1 在第 1 轮空闲结束同步用零 Token 规则立牌；
   - Stage 2 在第 2–3 轮或出现实质文件/单号信号时精修（对话内热上下文 2A + 批量异步 `agy -p` 2B），绝不在同步 Hook 中阻塞调用 LLM。
3. **隐式人工锁 (`[implicit-human-lock]`)**：
   - `apply-sync.mjs` 写回前必先比对远端 `annotations.title` 与本地 `last_auto_title`，不一致即永久锁定。

---

## 3. 被否决的备选方案

| 备选方案 | 否决原因 |
| :--- | :--- |
| **继续逆向读写 `.pb` / 内部 SQLite** | 违反官方合规边界，宿主内存覆盖与 schema 漂移风险极高。 |
| **纯手动 MCP App（无自动 Hook）** | 无法做到“新会话自动改名”，违背核心产品诉求。 |
| **在 `Stop` Hook 中同步阻塞调用 `agy -p`** | Hook 默认 30s 超时且阻塞每轮主循环，会导致对话卡顿。 |
| **首期强制依赖 Sidecar daemon** | Sidecar 新建默认禁用，须用户手工去 `sidecar://dashboard` 开启且 Windows 沙箱行为未完全透明，不如标准插件开箱即用。 |

---

## 4. 后果与长期不变量

- 插件装上即可用，无需修改宿主全局 `config.json`；
- 唯一可控代价：Stage 1/2 触发自动同步时，该轮末尾会由 Agent 执行 1 次极轻量的 `apply-sync.mjs` 命令（可通过 Antigravity 命令白名单配置为免确认静默执行）；
- 未来若 Antigravity 开放 MCP Server 直连 `ConversationService` 凭据，只需替换 `sync-runner.ts` 调用方，其余 5 个子系统零改动。
