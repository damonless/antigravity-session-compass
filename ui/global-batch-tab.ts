import type { GlobalTabContext } from './global-view.js';
import {
  AiPolishItemResult,
  BootstrapState,
  EnrichedSession,
  escapeHtml,
  escapeSelector,
  renderSyncDot,
  truncateText,
} from './types.js';

export interface BatchTabController {
  render(state: BootstrapState): string;
  handleInput(el: HTMLElement, container: HTMLElement): boolean;
  handleChange(el: HTMLElement): boolean;
  handleClick(act: string, cid: string, btn: HTMLElement, rawTarget: HTMLElement, state: BootstrapState): boolean;
}

export function createBatchTabController(ctx: GlobalTabContext): BatchTabController {
  let selectedIds = new Set<string>();
  let inspectedId = '';
  let confirmApplyOpen = false;
  let aiPolishing = false;
  let applyingBatch = false;
  const proposedTitles = new Map<string, string>();
  const aiPolishedIds = new Set<string>();

  const proposedFor = (s: EnrichedSession): string =>
    proposedTitles.get(s.conversationId) ?? s.candidates?.[0] ?? s.liveTitle ?? '';

  function visibleList(state: BootstrapState): EnrichedSession[] {
    return state.sessions.slice(0, 80);
  }

  function updateToolbarInPlace(container: HTMLElement): void {
    const aiBtn = container.querySelector<HTMLButtonElement>('[data-batch-btn="ai-polish"]');
    const applyBtn = container.querySelector<HTMLButtonElement>('[data-batch-btn="apply"]');
    const count = selectedIds.size;
    if (aiBtn) {
      aiBtn.disabled = count === 0 || aiPolishing || applyingBatch;
    }
    if (applyBtn) {
      applyBtn.textContent = `应用新标题 (${count})`;
      applyBtn.disabled = count === 0 || applyingBatch || aiPolishing;
    }
  }

  function render(state: BootstrapState): string {
    const list = visibleList(state);
    if (!inspectedId && list[0]) inspectedId = list[0].conversationId;
    const active = list.find((s) => s.conversationId === inspectedId) ?? list[0];
    const chips = active ? (active.candidates ?? []).slice(0, 4) : [];
    const count = selectedIds.size;
    const toolbarDisabled = count === 0 || aiPolishing || applyingBatch;

    const confirmHtml =
      confirmApplyOpen && count > 0
        ? `<div class="sc-confirm-bar">
            <span>确认将所选 <strong>${count}</strong> 条会话更新为新标题？系统会自动保存快照以便随时撤销。</span>
            <div class="sc-row">
              <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-gact="confirm-batch-apply" ${applyingBatch ? 'disabled' : ''}>确认应用</button>
              <button type="button" class="sc-btn sc-btn-xs" data-gact="cancel-batch-apply" ${applyingBatch ? 'disabled' : ''}>取消</button>
            </div>
          </div>`
        : '';

    return `<div class="sc-toolbar">
        <button type="button" class="sc-btn" data-gact="smart-select" ${aiPolishing || applyingBatch ? 'disabled' : ''}>智能勾选（未锁·非低值）</button>
        <button type="button" class="sc-btn" data-gact="clear-select" ${count === 0 || aiPolishing || applyingBatch ? 'disabled' : ''}>全不选</button>
        <button type="button" class="sc-btn" data-gact="ai-polish" data-batch-btn="ai-polish" ${toolbarDisabled ? 'disabled' : ''}>${aiPolishing ? '润色中...' : 'AI 润色 (最多 20 条)'}</button>
        <button type="button" class="sc-btn sc-btn-primary" data-gact="request-batch-apply" data-batch-btn="apply" ${toolbarDisabled ? 'disabled' : ''}>应用新标题 (${count})</button>
      </div>
      ${confirmHtml}
      <div class="sc-split">
        <div class="sc-panel" style="max-height:66vh;overflow:auto;">
          <table class="sc-table"><thead><tr><th></th><th>当前标题</th><th>建议新标题</th><th>状态</th></tr></thead><tbody>
            ${list
              .map((s) => {
                const cid = escapeHtml(s.conversationId);
                const rowSel = active?.conversationId === s.conversationId ? 'selected' : '';
                const rowDim = s.locked || s.isLowValue ? 'dimmed' : '';
                return `<tr class="${rowSel} ${rowDim}" data-gact="inspect-row" data-cid="${cid}">
                  <td><input type="checkbox" data-grole="batch-check" data-role-check="batch" data-cid="${cid}" ${selectedIds.has(s.conversationId) ? 'checked' : ''} ${s.locked ? 'disabled' : ''} /></td>
                  <td>${escapeHtml(truncateText(s.liveTitle || '(未命名)', 34))}</td>
                  <td data-cell="proposed" data-cid="${cid}">${escapeHtml(truncateText(proposedFor(s), 38) || '(空)')}</td>
                  <td><span class="sc-row">${renderSyncDot(s)}${s.locked ? '<span class="sc-pill sc-pill-ok" title="已锁定">🔒</span>' : ''}${s.isLowValue ? '<span class="sc-pill sc-pill-warn">低值</span>' : ''}${aiPolishedIds.has(s.conversationId) ? '<span class="sc-pill">AI</span>' : ''}</span></td>
                </tr>`;
              })
              .join('')}
          </tbody></table>
        </div>
        <div class="sc-panel">${
          !active
            ? '<div class="sc-empty">暂无可选会话</div>'
            : `
          <div class="sc-field" style="margin-bottom:8px;">
            <label>详情预览 · ${escapeHtml(active.projectName || '未分组')} ${active.gitBranch ? `· ${escapeHtml(active.gitBranch)}` : ''}</label>
            <input class="sc-input" data-grole="inspector-title" data-cid="${escapeHtml(active.conversationId)}" value="${escapeHtml(proposedFor(active))}" placeholder="输入建议新标题..." />
          </div>
          ${
            chips.length > 0
              ? `<div class="sc-chips" style="margin-bottom:8px;">
                  ${chips
                    .map(
                      (c) =>
                        `<button type="button" class="sc-chip" data-gact="pick-insp-chip" data-cid="${escapeHtml(active.conversationId)}" data-title="${escapeHtml(c)}">${escapeHtml(truncateText(c, 48))}</button>`
                    )
                    .join('')}
                </div>`
              : ''
          }
          <div class="sc-field" style="margin-bottom:6px;"><label>首问摘要</label><div class="sc-muted">${escapeHtml(truncateText(active.firstPrompt || '(空)', 220))}</div></div>
          <div class="sc-field" style="margin-bottom:6px;"><label>会话结论</label><div class="sc-muted">${escapeHtml(active.outcomeSummary || '(未填写)')}</div></div>
          <div class="sc-field"><label>涉及文件 / 实体</label><div class="sc-card-meta">${
            [...active.entities, ...active.touchedFiles]
              .slice(0, 8)
              .map((x) => `<span class="sc-pill sc-pill-mono">${escapeHtml(x)}</span>`)
              .join('') || '<span class="sc-muted">无</span>'
          }</div></div>`
        }</div>
      </div>`;
  }

  function handleInput(el: HTMLElement, container: HTMLElement): boolean {
    if (el.dataset.grole !== 'inspector-title' || !el.dataset.cid) return false;
    const cid = el.dataset.cid;
    const val = (el as HTMLInputElement).value;
    proposedTitles.set(cid, val);

    const cell = container.querySelector<HTMLElement>(
      `[data-cell="proposed"][data-cid="${escapeSelector(cid)}"]`
    );
    if (cell) {
      cell.textContent = truncateText(val, 38) || '(空)';
    }

    const session = ctx.getState()?.sessions.find((s) => s.conversationId === cid);
    if (session && !session.locked) {
      selectedIds.add(cid);
      const cb = container.querySelector<HTMLInputElement>(
        `[data-role-check][data-cid="${escapeSelector(cid)}"]`
      );
      if (cb) cb.checked = true;
      updateToolbarInPlace(container);
    }
    return true;
  }

  function handleChange(el: HTMLElement): boolean {
    if (el.dataset.grole !== 'batch-check' || !el.dataset.cid) return false;
    if ((el as HTMLInputElement).checked) selectedIds.add(el.dataset.cid);
    else selectedIds.delete(el.dataset.cid);
    confirmApplyOpen = false;
    ctx.requestRender();
    return true;
  }

  async function runAiPolish(): Promise<void> {
    if (aiPolishing || selectedIds.size === 0) return;
    aiPolishing = true;
    ctx.requestRender();
    try {
      const ids = [...selectedIds].slice(0, 20);
      const res = await ctx.bridge.callTool<{ ok: boolean; results: AiPolishItemResult[] }>(
        'compass_ai_polish_batch',
        { conversationIds: ids }
      );
      let updated = 0;
      for (const item of res.results ?? []) {
        if (item.title) {
          proposedTitles.set(item.conversationId, item.title);
          aiPolishedIds.add(item.conversationId);
          updated++;
        }
      }
      ctx.bridge.notify(`AI 润色完成 ${updated} 条`, 'ok');
    } catch (err) {
      ctx.bridge.notify(`AI 润色失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      aiPolishing = false;
      ctx.requestRender();
    }
  }

  async function executeBatchApply(state: BootstrapState): Promise<void> {
    if (applyingBatch) return;
    const items = [...selectedIds]
      .map((id) => state.sessions.find((s) => s.conversationId === id))
      .filter((s): s is EnrichedSession => Boolean(s))
      .map((s) => ({ conversationId: s.conversationId, title: proposedFor(s).trim() }))
      .filter((item) => item.title.length > 0);

    if (items.length === 0) {
      confirmApplyOpen = false;
      ctx.bridge.notify('所选会话缺少有效的新标题', 'err');
      ctx.requestRender();
      return;
    }

    applyingBatch = true;
    confirmApplyOpen = false;
    ctx.requestRender();
    try {
      const ok = await ctx.queueSyncAction({ kind: 'batch-rename', items }, '批量改名');
      if (ok) {
        selectedIds.clear();
        ctx.bridge.notify(
          ctx.canMessage()
            ? `已更新 ${items.length} 条会话标题`
            : `已保存 ${items.length} 条改名任务，下轮对话自动写入`,
          'ok'
        );
      }
    } catch (err) {
      ctx.bridge.notify(`批量应用失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      applyingBatch = false;
      ctx.requestRender();
    }
  }

  function handleClick(
    act: string,
    cid: string,
    btn: HTMLElement,
    rawTarget: HTMLElement,
    state: BootstrapState
  ): boolean {
    if (act === 'smart-select') {
      selectedIds = new Set(
        visibleList(state)
          .filter((s) => !s.locked && !s.isLowValue)
          .map((s) => s.conversationId)
      );
      confirmApplyOpen = false;
      ctx.requestRender();
      return true;
    }
    if (act === 'clear-select') {
      selectedIds.clear();
      confirmApplyOpen = false;
      ctx.requestRender();
      return true;
    }
    if (act === 'inspect-row' && !rawTarget.matches('input')) {
      inspectedId = cid;
      ctx.requestRender();
      return true;
    }
    if (act === 'pick-insp-chip' && btn.dataset.title) {
      proposedTitles.set(cid, btn.dataset.title);
      const session = state.sessions.find((s) => s.conversationId === cid);
      if (session && !session.locked) selectedIds.add(cid);
      ctx.requestRender();
      return true;
    }
    if (act === 'ai-polish') {
      void runAiPolish();
      return true;
    }
    if (act === 'request-batch-apply') {
      if (selectedIds.size > 0 && !applyingBatch) {
        confirmApplyOpen = true;
        ctx.requestRender();
      }
      return true;
    }
    if (act === 'cancel-batch-apply') {
      confirmApplyOpen = false;
      ctx.requestRender();
      return true;
    }
    if (act === 'confirm-batch-apply') {
      void executeBatchApply(state);
      return true;
    }
    return false;
  }

  return { render, handleInput, handleChange, handleClick };
}
