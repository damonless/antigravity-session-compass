# 04 — 工程规范与代码洁癖准则

> **目标**：严控单文件规模（`<= 600` 物理行）、杜绝隐式副作用、防跨平台故障与隐私泄漏。

---

## 1. 技术栈选型与依赖纪律

| 维度 | 标准选型 | 禁止项 |
| :--- | :--- | :--- |
| **运行时** | Node `>= 22.5` ESM（`"type": "module"`）+ 原生 `fetch` / `node:sqlite` / `node:test` | 禁止引入 `better-sqlite3`、`axios`、`lodash` 等可由内置库替代的依赖 |
| **语言与编译** | 严格 TypeScript（`strict: true`）编译至 `dist/`；治理与安装脚本保持零重依赖 `.mjs` | 禁止 `any` 蔓延或关闭类型校验 |
| **MCP 与 UI** | 运行时依赖仅限 `@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps` 与 `zod`（工具 Schema 校验）；UI 由 `esbuild` 打包为单个 `< 1 MiB` HTML | 禁止引入重型 UI 组件库或触发外部 CDN 请求 |

---

## 2. 目录分层与 34 个生产文件门禁（`<= 600` 物理行）

`scripts/check-line-limits.mjs` 强制检查 `src/`（19）、`scripts/`（6）、`ui/`（9）共 **34** 个文件（`MAX_LINES = 600`）：

```text
antigravity-session-compass/
├── plugin.json / mcp_config.json / hooks.json   # 插件清单、MCP 配置、PreInvocation + Stop 钩子
├── config/rename_rules.default.json             # 脱敏默认 v2 规则模板（includeGitBranch: false）
├── schemas/stage2-refine.schema.json            # Stage 2B agy -p 输出 JSON Schema
├── scripts/                                     # 6 个脚本
│   ├── apply-sync.mjs                           # Case B 唯一远端写回入口
│   ├── build-ui.mjs                             # 单文件 UI 打包脚本
│   ├── install-plugin.mjs                       # 零 node_modules 独立安装/校验/卸载（os.tmpdir 暂存）
│   ├── check-line-limits.mjs                    # <=600 行物理门禁
│   ├── setup-git-hooks.mjs                      # Git Hooks 与 LF 安装脚本
│   └── validate-commit-msg.mjs                  # Commit 规约守卫
├── src/                                         # 19 个模块
│   ├── rules/                                   # rules-loader, branch-guard, title-normalizer, title-synthesizer, types
│   ├── extract/                                 # transcript-extractor, project-registry, cold-bootstrap
│   ├── index/                                   # schema, store, types
│   ├── sync/                                    # conversation-client, sync-executor
│   ├── ai/                                      # agy-refiner, stage2-prompt
│   ├── hooks/                                   # stop-handler（统一处理 PreInvocation 与 Stop）
│   └── mcp/                                     # server, tools-registry, compass-service
├── ui/                                          # 9 个前端源码
│   ├── index.html / styles.css / main.ts / types.ts
│   ├── aux-view.ts / global-view.ts
│   └── global-batch-tab.ts / global-rules-tab.ts / global-snapshots-tab.ts
├── test/                                        # 按 Scope 对齐的 9 份 node:test 套件
└── docs/                                        # 7 类工程文档与发布说明
```

---

## 3. 命名与编码纪律

1. **文件命名**：统一 `kebab-case`。
2. **符号命名**：类型/接口 `PascalCase`，函数/变量 `camelCase`，常量 `UPPER_SNAKE_CASE`。
3. **单一职责与原位扩展**：纯函数与 IO 分层，扩展逻辑优先原位最小改动，拒绝冗余布尔标志或过度防御。
4. **注释纪律**：仅说明边界原因与不变量，不复述代码动作。
5. **隐私铁律**：私有 `rename_rules.json` 仅存 `${PLUGIN_DATA}`（回退 `~/.gemini/plugin-data/session-compass`），严禁提交 Git。

---

## 4. Windows 专项防坑清单

| 坑点 | 强制规避方式 |
| :--- | :--- |
| **PowerShell 5.1 语法差异** | 禁止 `&&` / `||`；统一使用 `;` 并检查 `$LASTEXITCODE`。 |
| **ExecutionPolicy 阻断 `npm.ps1`** | 统一使用 `node ...` 或 `npm.cmd ...`。 |
| **Git Hook CRLF 损坏** | `.gitattributes` 锁定 `.githooks/* text eol=lf`；`setup-git-hooks.mjs` 清除 `\r`。 |
| **HTTP 中文乱码** | `ConversationService` 统一走 Node 22 原生 `fetch()` UTF-8，禁用 PS 5.1 `Invoke-RestMethod` 写中文标题。 |
| **Hook 注册与相对路径** | `hooks.json` 的 `PreInvocation` 与 `Stop` 均运行 `node --no-warnings dist/hooks/stop-handler.js`。 |
| **无头 `agy` `.cmd`/`.bat` shim** | `agy-refiner.ts` 通过 `resolveWindowsExecutable` 配合 `shell: false` 启动。 |
| **PowerShell 引号与 `$` 转义** | `apply-sync.mjs` 支持 `--meta-b64` / `--meta-file` 安全传入标题与结论。 |
| **热升级文件锁定** | `install-plugin.mjs` 在 `os.tmpdir()` 暂存/备份；遇 `EBUSY`/`EPERM`/`EACCES`/`EXDEV` 回退原地热覆盖。 |
| **CSRF 头区分** | `ConversationService` 用 `x-antigravity-csrf-token`；`RefreshMcpServers` 用 `x-codeium-csrf-token`。 |
| **Commit 引号转义** | 统一使用 `git commit -F <msg-file>`，严禁 `--no-verify`。 |

---

## 5. Agent-Native Commit 协议

完整规约见 [AGENTS.md](../AGENTS.md) 与 [.gitmessage](../.gitmessage)，由 `.githooks/commit-msg` 强校验：
- 英文头行：`<type>(<scope>)[!]: <subject>`（`<= 72` 字符，小写开头，无句号）；
- 11 个规范 Scope：`rules`, `extract`, `index`, `sync`, `ai`, `hooks`, `mcp`, `ui`, `plugin`, `tooling`, `multi`；
- 正文以 `Why:` 开头；末尾 Trailer 必含 `Verify:`，Tier 2 必含 `Decision:` / `Rejected:` / `Invariant:` / `Supersedes:` 之一（带 `[kebab-key]`）；严禁 `Model:` 等噪音 Trailer。
