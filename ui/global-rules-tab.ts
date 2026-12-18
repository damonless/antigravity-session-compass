import type { GlobalTabContext } from './global-view.js';
import {
  BootstrapState,
  MultiRepoRule,
  RenameRulesConfig,
  SandboxPreviewResult,
  SandboxPreviewRow,
  escapeHtml,
} from './types.js';

export interface RulesTabController {
  render(state: BootstrapState, container?: HTMLElement): string;
  handleInput(el: HTMLElement, container: HTMLElement, state: BootstrapState): boolean;
  handleChange(el: HTMLElement, container: HTMLElement, state: BootstrapState): boolean;
  handleClick(act: string, btn: HTMLElement, state: BootstrapState): boolean;
}

function sandboxBadgeText(row: SandboxPreviewRow): string {
  if (row.preservedExisting) return '已保留原标';
  if (row.isLowValue) return '低值跳过';
  if (row.matchedRuleId || row.changed) return '命中规则';
  return '未变化';
}

function sandboxBadgeClass(row: SandboxPreviewRow): string {
  if (row.preservedExisting) return 'sc-pill sc-pill-ok';
  if (row.isLowValue) return 'sc-pill sc-pill-warn';
  if (row.matchedRuleId || row.changed) return 'sc-pill';
  return 'sc-pill';
}

export function createRulesTabController(ctx: GlobalTabContext): RulesTabController {
  let draftRules: RenameRulesConfig | null = null;
  let draftRulesJson = '';
  let lastBaselineJson = '';
  let jsonError: string | null = null;
  let detailsOpen = false;
  let confirmImportOpen = false;
  let pendingDeleteIdx: number | null = null;
  let sandboxResult: SandboxPreviewResult | null = null;
  let savingRules = false;
  let runningSandbox = false;
  let importingRules = false;

  function ensureDraft(state: BootstrapState): RenameRulesConfig {
    const serverJson = JSON.stringify(state.rules);
    if (!draftRules) {
      draftRules = structuredClone(state.rules);
      draftRulesJson = JSON.stringify(draftRules, null, 2);
      lastBaselineJson = serverJson;
    } else if (serverJson !== lastBaselineJson && !isDirty(state)) {
      draftRules = structuredClone(state.rules);
      draftRulesJson = JSON.stringify(draftRules, null, 2);
      lastBaselineJson = serverJson;
      jsonError = null;
    } else {
      lastBaselineJson = serverJson;
    }
    return draftRules;
  }

  function isDirty(state: BootstrapState): boolean {
    if (!draftRules) return false;
    if (jsonError !== null) return true;
    return JSON.stringify(draftRules) !== JSON.stringify(state.rules);
  }

  function syncJsonFromDraft(): void {
    if (!draftRules) return;
    draftRulesJson = JSON.stringify(draftRules, null, 2);
    jsonError = null;
  }

  function updateDirtySlotInPlace(container: HTMLElement, state: BootstrapState): void {
    const slot = container.querySelector<HTMLElement>('[data-role="dirty-badge-slot"]');
    if (slot) {
      slot.innerHTML = isDirty(state) ? '<span class="sc-dirty-badge">未保存修改</span>' : '';
    }
    const jsonArea = container.querySelector<HTMLTextAreaElement>('[data-grole="rules-json"]');
    if (jsonArea && document.activeElement !== jsonArea) {
      jsonArea.value = draftRulesJson;
    }
    const errHint = container.querySelector<HTMLElement>('[data-role="json-error-hint"]');
    if (errHint) {
      errHint.textContent = jsonError ? `JSON 格式有误: ${jsonError}` : '';
    }
  }

  function renderMultiRepoRule(mr: MultiRepoRule, idx: number): string {
    const label = mr.displayName || mr.id || `规则 #${idx + 1}`;
    const askDel = pendingDeleteIdx === idx;
    return `<div class="sc-card" style="padding:6px;">
      <div class="sc-row">
        <input class="sc-input" data-grole="mr-id" data-idx="${idx}" value="${escapeHtml(mr.id)}" placeholder="规则 ID" />
        <input class="sc-input" data-grole="mr-name" data-idx="${idx}" value="${escapeHtml(mr.displayName)}" placeholder="显示名称" />
        <button type="button" class="sc-btn sc-btn-xs" data-gact="request-del-repo-rule" data-idx="${idx}" ${askDel ? 'disabled' : ''}>删</button>
      </div>
      <input class="sc-input" data-grole="mr-models" data-idx="${idx}" value="${escapeHtml(mr.modelMatchers.join(', '))}" placeholder="模型匹配关键词（逗号分隔）" />
      <input class="sc-input" data-grole="mr-branches" data-idx="${idx}" value="${escapeHtml(mr.branchRegexes.join(', '))}" placeholder="分支正则（逗号分隔）" />
      ${
        askDel
          ? `<div class="sc-confirm-bar">
              <span>确认删除规则「${escapeHtml(label)}」？</span>
              <div class="sc-row">
                <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-gact="confirm-del-repo-rule" data-idx="${idx}">确认删除</button>
                <button type="button" class="sc-btn sc-btn-xs" data-gact="cancel-del-repo-rule">取消</button>
              </div>
            </div>`
          : ''
      }
    </div>`;
  }

  function render(state: BootstrapState, container?: HTMLElement): string {
    const existingDetails = container?.querySelector<HTMLDetailsElement>('[data-grole="rules-details"]');
    if (existingDetails) detailsOpen = existingDetails.open;

    const r = ensureDraft(state);
    const dirty = isDirty(state);
    const busy = savingRules || runningSandbox || importingRules;
    const aliasText = Object.entries(r.projectAliases ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');

    const sandboxHtml = sandboxResult
      ? `<div class="sc-panel">
          <div style="margin-bottom:6px;"><strong>沙盒试跑结果（共 ${sandboxResult.total} 条，命中变更 ${sandboxResult.changedCount} 条 · 零写盘）</strong></div>
          <table class="sc-table"><thead><tr><th>项目</th><th>旧标题</th><th>建议新标题</th><th>状态</th></tr></thead><tbody>
            ${sandboxResult.rows
              .map(
                (row) => `<tr>
                  <td>${escapeHtml(row.projectName || '-')}</td>
                  <td>${escapeHtml(row.currentTitle ?? '(空)')}</td>
                  <td><strong>${escapeHtml(row.suggestedTitle ?? '(不变)')}</strong></td>
                  <td><span class="${sandboxBadgeClass(row)}" ${row.matchedRuleId ? `title="${escapeHtml(row.matchedRuleId)}"` : ''}>${escapeHtml(sandboxBadgeText(row))}</span></td>
                </tr>`
              )
              .join('')}
          </tbody></table>
        </div>`
      : '';

    return `<div class="sc-toolbar">
        <button type="button" class="sc-btn sc-btn-primary" data-gact="save-rules" ${busy ? 'disabled' : ''}>${savingRules ? '保存中...' : '保存规则'}</button>
        <span data-role="dirty-badge-slot">${dirty ? '<span class="sc-dirty-badge">未保存修改</span>' : ''}</span>
        <button type="button" class="sc-btn" data-gact="run-sandbox" ${busy ? 'disabled' : ''}>${runningSandbox ? '试跑中...' : '试跑规则'}</button>
        ${
          state.legacyRulesAvailable
            ? `<button type="button" class="sc-btn" data-gact="request-import-legacy" ${busy ? 'disabled' : ''}>导入旧版规则</button>`
            : ''
        }
      </div>
      ${
        confirmImportOpen && state.legacyRulesAvailable
          ? `<div class="sc-confirm-bar">
              <span>确认导入旧版规则并覆盖当前配置？</span>
              <div class="sc-row">
                <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-gact="confirm-import-legacy" ${importingRules ? 'disabled' : ''}>确认导入</button>
                <button type="button" class="sc-btn sc-btn-xs" data-gact="cancel-import-legacy" ${importingRules ? 'disabled' : ''}>取消</button>
              </div>
            </div>`
          : ''
      }
      ${state.rulesWarning ? `<div class="sc-banner sc-banner-err"><span>${escapeHtml(state.rulesWarning)}</span></div>` : ''}
      <div class="sc-panel sc-form-grid">
        <div class="sc-field">
          <label>标题模板</label>
          <input class="sc-input" data-grole="rule-default-format" value="${escapeHtml(r.defaultFormat)}" />
        </div>
        <div class="sc-field">
          <label>全局开关</label>
          <div class="sc-row" style="gap:12px;padding-top:4px;flex-wrap:wrap;">
            <label><input type="checkbox" data-grole="rule-preserve" ${r.preserveExistingTag ? 'checked' : ''} /> 保留已有【标签】</label>
            <label><input type="checkbox" data-grole="rule-branch" ${r.includeGitBranch ? 'checked' : ''} /> 标题带分支名</label>
          </div>
        </div>
        <div class="sc-field">
          <label>项目别名（每行 仓名=简称）</label>
          <textarea class="sc-textarea" rows="5" data-grole="rule-aliases">${escapeHtml(aliasText)}</textarea>
        </div>
        <div class="sc-field">
          <label>多仓匹配规则 (${r.multiRepoRules.length}) <button type="button" class="sc-btn sc-btn-xs" data-gact="add-repo-rule">+ 新增</button></label>
          <div style="display:flex;flex-direction:column;gap:6px;max-height:210px;overflow:auto;">
            ${r.multiRepoRules.map((mr, i) => renderMultiRepoRule(mr, i)).join('') || '<div class="sc-muted">暂无多仓匹配规则</div>'}
          </div>
        </div>
      </div>
      <details class="sc-details" data-grole="rules-details" ${detailsOpen ? 'open' : ''}>
        <summary>高级：查看 / 编辑 JSON 配置</summary>
        <div class="sc-details-body">
          <textarea class="sc-textarea" rows="11" data-grole="rules-json">${escapeHtml(draftRulesJson)}</textarea>
          <div class="sc-muted" style="color:var(--sc-err);" data-role="json-error-hint">${jsonError ? escapeHtml(`JSON 格式有误: ${jsonError}`) : ''}</div>
        </div>
      </details>
      ${sandboxHtml}`;
  }

  function syncFormInputsInPlace(container: HTMLElement): void {
    if (!draftRules) return;
    const fmt = container.querySelector<HTMLInputElement>('[data-grole="rule-default-format"]');
    if (fmt && document.activeElement !== fmt) fmt.value = draftRules.defaultFormat ?? '';
    const preserve = container.querySelector<HTMLInputElement>('[data-grole="rule-preserve"]');
    if (preserve) preserve.checked = Boolean(draftRules.preserveExistingTag);
    const branch = container.querySelector<HTMLInputElement>('[data-grole="rule-branch"]');
    if (branch) branch.checked = Boolean(draftRules.includeGitBranch);
    const aliases = container.querySelector<HTMLTextAreaElement>('[data-grole="rule-aliases"]');
    if (aliases && document.activeElement !== aliases) {
      aliases.value = Object.entries(draftRules.projectAliases ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
    }
  }

  function handleInput(el: HTMLElement, container: HTMLElement, state: BootstrapState): boolean {
    const role = el.dataset.grole;
    const r = ensureDraft(state);
    if (role === 'rules-json') {
      draftRulesJson = (el as HTMLTextAreaElement).value;
      try {
        draftRules = JSON.parse(draftRulesJson) as RenameRulesConfig;
        jsonError = null;
        syncFormInputsInPlace(container);
      } catch (err) {
        jsonError = err instanceof Error ? err.message : String(err);
      }
      updateDirtySlotInPlace(container, state);
      return true;
    }
    if (role === 'rule-default-format') {
      r.defaultFormat = (el as HTMLInputElement).value;
      syncJsonFromDraft();
      updateDirtySlotInPlace(container, state);
      return true;
    }
    if (role === 'rule-aliases') {
      const next: Record<string, string> = {};
      for (const line of (el as HTMLTextAreaElement).value.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) next[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
      r.projectAliases = next;
      syncJsonFromDraft();
      updateDirtySlotInPlace(container, state);
      return true;
    }
    if (role?.startsWith('mr-')) {
      const mr = r.multiRepoRules[Number(el.dataset.idx)];
      if (!mr) return true;
      const val = (el as HTMLInputElement).value;
      const list = val.split(',').map((x) => x.trim()).filter(Boolean);
      if (role === 'mr-id') mr.id = val.trim();
      else if (role === 'mr-name') mr.displayName = val;
      else if (role === 'mr-models') mr.modelMatchers = list;
      else if (role === 'mr-branches') mr.branchRegexes = list;
      syncJsonFromDraft();
      updateDirtySlotInPlace(container, state);
      return true;
    }
    return false;
  }

  function handleChange(el: HTMLElement, container: HTMLElement, state: BootstrapState): boolean {
    const role = el.dataset.grole;
    const r = ensureDraft(state);
    if (role === 'rule-preserve') {
      r.preserveExistingTag = (el as HTMLInputElement).checked;
      syncJsonFromDraft();
      updateDirtySlotInPlace(container, state);
      return true;
    }
    if (role === 'rule-branch') {
      r.includeGitBranch = (el as HTMLInputElement).checked;
      syncJsonFromDraft();
      updateDirtySlotInPlace(container, state);
      return true;
    }
    if (role === 'rules-json' && !jsonError) {
      syncFormInputsInPlace(container);
      updateDirtySlotInPlace(container, state);
      return true;
    }
    return false;
  }

  function activeJsonForSubmit(state: BootstrapState): string {
    ensureDraft(state);
    if (jsonError) throw new Error(`JSON 格式有误: ${jsonError}`);
    const parsed = JSON.parse(draftRulesJson) as RenameRulesConfig;
    draftRules = parsed;
    return JSON.stringify(parsed, null, 2);
  }

  async function saveRules(state: BootstrapState): Promise<void> {
    if (savingRules) return;
    let jsonStr = '';
    try {
      jsonStr = activeJsonForSubmit(state);
    } catch (err) {
      ctx.bridge.notify(`保存失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
      return;
    }
    savingRules = true;
    ctx.requestRender();
    try {
      const res = await ctx.bridge.callTool<{ ok: boolean; rules: RenameRulesConfig }>(
        'compass_save_rules',
        { rulesJson: jsonStr }
      );
      draftRules = structuredClone(res.rules);
      draftRulesJson = JSON.stringify(res.rules, null, 2);
      lastBaselineJson = JSON.stringify(res.rules);
      jsonError = null;
      ctx.bridge.notify('命名规则已保存', 'ok');
      await ctx.bridge.refreshState();
    } catch (err) {
      ctx.bridge.notify(`保存规则失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      savingRules = false;
      ctx.requestRender();
    }
  }

  async function runSandbox(state: BootstrapState): Promise<void> {
    if (runningSandbox) return;
    let jsonStr = '';
    try {
      jsonStr = activeJsonForSubmit(state);
    } catch (err) {
      ctx.bridge.notify(`试跑失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
      return;
    }
    runningSandbox = true;
    ctx.requestRender();
    try {
      sandboxResult = await ctx.bridge.callTool<SandboxPreviewResult>('compass_sandbox_preview', {
        rulesJson: jsonStr,
        limit: 20,
      });
    } catch (err) {
      ctx.bridge.notify(`沙盒试跑失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      runningSandbox = false;
      ctx.requestRender();
    }
  }

  async function importLegacyRules(): Promise<void> {
    if (importingRules) return;
    importingRules = true;
    confirmImportOpen = false;
    ctx.requestRender();
    try {
      const res = await ctx.bridge.callTool<{ ok: boolean; rules: RenameRulesConfig }>(
        'compass_import_rules',
        {}
      );
      draftRules = structuredClone(res.rules);
      draftRulesJson = JSON.stringify(res.rules, null, 2);
      lastBaselineJson = JSON.stringify(res.rules);
      jsonError = null;
      ctx.bridge.notify('已导入旧版规则', 'ok');
      await ctx.bridge.refreshState();
    } catch (err) {
      ctx.bridge.notify(`导入旧版规则失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      importingRules = false;
      ctx.requestRender();
    }
  }

  function handleClick(act: string, btn: HTMLElement, state: BootstrapState): boolean {
    const r = ensureDraft(state);
    if (act === 'add-repo-rule') {
      r.multiRepoRules.push({ id: `rule-${Date.now()}`, displayName: '新规则', modelMatchers: [], branchRegexes: [] });
      pendingDeleteIdx = null;
      syncJsonFromDraft();
      ctx.requestRender();
      return true;
    }
    if (act === 'request-del-repo-rule') {
      pendingDeleteIdx = Number(btn.dataset.idx);
      ctx.requestRender();
      return true;
    }
    if (act === 'cancel-del-repo-rule') {
      pendingDeleteIdx = null;
      ctx.requestRender();
      return true;
    }
    if (act === 'confirm-del-repo-rule') {
      const idx = Number(btn.dataset.idx);
      const removed = r.multiRepoRules[idx];
      if (removed) {
        const snapshot = structuredClone(removed);
        const label = snapshot.displayName || snapshot.id || `规则 #${idx + 1}`;
        r.multiRepoRules.splice(idx, 1);
        pendingDeleteIdx = null;
        syncJsonFromDraft();
        ctx.requestRender();
        ctx.bridge.notify(`已删除规则「${label}」`, 'ok', {
          undoLabel: '撤销',
          onUndo: () => {
            const cur = ensureDraft(ctx.getState() ?? state);
            const insertAt = Math.min(idx, cur.multiRepoRules.length);
            cur.multiRepoRules.splice(insertAt, 0, snapshot);
            syncJsonFromDraft();
            ctx.requestRender();
          },
        });
      }
      return true;
    }
    if (act === 'save-rules') {
      void saveRules(state);
      return true;
    }
    if (act === 'run-sandbox') {
      void runSandbox(state);
      return true;
    }
    if (act === 'request-import-legacy') {
      confirmImportOpen = true;
      ctx.requestRender();
      return true;
    }
    if (act === 'cancel-import-legacy') {
      confirmImportOpen = false;
      ctx.requestRender();
      return true;
    }
    if (act === 'confirm-import-legacy') {
      void importLegacyRules();
      return true;
    }
    return false;
  }

  return { render, handleInput, handleChange, handleClick };
}
