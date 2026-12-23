# PLAN-0002 — V2.0.0 去 UI 连续自动命名与偏好自学习实施计划

- **状态**：`Completed (v2.0.0 Released)`
- **基线版本**：`v1.1.0`（`ca446cf`）
- **目标版本**：`v2.0.0`
- **关联文档**：[01-PRD](../01-PRD.md) · [02-ARCHITECTURE](../02-ARCHITECTURE.md) · [ADR-0002](../adr/ADR-0002-zero-ui-continuous-naming-and-implicit-preference-learning.md) · [RELEASE-v2.0.0](../releases/RELEASE-v2.0.0.md)

---

## 阶段拆解与门禁结果

| 阶段 | 交付内容 | 退出门禁 |
| :--- | :--- | :--- |
| **P1：极简瘦身** | 删除 `ui/`（9）、`src/mcp/`（3）、`mcp_config.json`、`build-ui.mjs`、`schemas/`、`agy-refiner.ts`、`stage2-prompt.ts` 及 2 份废弃测试；清空 `package.json` 运行时依赖与 `esbuild` | 0 npm 依赖，`check-line-limits.mjs` 仅扫描 `src/` 与 `scripts/` |
| **P2：命名语言学与偏好学习** | 升级 `title-normalizer.ts` / `title-synthesizer.ts`；新建 `preference-learner.ts`（5 道防毒 + 词法同源分层路由 + 只读 `preferences.json`） | 覆盖全部历史翻车样本、`PCOS` 锁定、`Inverter(archive)` 动态路由单测全绿 |
| **P3：Schema 迁移与内联契约** | `schema.ts`/`store.ts` 删 `sessions_fts`、补 `rev`/`last_renamed_turn`/`pending_auto_title`/`remote_summary`/`ephemeral`、建 `learned_exemplars` 并一次性迁移收割；新建 `inline-prompt.ts` | v1.1.0 存量库无损迁移，3 行 `[TitleSync]` 契约单测全绿 |
| **P4：生命周期与 CLI 升级** | `stop-handler.ts` 实现 `M2-Guarded` 与兼容 Plan Mode 的被动 `Stop` 兜底；`sync-executor.ts`/`apply-sync.mjs` 实现列分离、404 熔断、Bigram 防闪烁、`--cid --drain` 联跑、`--status`/`--rollback last`/`--set-alias`/`--repair-legacy` | 集成测试与 Mock LS 全绿 |
| **P5：Skill、文档与实盘上线** | 新建 `skills/session-compass/SKILL.md`；精简 `install-plugin.mjs`；同步全部 7 类文档；安装 `v2.0.0` 并实盘运行 `--repair-legacy` | `tsc` 0 错误、`21` 文件 max `472<=600` 行、`41/41` 测试通过、`agy plugin validate --strict` 0 告警、实盘 0 误覆盖 |
