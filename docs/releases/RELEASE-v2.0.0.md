# Release v2.0.0 — Antigravity Session Compass（去 UI 极简无感版）

- **Version**: `v2.0.0`
- **Release Date**: `2026-12-23`
- **Upgrade From**: `v1.1.0`
- **Target Runtime**: `Node >= 22.5` (ESM) + `Antigravity 2.0`
- **Runtime Dependencies**: **0**（纯 Node 22 原生 API + 内置 `node:sqlite`）
- **Bundle Size**: **`137.3 KiB`**（`140,600 B`，较 `v1.1.0` `1,091.9 KiB` 减重 **87.4%**）

---

## 1. 破坏性精简（Breaking Changes）

- **彻底移除 WebView UI 与常驻 MCP Server**：删除 `ui/**`（9 文件）、`src/mcp/**`（3 文件）、`mcp_config.json`、`scripts/build-ui.mjs`、`schemas/stage2-refine.schema.json`、`src/ai/agy-refiner.ts`、`src/ai/stage2-prompt.ts` 及对应旧测试（共删 17 个文件），清空 `@modelcontextprotocol/sdk`、`@modelcontextprotocol/ext-apps`、`zod` 与 `esbuild`。
- **低频管理迁移至对话 Skill + CLI**：内置按需加载的 `skills/session-compass/SKILL.md`，支持口头触发 `--status`、`--rollback last`、`--repair-legacy` 与 `--set-alias`。
- **数据库平滑瘦身**：首次打开自动移除已废弃的 `sessions_fts` 虚拟表，保留全部历史会话与快照，并将 `stage` 平滑迁移至 `rev`。

---

## 2. 核心升级

1. **废除 Stage 1 粗暴正则覆盖，首轮即精准命名**：`PreInvocation(0)` 注入 3 行（`~85 tokens`）`[TitleSync]` 契约，优先与末批工具并行捎带 `apply-sync.mjs`，单轮会话当轮即获高质量标题，0% 回复折叠。
2. **`M2-Guarded` 连续多轮演进**：第 2 轮（`rev = 1`）零冷却纠偏；第 3 轮起（`rev >= 2`）间隔 `>= 2` 轮（或显式切题词）注入“默认勿调用”条件指令；同前缀 Bigram 相似度 `> 0.75` 自动静默防闪烁。
3. **6 条命名审美护栏与清洗修复**：修复 `@[...]` 后前导空白导致 `/ceo-team-orchestrator` 等多连写斜杠命令泄漏；剥除 `Dev_xx分支。` 与口语铺垫；禁用 `实现/修复/排查/调研/设计/关于` 机械前置动词；修复 `Personal Cognitive OS → PCOS`、`feishu-agy-copilot → feishu`、`Inverter(archive) → Inverter`；自动去除前缀回声（如 `【3KU】3KU板卡... → 【3KU】板卡...`）；拦截行号/封装/文档伪单号；总视觉宽收紧至 `<= 40`。
4. **手改即教学（隐式偏好自学习）**：严格分离 `remote.annotations.title` 与 `remote.state.summary`；冷启动从存量手工标题收割范例入 `learned_exemplars`（5 道防毒门禁 + 词法同源分层路由），未来每次侧栏手改自动锁定并反哺 `Top-3` Few-Shot。
5. **被动 `Stop` 三级兜底与 404 熔断**：兼容 Plan Mode `TERMINAL_STEP_TYPE`，首轮漏跑入队 `stop-fallback` 由后续 `--drain` 按 `remote.state.summary > planH1 > firstPrompt` 补齐；`SIDE_QUESTION` HTTP 404 永久置 `ephemeral=1` 静默熔断（`failed=0`）。
6. **PS 5.1 安全传参**：契约强制单引号安全字符集并禁用心算 Base64，CLI 贪婪拼回 `--title` 参数并在入口硬清洗危险字符。

---

## 3. 安装、校验、修复与回滚（Windows PowerShell）

```powershell
# 构建并独立安装（零 node_modules，自动运行 agy plugin validate --strict）
npm.cmd run build
npm.cmd run plugin:install

# 查看学习状态与前缀映射（无需 LS 凭据）
node "$HOME/.gemini/config/plugins/session-compass/scripts/apply-sync.mjs" --data-dir "$HOME/.gemini/antigravity/plugin_data/session-compass" --status

# 安全预览并修复历史未锁定旧态/烂标题（绝不覆写手改标题，自动创建回滚快照）
node "$HOME/.gemini/config/plugins/session-compass/scripts/apply-sync.mjs" --data-dir "$HOME/.gemini/antigravity/plugin_data/session-compass" --repair-legacy --dry-run
node "$HOME/.gemini/config/plugins/session-compass/scripts/apply-sync.mjs" --data-dir "$HOME/.gemini/antigravity/plugin_data/session-compass" --repair-legacy

# 回滚至最近一次快照 / 回滚插件版本至 v1.1.0
node "$HOME/.gemini/config/plugins/session-compass/scripts/apply-sync.mjs" --data-dir "$HOME/.gemini/antigravity/plugin_data/session-compass" --rollback last
# 或 git checkout v1.1.0; npm.cmd run build; npm.cmd run plugin:install
```

---

## 4. 验证汇总

| 检查项 | 结果 |
| :--- | :--- |
| `npm.cmd run build` | 退出码 `0` |
| `node scripts/check-line-limits.mjs` | `21` 文件（`src/` 16 + `scripts/` 5），max `472 <= 600` 物理行 |
| `node --test "test/**/*.test.mjs"` | `41/41` 通过，`0` 失败、`0` 跳过（`2.94 s`） |
| `node scripts/install-plugin.mjs --validate` | `137.3 KiB`，0 `node_modules`，`agy plugin validate --strict` 0 告警 |
| 实盘 `--repair-legacy` | 0 误覆盖用户手改会话（自动锁定并收割入 `learned_exemplars`） |
