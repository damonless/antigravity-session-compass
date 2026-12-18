import type { GlobalTabContext } from './global-view.js';
import {
  BootstrapState,
  escapeHtml,
  formatDateTime,
  formatSnapshotKind,
} from './types.js';

export interface SnapshotsTabController {
  render(state: BootstrapState): string;
  handleChange(el: HTMLElement, state: BootstrapState): boolean;
  handleClick(act: string, btn: HTMLElement, state: BootstrapState): boolean;
}

export function createSnapshotsTabController(ctx: GlobalTabContext): SnapshotsTabController {
  let expandedSnapId = '';
  let confirmRollbackSid = '';
  let rollingBackSid = '';
  const rollbackChecked = new Map<string, Set<string>>();

  function render(state: BootstrapState): string {
    const snaps = state.snapshots.slice(0, 15);
    if (snaps.length === 0) return '<div class="sc-empty">暂无改名记录</div>';

    return snaps
      .map((snap) => {
        const sid = escapeHtml(snap.snapshotId);
        const open = expandedSnapId === snap.snapshotId;
        const checked = rollbackChecked.get(snap.snapshotId) ?? new Set<string>();
        const allChecked = snap.entries.length > 0 && checked.size === snap.entries.length;
        const isConfirming = confirmRollbackSid === snap.snapshotId && checked.size > 0;
        const isBusy = rollingBackSid === snap.snapshotId;
        const headerText = `${formatDateTime(snap.createdAt)} · ${formatSnapshotKind(snap.sourceKind)}（${snap.entryCount} 条）`;

        return `<div class="sc-card">
          <div class="sc-card-head">
            <div class="sc-card-meta">
              <strong>${escapeHtml(headerText)}</strong>
            </div>
            <div class="sc-row">
              <button type="button" class="sc-btn sc-btn-xs" data-gact="toggle-snap" data-sid="${sid}">${open ? '收起' : '展开逐条'}</button>
              <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-gact="request-rollback" data-sid="${sid}" ${checked.size === 0 || isBusy ? 'disabled' : ''}>回滚选中 (${checked.size})</button>
            </div>
          </div>
          ${
            isConfirming
              ? `<div class="sc-confirm-bar">
                  <span>确认将选中的 <strong>${checked.size}</strong> 条会话恢复为原标题？系统会同步生成反向快照。</span>
                  <div class="sc-row">
                    <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-gact="confirm-rollback" data-sid="${sid}" ${isBusy ? 'disabled' : ''}>${isBusy ? '回滚中...' : '确认回滚'}</button>
                    <button type="button" class="sc-btn sc-btn-xs" data-gact="cancel-rollback" ${isBusy ? 'disabled' : ''}>取消</button>
                  </div>
                </div>`
              : ''
          }
          ${
            open
              ? `<table class="sc-table"><thead><tr><th><input type="checkbox" data-grole="snap-all" data-sid="${sid}" ${allChecked ? 'checked' : ''} /></th><th>原标题（将恢复）</th><th>改后标题</th></tr></thead><tbody>
                  ${snap.entries
                    .map(
                      (e) => `<tr>
                        <td><input type="checkbox" data-grole="snap-item" data-sid="${sid}" data-cid="${escapeHtml(e.conversationId)}" ${checked.has(e.conversationId) ? 'checked' : ''} /></td>
                        <td>${escapeHtml(e.prevTitle || '(空)')}</td>
                        <td>${escapeHtml(e.newTitle || '(空)')}</td>
                      </tr>`
                    )
                    .join('')}
                </tbody></table>`
              : ''
          }
        </div>`;
      })
      .join('');
  }

  function handleChange(el: HTMLElement, state: BootstrapState): boolean {
    const role = el.dataset.grole;
    const sid = el.dataset.sid;
    if (!sid) return false;
    if (role === 'snap-item' && el.dataset.cid) {
      const set = rollbackChecked.get(sid) ?? new Set<string>();
      if ((el as HTMLInputElement).checked) set.add(el.dataset.cid);
      else set.delete(el.dataset.cid);
      rollbackChecked.set(sid, set);
      if (set.size === 0 && confirmRollbackSid === sid) confirmRollbackSid = '';
      ctx.requestRender();
      return true;
    }
    if (role === 'snap-all') {
      const snap = state.snapshots.find((x) => x.snapshotId === sid);
      if (snap) {
        const checked = (el as HTMLInputElement).checked;
        rollbackChecked.set(sid, new Set(checked ? snap.entries.map((x) => x.conversationId) : []));
        if (!checked && confirmRollbackSid === sid) confirmRollbackSid = '';
        ctx.requestRender();
      }
      return true;
    }
    return false;
  }

  async function executeRollback(sid: string): Promise<void> {
    if (rollingBackSid) return;
    const ids = [...(rollbackChecked.get(sid) ?? [])];
    if (ids.length === 0) return;

    rollingBackSid = sid;
    confirmRollbackSid = '';
    ctx.requestRender();
    try {
      const ok = await ctx.queueSyncAction(
        { kind: 'rollback', snapshotId: sid, conversationIds: ids },
        '快照回滚'
      );
      if (ok) {
        rollbackChecked.delete(sid);
        ctx.bridge.notify(
          ctx.canMessage()
            ? `已回滚 ${ids.length} 条会话标题`
            : `已保存 ${ids.length} 条回滚任务，下轮对话自动写入`,
          'ok'
        );
      }
    } catch (err) {
      ctx.bridge.notify(`快照回滚失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    } finally {
      rollingBackSid = '';
      ctx.requestRender();
    }
  }

  function handleClick(act: string, btn: HTMLElement, _state: BootstrapState): boolean {
    const sid = btn.dataset.sid ?? '';
    if (act === 'toggle-snap' && sid) {
      expandedSnapId = expandedSnapId === sid ? '' : sid;
      ctx.requestRender();
      return true;
    }
    if (act === 'request-rollback' && sid) {
      const count = rollbackChecked.get(sid)?.size ?? 0;
      if (count > 0 && !rollingBackSid) {
        expandedSnapId = sid;
        confirmRollbackSid = sid;
        ctx.requestRender();
      }
      return true;
    }
    if (act === 'cancel-rollback') {
      confirmRollbackSid = '';
      ctx.requestRender();
      return true;
    }
    if (act === 'confirm-rollback' && sid) {
      void executeRollback(sid);
      return true;
    }
    return false;
  }

  return { render, handleChange, handleClick };
}
