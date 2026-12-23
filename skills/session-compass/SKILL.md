---
name: session-compass
description: >-
  Manage Antigravity Session Compass v2.0 headless auto-renaming via CLI: inspect learned workspace prefixes and recent renames, roll back auto-renames from snapshots, preview or repair unlocked legacy titles, or pin a workspace prefix alias. Use only when the user explicitly asks to check, roll back, repair, or configure session auto-naming.
---

# Session Compass（无界面 CLI 运维技能）

日常会话命名由 `PreInvocation(0)` 与被动 `Stop` Hook 全自动完成，无需调用本技能。仅当用户明确要求**查看状态、回滚改名、修复旧烂标题或固定项目前缀**时，通过 `run_command` 调用插件脚本：

- 脚本路径（Windows 安装目录）：`C:/Users/Administrator/.gemini/config/plugins/session-compass/scripts/apply-sync.mjs`
- 数据目录（`${PLUGIN_DATA}`）：`C:/Users/Administrator/.gemini/antigravity/plugin_data/session-compass`

## 常用命令

1. **查看学习状态、前缀映射与最近快照**（无需远端凭据）：
   ```powershell
   node "<SCRIPT>" --data-dir "<DATA_DIR>" --status
   ```
2. **回滚最近一次改名（或指定快照 ID）**：
   ```powershell
   node "<SCRIPT>" --data-dir "<DATA_DIR>" --rollback last
   ```
3. **预览并修复历史未锁定的旧版烂标题**（先 `--dry-run`，确认后再实盘执行；自动创建可回滚快照且绝不碰手改标题）：
   ```powershell
   node "<SCRIPT>" --data-dir "<DATA_DIR>" --repair-legacy --dry-run
   node "<SCRIPT>" --data-dir "<DATA_DIR>" --repair-legacy
   ```
4. **固定某工作区的 `【前缀】` 简称**（写入只读 `preferences.json`，最高优先级）：
   ```powershell
   node "<SCRIPT>" --data-dir "<DATA_DIR>" --set-alias "<workspace>=<tag>"
   ```
5. **排空待补写的离线兜底任务**：
   ```powershell
   node "<SCRIPT>" --data-dir "<DATA_DIR>" --drain
   ```

## 安全边界
- 严禁直接读写 Antigravity `.pb`、`.pbtxt` 或内部 SQLite 数据库。
- 严禁传入含英文单引号、双引号或 `$`、`;`、`|`、`&`、`\` 的 `--title` 参数。
