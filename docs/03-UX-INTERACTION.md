# 03 — 用户交互与界面设计规范 (UX)

> **设计原则**：零出窗、趁热 1 秒点击分流、不打断主对话流、自适应宿主明暗主题。

---

## 1. 宿主承载面策略

Antigravity 2.0 的 MCP Apps 不支持桌面悬浮窗，本产品通过**同一份单文件 HTML (`ui://compass/app.html`)** 自适应双承载面，覆盖高频与低频两类场景：

| 承载面 | 入口与触发 | 检测条件 | 定位与核心交互 |
| :--- | :--- | :--- | :--- |
| **`aux_pane`（侧栏模式）** | 右侧栏 `+` 菜单、`Ctrl+Shift+B` 快捷键；建议右键 **Pin Tab** 钉住；5 帧 LRU 常驻零冷启动 | `app.getHostCapabilities()?.message` 存在 | **趁热 1 秒热区**：刚结束对话的快改标题 + 备选芯片 + 置顶/标星/归档/锁定 + 1 句人话结论 + 顶部快搜。 |
| **`global`（全页模式）** | 左侧边栏 **Plugins → Session Compass** | 无 `message` 能力 | **总控工作台**：FTS5 全维检索引擎 + 三步批量改名/AI 润色 + 双模规则沙盒 + 15 份快照逐条回滚。 |

---

## 2. `aux_pane` 精简模式交互流（趁热 1 秒）

```mermaid
flowchart LR
  D["对话结束"] --> P["右侧 Pin Tab 实时刷新当前/最近 3 条"]
  P --> C1["点选备选标题芯片 / 行内微调"]
  P --> C2["点 📌置顶 / ⭐标星 / 📦归档 / 🔒锁定"]
  P --> C3["可选填 1 句人话结论 (回车即存本地 FTS5)"]
  C1 --> W["app.sendMessage 触发 1 行 apply-sync.mjs 落盘"]
  C2 --> W
```

1. **只点不打字优先**：每条会话右侧固定展示 3 枚自动生成的备选标题芯片（如 `【项目·分支】动作 对象`）与 4 个状态图标（`📌` / `⭐` / `📦` / `🔒`）。
2. **瞬时存本地**：输入“1 句人话结论”或切换草稿时，**每 300ms 防抖或失焦立即调用 `app.callServerTool("compass_save_local_meta")`** 存入 `${PLUGIN_DATA}/index.db`（因宿主关闭 iframe 不发 `ui/resource-teardown`，严禁仅存前端内存）。
3. **顶部 Omnibox 快搜**：输入任意词（文件名、分支、单号、结论）即时过滤列表；每条结果提供两个无死角跳转辅助：
   - **复制精确标题**：一键复制到剪贴板，按 `Ctrl+K` 粘贴即可排第 1 直达；
   - **置顶到侧栏顶部**：点击 `📌` 直接让该会话浮到左侧栏最上方。

---

## 3. `global` 全页工作台交互流（4 大标签页）

1. **Tab 1 — 全维检索与历史总览**
   - 顶栏支持按 **项目 / 状态（活态 vs 已归档 vs 低值待清理）/ 锁定状态 / 时间** 筛选，配合 FTS5 跨字段搜索框；
   - 卡片直接高亮命中的 **改动文件列表、Git 分支、单号、Tags 与 1 句人话结论**。
2. **Tab 2 — 三步批量改名与 AI 润色**
   - **Step 1 筛选**：默认勾选“未锁定 + 空闲 + 非低值”会话，运行中会话自动置灰保护；
   - **Step 2 左表右检微调**：左侧批量勾选与状态预览，右侧检查器查看清洗后首问、提取的分支/文件线索，支持一键调用 `agy -p` 批量生成精修建议；
   - **Step 3 入队落盘**：`global` 视图无 `sendMessage` 能力，点击“应用选中”将批次写入 `pending_jobs` 并提示“切到任意对话侧栏一键同步 / 下一轮对话自动排空”。
3. **Tab 3 — 规则编辑器与沙盒试跑**
   - 支持 **可视化表单**（`defaultFormat`、`preserveExistingTag`、`includeGitBranch`、`projectAliases`、`multiRepoRules`）与 **JSON 源码** 双向切换；
   - 一键导入旧版 `~/.gemini/companion-vault/rename_rules.json`；
   - **沙盒试跑**：不写盘直接用当前编辑中的规则对最近 20 条真实本地会话生成“旧标题 → 建议新标题 + 命中规则原因”对照表。
4. **Tab 4 — 快照历史与精准回滚**
   - 展示最近 15 份改名批次快照（时间、影响条数、操作来源）；
   - 展开批次可逐条勾选“恢复原标题”，入队后由 `apply-sync.mjs` 安全还原。

---

## 4. 视觉与宿主集成契约

- **主题同步**：启动后立即执行 `applyDocumentTheme` 与 `applyHostStyleVariables`，并订阅 `app.onhostcontextchanged`，仅使用宿主变量（`--color-background-*`, `--color-text-*`, `--color-border-*`, `--font-sans`）+ 完整 fallback 值。
- **底部防遮挡**：`aux_pane` entrypoint 配置 `"hideFloatingComposer": true`，避免宿主底部悬浮输入框遮挡工具栏。
- **零外部请求**：HTML 单文件打包内联全部 JS/CSS（`< 1 MiB`），严格遵循默认 `default-src 'none'` CSP。
