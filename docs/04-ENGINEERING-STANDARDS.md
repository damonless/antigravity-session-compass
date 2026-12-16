# 04 — 工程规范与代码洁癖准则

> **目标**：从第一行代码起杜绝单文件膨胀（反面教训：旧工具单文件达 3,000–4,500 行）、隐式副作用、跨平台换行崩坏与隐私泄漏。

---

## 1. 技术栈选型与依赖纪律

| 维度 | 标准选型 | 禁止项 |
| :--- | :--- | :--- |
| **运行时** | Node `>= 22.5` ESM（`"type": "module"`）+ 原生 `fetch` / `node:sqlite` / `node:test` | 禁止引入 `better-sqlite3`、`axios`、`lodash` 等可由内置库替代的依赖 |
| **语言与编译** | M1 起启用严格 TypeScript（`strict: true`）编译至 `dist/`；治理脚本保持零依赖 `.mjs` | 禁止 `any` 蔓延或关闭类型校验 |
| **MCP 与 UI** | 运行时仅允许 `@modelcontextprotocol/sdk` 与 `@modelcontextprotocol/ext-apps`；UI 由 `esbuild` 或 Vite single-file 打包为单个 `< 1 MiB` HTML | 禁止引入重型 UI 组件库导致 HTML 超过 1 MiB 或触发外部 CDN 请求 |

---

## 2. 目录分层与单文件职责契约（≤ 600 物理行硬门禁）

所有 `src/`、`scripts/`、`ui/` 源码文件均受 `scripts/check-line-limits.mjs` 强制检查（`MAX_LINES = 600`）：

```text
antigravity-session-compass/
├── plugin.json / mcp_config.json / hooks.json   # 插件根清单（M2/M4 创建）
├── config/rename_rules.default.json             # 脱敏默认 v2 规则模板
├── schemas/stage2-refine.schema.json            # Stage 2B agy -p 严格输出 JSON Schema（M3）
├── scripts/
│   ├── apply-sync.mjs                           # Case B 唯一远端写回脚本（M1）
│   ├── validate-commit-msg.mjs                  # Git Commit 守卫
│   ├── setup-git-hooks.mjs                      # Hooks 与 LF 安装脚本
│   └── check-line-limits.mjs                    # <=600 行物理门禁
├── src/
│   ├── rules/                                   # v2 规则解析、防黏连分支正则、标题合成器
│   ├── extract/                                 # transcript.jsonl 与 projects/*.json 只读提取
│   ├── index/                                   # node:sqlite 会话库、FTS5、快照与任务队列
│   ├── sync/                                    # ConversationService 客户端与隐式人工锁执行器
│   ├── ai/                                      # agy -p 无头模型封装（超时/JSON 校验）
│   ├── hooks/                                   # Stop 钩子入口与防死循环门禁
│   └── mcp/                                     # stdio MCP Server 与 ui:// 资源/app-only 工具
├── ui/                                          # 单文件自适应 MCP App 前端源码
├── test/                                        # 按 Scope 对齐的 node:test 套件
└── docs/                                        # 7 类蓝图与可追溯计划书
```

---

## 3. 命名与编码纪律

1. **文件命名**：全部使用 `kebab-case`（如 `branch-guard.ts`、`human-lock.ts`）。
2. **符号命名**：类型/接口用 `PascalCase`，函数与局部变量用 `camelCase`，常量用 `UPPER_SNAKE_CASE`。
3. **单一职责与原位扩展**：
   - 每个模块导出清晰、可单测的纯函数优先；IO 与纯逻辑严格分层；
   - 扩展已有条件分支时优先原位扩展，不为表层审美引入无副作用冗余布尔标志或短命别名变量。
4. **注释纪律**：仅解释“为什么这样做”（边界原因、平台怪癖、不变量），严禁复述显而易见的代码动作。
5. **隐私铁律**：私有 `rename_rules.json`（含个人项目别名与仓库规则）永远落盘 `${PLUGIN_DATA}/rename_rules.json`，严禁提交至 Git 仓库。

---

## 4. Windows 专项防坑清单

| 坑点 | 强制规避方式 |
| :--- | :--- |
| **PowerShell 5.1 语法差异** | 禁止使用 `&&` / `||` 链接命令；统一用 `;` 并检查 `$LASTEXITCODE`。 |
| **ExecutionPolicy 阻断 `npm.ps1`** | 脚本与文档统一优先使用 `node ...` 或 `npm.cmd ...`。 |
| **Git Hook CRLF 损坏** | `.gitattributes` 锁定 `.githooks/* text eol=lf`；`setup-git-hooks.mjs` 强制清除 `\r` 字节。 |
| **PowerShell 5.1 HTTP 中文乱码** | 所有调用 `ConversationService` 的生产代码一律走 Node 22 原生 `fetch()` UTF-8，禁止用 PS 5.1 `Invoke-RestMethod` 写中文标题。 |
| **Hook Windows 执行器** | `hooks.json` 命令由 `cmd /c` 在插件根目录执行，命令统一用相对路径（如 `node dist/hooks/stop.js`）。 |
| **CSRF 头名称混用** | `ConversationService` 必须带 `Connect-Protocol-Version: 1` + `x-antigravity-csrf-token`；`RefreshMcpServers` 带 `x-codeium-csrf-token`。 |
| **Windows 提交引号转义** | 统一使用 `git commit -F <msg-file>` 提交，严禁 `--no-verify`。 |

---

## 5. Agent-Native Commit 协议

完整规约见根目录 [AGENTS.md](../AGENTS.md) 与 [.gitmessage](../.gitmessage)，并由 `.githooks/commit-msg` 自动强校验：
- 英文精炼头行：`<type>(<scope>)[!]: <subject>`（≤72 字符，小写开头，无句号）；
- 11 个规范 Scope：`rules`, `extract`, `index`, `sync`, `ai`, `hooks`, `mcp`, `ui`, `plugin`, `tooling`, `multi`；
- 正文必以 `Why:` 开头；末尾 Trailer 段必含 `Verify:`，Tier 2 提交必含至少 1 条带 `[kebab-key]` 的 `Decision:` / `Rejected:` / `Invariant:` / `Supersedes:`；
- 严禁写入 `Model:`、`Assisted-by:`、`Generated-by:` 噪音 Trailer。
