# 04 — 工程规范与代码洁癖准则

> **目标**：零外部运行时依赖、单文件严格 `<= 600` 物理行、跨平台（Windows PS 5.1）安全且零隐私泄漏。

---

## 1. 技术栈与依赖纪律

| 维度 | 标准选型 | 禁止项 |
| :--- | :--- | :--- |
| **运行时** | Node `>= 22.5` ESM（`"type": "module"`）+ 原生 `fetch` / `node:sqlite` / `node:test` | **0 外部运行时依赖**；禁止重新引入 `esbuild`、MCP SDK、WebView UI 或重型库 |
| **语言与编译** | 严格 TypeScript（`strict: true`）编译至 `dist/`；`devDependencies` 仅保留 `typescript` 与 `@types/node` | 禁止 `any` 蔓延或关闭类型校验 |
| **运维脚本** | 零依赖 `.mjs` 脚本（`apply-sync.mjs`、`install-plugin.mjs` 等） | 禁止直接修改 `.pb`/`.pbtxt`/Antigravity 内部 SQLite |

---

## 2. 目录分层与 21 个生产文件门禁（`<= 600` 物理行）

`scripts/check-line-limits.mjs` 强制检查 `src/`（16）与 `scripts/`（5）共 **21** 个生产文件（`MAX_LINES = 600`）：

```text
antigravity-session-compass/
├── plugin.json / hooks.json                     # 插件清单与 PreInvocation + Stop 钩子
├── config/rename_rules.default.json             # 兼容旧版默认规则模板（includeGitBranch: false）
├── skills/session-compass/SKILL.md              # 按需加载的无界面 CLI 运维技能
├── assets/logo.svg                              # 插件图标
├── scripts/                                     # 5 个脚本
│   ├── apply-sync.mjs                           # Case B 唯一远端写回与运维 CLI
│   ├── install-plugin.mjs                       # 零依赖独立安装/校验/卸载（os.tmpdir 暂存）
│   ├── check-line-limits.mjs                    # <=600 行物理门禁
│   ├── setup-git-hooks.mjs                      # Git Hooks 与 LF 安装脚本
│   └── validate-commit-msg.mjs                  # Commit 规约守卫
├── src/                                         # 16 个模块
│   ├── rules/                                   # branch-guard, rules-loader, title-normalizer, title-synthesizer, preference-learner, types
│   ├── extract/                                 # transcript-extractor, project-registry, cold-bootstrap
│   ├── index/                                   # schema, store, types
│   ├── ai/                                      # inline-prompt
│   ├── sync/                                    # conversation-client, sync-executor
│   └── hooks/                                   # stop-handler（统一处理 PreInvocation 与 Stop）
├── test/                                        # 8 份 node:test 测试套件
└── docs/                                        # 7 类工程文档、ADR、PLAN 与发布说明
```

---

## 3. 编码与隐私纪律

1. **文件命名**：统一 `kebab-case`；类型 `PascalCase`，函数/变量 `camelCase`，常量 `UPPER_SNAKE_CASE`。
2. **单一职责**：动态学习入 WAL `index.db`，静态固定别名存于只读 `preferences.json`，严禁多进程并发自动改写 JSON 文件。
3. **隐私铁律**：私有 `preferences.json`、`rename_rules.json` 与 `index.db` 仅存 `${PLUGIN_DATA}`（回退 `~/.gemini/plugin-data/session-compass`），严禁提交 Git。

---

## 4. Windows PowerShell 5.1 专项防坑清单

| 坑点 | 强制规避方式 |
| :--- | :--- |
| **PS 5.1 语法差异** | 禁止 `&&` / `||`；统一使用 `;` 并检查 `$LASTEXITCODE`。 |
| **ExecutionPolicy 阻断 `npm.ps1`** | 统一使用 `node ...` 或 `npm.cmd ...`。 |
| **单双引号与 `$` 展开** | `[TitleSync]` 强制单引号 `--title '【前缀】正文'` 且禁含 `'"$\`;|&\`；`apply-sync.mjs` 贪婪拼回 `--title` 参数；`normalizeFinalTitle` 剥离控制与危险字符。 |
| **禁止 LLM 心算 Base64** | `--meta-b64` 仅保留给脚本/测试，不对模型提示使用。 |
| **HTTP 中文乱码** | `ConversationService` 统一走 Node 22 原生 `fetch()` UTF-8，禁用 PS 5.1 `Invoke-RestMethod` 写中文标题。 |
| **热升级文件锁定** | `install-plugin.mjs` 在 `os.tmpdir()` 暂存/备份；遇 `EBUSY`/`EPERM`/`EACCES`/`EXDEV` 回退原地热覆盖。 |
| **Commit 引号转义** | 统一使用 `git commit -F <msg-file>`，严禁 `--no-verify`。 |

---

## 5. Agent-Native Commit 协议

完整规约见 [AGENTS.md](../AGENTS.md) 与 [.gitmessage](../.gitmessage)，由 `.githooks/commit-msg` 强校验（保留 `mcp`/`ui` 于允许 Scope 列表以兼容历史与删除提交）。
