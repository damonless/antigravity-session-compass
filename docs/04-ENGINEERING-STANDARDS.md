# 04 — 工程规范与代码边界 (STD)

---

## 1. 技术栈与零膨胀原则

- **运行时**：Node `>= 22.5.0` ESM（利用 Antigravity 内置 Node.js 兜底，`"command": "node"`）。
- **语言**：严格 TypeScript（`strict: true`，编译输出至 `dist/`），UI 打包为单文件 HTML（`dist/ui/app.html`，`< 1 MiB`）。
- **内置能力优先**：SQLite 强制使用内置 `node:sqlite`，测试强制使用内置 `node:test` + `node:assert/strict`；运行时仅允许 `@modelcontextprotocol/sdk` 与 `@modelcontextprotocol/ext-apps`，零重型前端或 ORM 框架。

---

## 2. 目录分层与单文件职责上限（`<= 600` 行）

| 目录 / 文件 | Scope | 核心职责 | 行数上限 |
| :--- | :--- | :--- | :--- |
| `src/rules/schema.ts` | `rules` | v2 `rename_rules.json` 解析、校验、默认值初始化与旧配置导入 | `<= 300` |
| `src/rules/branch-guard.ts` | `rules` | Git 分支提取、默认分支过滤与防中文零间隔黏连保护 | `<= 250` |
| `src/rules/synthesizer.ts` | `rules` | `【project · branch】topic` 标题合成与 3 枚备选芯片生成 | `<= 400` |
| `src/extract/prompt-cleaner.ts` | `extract` | 首问清洗（去元数据标签、路径、代码块、斜杠命令）与低值判定 | `<= 350` |
| `src/extract/transcript.ts` | `extract` | 增量流式读取 `transcript.jsonl`（抽取改动文件、单号、符号） | `<= 400` |
| `src/extract/projects.ts` | `extract` | 只读映射 `~/.gemini/config/projects/*.json` 到项目别名 | `<= 250` |
| `src/index/db.ts` | `index` | `node:sqlite` 连接、建表迁移与 WAL 安全封装 | `<= 350` |
| `src/index/fts-search.ts` | `index` | FTS5 全维检索与 `<3` 字 CJK `LIKE` 降级查询 | `<= 350` |
| `src/index/snapshots.ts` | `index` | 15 份批次快照管理与按条目回滚记录 | `<= 300` |
| `src/index/job-queue.ts` | `index` | `pending_jobs` 队列读写与幂等状态流转 | `<= 250` |
| `src/sync/conversation-client.ts` | `sync` | `ConversationService`（`List`/`Get`/`Update`）原生 `fetch()` 客户端 | `<= 300` |
| `src/sync/sync-runner.ts` | `sync` | 人工锁校验 → 建快照 → `UpdateConversation` → 回刷 `index.db` | `<= 400` |
| `scripts/apply-sync.mjs` | `sync` | CLI 入口供 `run_command` 调度 `sync-runner` | `<= 150` |
| `src/ai/stage2-refiner.ts` | `ai` | 封装 `agy -p --model flash_lite --json-schema` 异步结构化精修 | `<= 300` |
| `src/hooks/stop-handler.ts` | `hooks` | `Stop` Hook 四重门禁、Stage 1/2 触发与防死循环控制 | `<= 350` |
| `src/mcp/server.ts` | `mcp` | MCP stdio Server 注册 `ui://` 资源与模型/应用双视角工具 | `<= 400` |
| `ui/src/*`（模块化后打包） | `ui` | `aux_pane` 快改条、`global` 工作台、宿主主题/能力桥接 | 每文件 `<= 400` |

> **硬门禁**：每次提交前必须执行 `node scripts/check-line-limits.mjs`，任意文件超 600 行直接阻断。

---

## 3. 命名、注释与变更纪律

- **文件名**：全部 `kebab-case`（如 `branch-guard.ts`、`apply-sync.mjs`）。
- **符号命名**：类型/接口 `PascalCase`，函数/变量 `camelCase`，常量 `UPPER_SNAKE_CASE`。
- **注释准则**：函数/类配简短 JSDoc；行内注释仅解释“为什么这样做（边界/并发/兼容原因）”，不复述“代码做了什么”。
- **最小原位扩展**：扩展已有分支或赋值时原位增补，不引入无必要短命别名变量或冗余布尔标志。

---

## 4. Windows 专项防坑清单

1. **PowerShell 5.1 语法**：脚本与命令禁用 `&&` / `||`，改用 `;` 并检查 `$LASTEXITCODE`；执行 npm 用 `npm.cmd`。
2. **LF 锁定**：`.githooks/commit-msg` 与所有 `.mjs`/`.ts`/`.md`/`.json` 严格保持 LF（`\n`），禁止 CRLF 损坏 Git Bash 钩子。
3. **UTF-8 编码**：`ConversationService` 统一走 Node 原生 `fetch()` + UTF-8 JSON，严禁在 PowerShell 管道拼接含中文的 JSON。
4. **头字段隔离**：`ConversationService` 使用 `Connect-Protocol-Version: 1` + `x-antigravity-csrf-token`；`RefreshMcpServers` 使用 `x-codeium-csrf-token`。
5. **Windows 提交方式**：使用 `git commit -F <msg-file>` 避免引号和换行被 PowerShell 破坏。

---

## 5. Agent-Native Commit 协议

- **11 个规范 Scope**：`rules`, `extract`, `index`, `sync`, `ai`, `hooks`, `mcp`, `ui`, `plugin`, `tooling`, `multi`。
- **Tier 1**（`fix`/`docs`/`test`/`chore`/`build`/`ci`/`revert`）：Header + `Why:` + `Verify:`。
- **Tier 2**（`feat`/`refactor`/`perf`/任何 `!` 或 `multi`）：Tier 1 + 至少 1 条带 `[kebab-key]` 的架构 Trailer（`Decision:` / `Rejected:` / `Invariant:` / `Supersedes:`）。
- **严禁绕过钩子**：禁止 `git commit --no-verify`，禁止写入 `Model:` / `Assisted-by:` 噪音 Trailer。
