import { createBatchTabController } from './global-batch-tab.js';
import { createRulesTabController } from './global-rules-tab.js';
import { createSnapshotsTabController } from './global-snapshots-tab.js';
import {
  BootstrapState,
  EnrichedSession,
  GlobalTab,
  SearchSessionsResult,
  SessionFilter,
  SyncQueuePayload,
  UiBridge,
  debounce,
  dispatchSyncQueue,
  escapeHtml,
  escapeSelector,
  formatRelTime,
  handleFailedJobsAction,
  renderFailedJobsBanner,
  renderSyncDot,
  truncateText,
  undoQueuedSync,
} from './types.js';

export interface GlobalController {
  render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void;
  setInitialTab(tab: GlobalTab): void;
}

export interface GlobalTabContext {
  bridge: UiBridge;
  getState: () => BootstrapState | null;
  canMessage: () => boolean;
  requestRender: () => void;
  queueSyncAction: (payload: SyncQueuePayload, label: string) => Promise<boolean>;
}

const FILTERS: Array<[SessionFilter, string]> = [
  ['all', '全部'], ['active', '活态'], ['archived', '已归档'],
  ['low_value', '低值'], ['locked', '已锁定'], ['unnamed', '未命名'],
];
const TABS: Array<[GlobalTab, string]> = [
  ['search', '总览检索'], ['batch', '批量整理'],
  ['rules', '命名规则'], ['snapshots', '改名记录'],
];

export function createGlobalController(bridge: UiBridge): GlobalController {
  let activeTab: GlobalTab = 'search';
  let searchQuery = '';
  let filter: SessionFilter = 'all';
  let projectId = '';
  let searchResults: EnrichedSession[] | null = null;
  let editingCid = '';
  let editingDraft = '';
  let pendingOverwrite: { cid: string; title: string } | null = null;
  let latestState: BootstrapState | null = null;
  let latestCanMessage = false;
  let rootEl: HTMLElement | null = null;
  const savedOutcomeMap = new Map<string, string>();
  const busyKeys = new Set<string>();

  const refreshOpts = (): { query?: string } | undefined =>
    activeTab === 'search' && searchQuery.trim() ? { query: searchQuery.trim() } : undefined;

  async function refreshActive(): Promise<void> {
    const trimmed = searchQuery.trim();
    if (trimmed) {
      try {
        const res = await bridge.callTool<SearchSessionsResult>('compass_search_sessions', {
          query: trimmed, includeArchived: true, limit: 60,
        });
        searchResults = res.sessions ?? [];
      } catch {
        // Fallback to state refresh below.
      }
    }
    await bridge.refreshState(refreshOpts());
  }

  const tabCtx: GlobalTabContext = {
    bridge,
    getState: () => latestState,
    canMessage: () => latestCanMessage,
    requestRender: () => renderBody(),
    queueSyncAction: async (payload, label) => {
      await dispatchSyncQueue(bridge, latestState, latestCanMessage, payload, label, undefined, true);
      if (activeTab === 'search') await refreshActive();
      else await bridge.refreshState();
      return true;
    },
  };

  const batchTab = createBatchTabController(tabCtx);
  const rulesTab = createRulesTabController(tabCtx);
  const snapshotsTab = createSnapshotsTabController(tabCtx);

  function findSession(cid: string): EnrichedSession | undefined {
    return searchResults?.find((x) => x.conversationId === cid) ?? latestState?.sessions.find((x) => x.conversationId === cid);
  }

  function syncSearchResults(state: BootstrapState): void {
    if (!searchResults) return;
    const byId = new Map(state.sessions.map((s) => [s.conversationId, s]));
    searchResults = searchResults.map((s) => byId.get(s.conversationId) ?? s);
  }

  function filteredSessions(state: BootstrapState): EnrichedSession[] {
    const base = searchQuery.trim() && searchResults ? searchResults : state.sessions;
    return base.filter((s) => {
      if (projectId && s.projectId !== projectId && s.projectName !== projectId) return false;
      if (filter === 'active') return !s.archived;
      if (filter === 'archived') return s.archived;
      if (filter === 'low_value') return Boolean(s.isLowValue);
      if (filter === 'locked') return s.locked;
      if (filter === 'unnamed') return !s.liveTitle?.trim();
      return true;
    });
  }

  const btn = (act: string, label: string, extra = '', cls = '', disabled = false): string =>
    `<button type="button" class="sc-btn ${cls}" data-gact="${act}" ${extra} ${disabled ? 'disabled' : ''}>${label}</button>`;

  const filterBarHtml = (): string =>
    FILTERS.map(([id, label]) =>
      `<button type="button" class="sc-btn sc-btn-xs ${filter === id ? 'sc-btn-primary' : ''}" data-gact="set-filter" data-filter="${id}">${label}</button>`
    ).join('');

  function renderSearchResults(rows: EnrichedSession[]): string {
    if (rows.length === 0) return '<div class="sc-empty">无匹配会话</div>';
    return rows.slice(0, 60).map((s) => {
      const id = escapeHtml(s.conversationId);
      const outcome = s.outcomeSummary ?? '';
      savedOutcomeMap.set(s.conversationId, outcome);
      const isEditing = editingCid === s.conversationId;
      const askConfirm = pendingOverwrite?.cid === s.conversationId;
      const renameBusy = busyKeys.has(`rename:${s.conversationId}`);
      const titleHtml = isEditing
        ? `<div class="sc-inline-edit">
            <input class="sc-input" data-grole="search-title-input" data-cid="${id}" value="${escapeHtml(editingDraft)}" placeholder="输入新标题..." />
            ${btn('save-inline-title', '保存', `data-cid="${id}"`, 'sc-btn-xs sc-btn-primary', renameBusy)}
            ${btn('cancel-inline-title', '取消', `data-cid="${id}"`, 'sc-btn-xs', renameBusy)}
          </div>`
        : `<strong class="sc-card-title" data-grole="card-title" data-cid="${id}" title="双击改名">${escapeHtml(s.liveTitle || '(未命名会话)')}</strong>`;

      return `<div class="sc-card">
        <div class="sc-card-head">
          <div class="sc-card-meta">
            ${renderSyncDot(s)}${titleHtml}
            ${s.projectName ? `<span class="sc-pill">${escapeHtml(s.projectName)}</span>` : ''}${s.gitBranch ? `<span class="sc-pill sc-pill-mono">${escapeHtml(s.gitBranch)}</span>` : ''}
            ${s.archived ? '<span class="sc-pill">已归档</span>' : ''}${s.isLowValue ? '<span class="sc-pill sc-pill-warn">低值</span>' : ''}
            <span class="sc-muted">${escapeHtml(formatRelTime(s.updatedAt))}</span>
          </div>
          <div class="sc-row">
            ${isEditing ? '' : btn('edit-title', '改名', `data-cid="${id}"`, 'sc-btn-xs')}
            ${btn('copy-title', '复制标题', `data-cid="${id}"`, 'sc-btn-xs')}
            ${btn('toggle-lock', s.locked ? '🔒 已锁' : '🔓 锁定', `data-cid="${id}" title="${s.locked ? '已锁定（点击解锁）' : '未锁定（点击锁定禁止自动改名）'}"`, `sc-btn-xs ${s.locked ? 'sc-btn-primary' : ''}`, busyKeys.has(`lock:${s.conversationId}`))}
            ${btn('queue-pin', s.pinned ? '📌 已置顶' : '📌 置顶', `data-cid="${id}"`, `sc-btn-xs ${s.pinned ? 'sc-btn-primary' : ''}`, busyKeys.has(`pin:${s.conversationId}`))}
            ${btn('queue-star', s.starred ? '⭐ 已星' : '⭐ 标星', `data-cid="${id}"`, `sc-btn-xs ${s.starred ? 'sc-btn-primary' : ''}`, busyKeys.has(`star:${s.conversationId}`))}
            ${btn('queue-arch', s.archived ? '📦 恢复' : '📦 归档', `data-cid="${id}"`, 'sc-btn-xs', busyKeys.has(`arch:${s.conversationId}`))}
          </div>
        </div>
        ${
          askConfirm
            ? `<div class="sc-confirm-bar">
                <span>此会话已锁定，确认覆盖标题？</span>
                <div class="sc-row">
                  ${btn('confirm-inline-overwrite', '确认覆盖', `data-cid="${id}"`, 'sc-btn-xs sc-btn-primary', renameBusy)}
                  ${btn('cancel-inline-overwrite', '取消', `data-cid="${id}"`, 'sc-btn-xs', renameBusy)}
                </div>
              </div>`
            : ''
        }
        <div class="sc-card-meta">
          ${s.entities.slice(0, 4).map((e) => `<span class="sc-pill sc-pill-mono">${escapeHtml(e)}</span>`).join('')}
          ${s.touchedFiles.slice(0, 4).map((f) => `<span class="sc-pill sc-pill-mono">${escapeHtml(f)}</span>`).join('')}
          ${s.tags.slice(0, 3).map((t) => `<span class="sc-pill">#${escapeHtml(t)}</span>`).join('')}
        </div>
        ${s.firstPrompt ? `<div class="sc-muted">${escapeHtml(truncateText(s.firstPrompt, 140))}</div>` : ''}
        <div class="sc-meta-note">
          <input class="sc-input" data-grole="outcome-input" data-cid="${id}" value="${escapeHtml(outcome)}" placeholder="1 句结论，输入即存" />
          <span class="sc-save-hint" data-gsave-hint="${id}"></span>
        </div>
      </div>`;
    }).join('');
  }

  function renderSearchTab(state: BootstrapState): string {
    const rows = filteredSessions(state);
    return `<div class="sc-toolbar">
        <input class="sc-input" style="flex:1;min-width:200px;" data-grole="search-input" value="${escapeHtml(searchQuery)}" placeholder="FTS5 全维检索（标题 / 文件名 / 分支 / 单号 / 结论）..." />
        <select class="sc-select" style="width:auto;min-width:140px;" data-grole="project-select"><option value="">全部项目 (${state.sessions.length})</option>${state.projects.map((p) => `<option value="${escapeHtml(p.id)}" ${projectId === p.id ? 'selected' : ''}>${escapeHtml(p.name)} (${p.count})</option>`).join('')}</select>
        <button type="button" class="sc-btn" data-gact="refresh-all" ${busyKeys.has('refresh') ? 'disabled' : ''}>刷新</button>
        <span class="sc-muted" data-grole="search-stat">共 ${rows.length} 条会话</span>
      </div>
      <div class="sc-toolbar" data-grole="filter-bar">${filterBarHtml()}</div>
      <div data-grole="search-results" style="display:flex;flex-direction:column;gap:8px;">${renderSearchResults(rows)}</div>`;
  }

  function renderBody(preserveControls = false): void {
    if (!rootEl || !latestState) return;
    const body = rootEl.querySelector<HTMLElement>('[data-grole="body"]');
    const banner = rootEl.querySelector<HTMLElement>('[data-grole="banner"]');
    if (banner) banner.innerHTML = renderFailedJobsBanner(latestState, 'data-gact', busyKeys.has('banner'));
    if (!body) return;
    if (activeTab === 'search') {
      const resEl = body.querySelector<HTMLElement>('[data-grole="search-results"]');
      if (preserveControls && resEl) {
        const rows = filteredSessions(latestState);
        resEl.innerHTML = renderSearchResults(rows);
        const stat = body.querySelector<HTMLElement>('[data-grole="search-stat"]');
        if (stat) stat.textContent = `共 ${rows.length} 条会话`;
        const fbar = body.querySelector<HTMLElement>('[data-grole="filter-bar"]');
        if (fbar) fbar.innerHTML = filterBarHtml();
        return;
      }
      body.innerHTML = renderSearchTab(latestState);
    } else if (activeTab === 'batch') body.innerHTML = batchTab.render(latestState);
    else if (activeTab === 'rules') body.innerHTML = rulesTab.render(latestState, body);
    else body.innerHTML = snapshotsTab.render(latestState);
  }

  async function withBusy(key: string, triggerBtn: HTMLElement | null, fn: () => Promise<void>): Promise<void> {
    if (busyKeys.has(key)) return;
    busyKeys.add(key);
    if (triggerBtn instanceof HTMLButtonElement) triggerBtn.disabled = true;
    try {
      await fn();
    } finally {
      busyKeys.delete(key);
      renderBody(activeTab === 'search');
    }
  }

  const debouncedSearch = debounce(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) { searchResults = null; renderBody(true); return; }
    try {
      const res = await bridge.callTool<SearchSessionsResult>('compass_search_sessions', { query: trimmed, includeArchived: true, limit: 60 });
      searchResults = res.sessions ?? [];
      renderBody(true);
    } catch (err) {
      bridge.notify(`检索失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    }
  }, 220);

  async function saveOutcome(cid: string, val: string): Promise<void> {
    if (savedOutcomeMap.get(cid) === val) return;
    const hint = rootEl?.querySelector<HTMLElement>(`[data-gsave-hint="${escapeSelector(cid)}"]`);
    if (hint) hint.textContent = '保存中';
    try {
      const res = await bridge.callTool<{ ok: boolean; session: EnrichedSession }>('compass_save_local_meta', { conversationId: cid, outcomeSummary: val });
      savedOutcomeMap.set(cid, val);
      const t = findSession(cid);
      if (t && res.session) t.outcomeSummary = res.session.outcomeSummary;
      if (hint) hint.textContent = '已存';
    } catch (err) {
      if (hint) hint.textContent = '失败';
      bridge.notify(`保存失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    }
  }

  const debouncedOutcome = debounce((cid: string, val: string) => { void saveOutcome(cid, val); }, 300);

  async function commitInlineRename(s: EnrichedSession, title: string, forceUnlock: boolean): Promise<void> {
    const cid = s.conversationId;
    const prevTitle = s.liveTitle;
    const prevLocked = s.locked;
    const res = await dispatchSyncQueue(
      bridge, latestState, latestCanMessage,
      { kind: 'manual-update', items: [{ conversationId: cid, title, ...(forceUnlock ? { forceUnlock: true } : {}) }] },
      '修改标题', refreshOpts(), true
    );
    editingCid = '';
    pendingOverwrite = null;
    await refreshActive();
    const msg = latestCanMessage
      ? (res.syncTriggered ? '标题已更新' : '标题已保存，待触发同步')
      : '标题已保存，下轮对话自动写入';
    bridge.notify(msg, !latestCanMessage || res.syncTriggered ? 'ok' : 'info', {
      undoLabel: '撤销',
      onUndo: () => undoQueuedSync(
        bridge, () => latestState, latestCanMessage, res.jobId, cid,
        (cur) => !cur || (cur.liveTitle ?? '') !== (prevTitle ?? '') || cur.locked !== prevLocked,
        [{ conversationId: cid, title: prevTitle ?? '', locked: prevLocked, forceUnlock: true }],
        undefined,
        refreshOpts()
      ),
    });
  }

  function requestInlineRename(s: EnrichedSession, rawTitle: string, triggerBtn: HTMLElement | null): void {
    const title = rawTitle.trim();
    if (!title) return;
    if (s.locked) { pendingOverwrite = { cid: s.conversationId, title }; renderBody(true); return; }
    void withBusy(`rename:${s.conversationId}`, triggerBtn, async () => {
      try { await commitInlineRename(s, title, false); }
      catch (err) { bridge.notify(`改名失败: ${err instanceof Error ? err.message : String(err)}`, 'err'); }
    });
  }

  function toggleBoolSync(s: EnrichedSession, field: 'pinned' | 'starred' | 'archived', key: string, trueMsg: string, falseMsg: string, triggerBtn: HTMLElement): void {
    const cid = s.conversationId;
    const prevVal = s[field];
    const nextVal = !prevVal;
    const label = nextVal ? trueMsg : falseMsg;
    void withBusy(`${key}:${cid}`, triggerBtn, async () => {
      try {
        const res = await dispatchSyncQueue(bridge, latestState, latestCanMessage, { kind: 'manual-update', items: [{ conversationId: cid, [field]: nextVal }] }, label, refreshOpts(), true);
        await refreshActive();
        const msg = latestCanMessage
          ? (res.syncTriggered ? label : `${label}已保存，待触发同步`)
          : `${label}已保存，下轮对话自动写入`;
        bridge.notify(msg, !latestCanMessage || res.syncTriggered ? 'ok' : 'info', {
          undoLabel: '撤销',
          onUndo: () => undoQueuedSync(bridge, () => latestState, latestCanMessage, res.jobId, cid, (cur) => (cur ? cur[field] !== prevVal : true), [{ conversationId: cid, [field]: prevVal }], undefined, refreshOpts()),
        });
      } catch (err) {
        bridge.notify(`${label}失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
      }
    });
  }

  function openInlineEdit(s: EnrichedSession): void {
    editingCid = s.conversationId;
    editingDraft = s.liveTitle || s.candidates?.[0] || '';
    pendingOverwrite = null;
    renderBody(true);
    const input = rootEl?.querySelector<HTMLInputElement>(`[data-grole="search-title-input"][data-cid="${escapeSelector(s.conversationId)}"]`);
    input?.focus();
    input?.select();
  }

  function handleSearchClick(act: string, cid: string, triggerBtn: HTMLElement): boolean {
    const s = findSession(cid);
    if (!s) return false;
    if (act === 'copy-title') void bridge.copyToClipboard(s.liveTitle || s.candidates?.[0] || '', '会话标题');
    else if (act === 'edit-title') openInlineEdit(s);
    else if (act === 'cancel-inline-title') { editingCid = ''; pendingOverwrite = null; renderBody(true); }
    else if (act === 'save-inline-title') {
      const input = rootEl?.querySelector<HTMLInputElement>(`[data-grole="search-title-input"][data-cid="${escapeSelector(cid)}"]`);
      requestInlineRename(s, input?.value ?? editingDraft, triggerBtn);
    } else if (act === 'confirm-inline-overwrite' && pendingOverwrite?.cid === cid) {
      const title = pendingOverwrite.title;
      void withBusy(`rename:${cid}`, triggerBtn, async () => {
        try { await commitInlineRename(s, title, true); }
        catch (err) { bridge.notify(`覆盖标题失败: ${err instanceof Error ? err.message : String(err)}`, 'err'); }
      });
    } else if (act === 'cancel-inline-overwrite') { pendingOverwrite = null; renderBody(true); }
    else if (act === 'toggle-lock') {
      const prevLocked = s.locked;
      const nextLocked = !prevLocked;
      pendingOverwrite = null;
      void withBusy(`lock:${cid}`, triggerBtn, async () => {
        try {
          await bridge.callTool('compass_save_local_meta', { conversationId: cid, locked: nextLocked });
          await refreshActive();
          bridge.notify(nextLocked ? '已锁定，禁止自动改名' : '已解锁，允许自动改名', 'ok', {
            undoLabel: '撤销',
            onUndo: async () => { await bridge.callTool('compass_save_local_meta', { conversationId: cid, locked: prevLocked }); await refreshActive(); },
          });
        } catch (err) {
          bridge.notify(`锁定切换失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
        }
      });
    } else if (act === 'queue-pin') toggleBoolSync(s, 'pinned', 'pin', '已置顶', '已取消置顶', triggerBtn);
    else if (act === 'queue-star') toggleBoolSync(s, 'starred', 'star', '已标星', '已取消标星', triggerBtn);
    else if (act === 'queue-arch') toggleBoolSync(s, 'archived', 'arch', '已归档', '已恢复归档', triggerBtn);
    else return false;
    return true;
  }

  function bindEvents(container: HTMLElement): void {
    container.addEventListener('input', (e) => {
      if (!(e.target instanceof HTMLElement) || !latestState) return;
      const el = e.target;
      if (el.dataset.grole === 'search-input') { searchQuery = (el as HTMLInputElement).value; debouncedSearch(searchQuery); }
      else if (el.dataset.grole === 'outcome-input' && el.dataset.cid) debouncedOutcome(el.dataset.cid, (el as HTMLInputElement).value);
      else if (el.dataset.grole === 'search-title-input') editingDraft = (el as HTMLInputElement).value;
      else if (activeTab === 'batch') batchTab.handleInput(el, container);
      else if (activeTab === 'rules') rulesTab.handleInput(el, container, latestState);
    });
    container.addEventListener('change', (e) => {
      if (!(e.target instanceof HTMLElement) || !latestState) return;
      const el = e.target;
      if (el.dataset.grole === 'project-select') { projectId = (el as HTMLSelectElement).value; renderBody(true); }
      else if (activeTab === 'batch') batchTab.handleChange(el);
      else if (activeTab === 'rules') rulesTab.handleChange(el, container, latestState);
      else if (activeTab === 'snapshots') snapshotsTab.handleChange(el, latestState);
    });
    container.addEventListener('blur', (e) => {
      if (e.target instanceof HTMLElement && e.target.dataset.grole === 'outcome-input' && e.target.dataset.cid) {
        void saveOutcome(e.target.dataset.cid, (e.target as HTMLInputElement).value);
      }
    }, true);
    container.addEventListener('keydown', (e) => {
      if (!(e.target instanceof HTMLElement) || e.target.dataset.grole !== 'search-title-input' || !e.target.dataset.cid) return;
      if (e.key === 'Enter') {
        e.preventDefault();
        const s = findSession(e.target.dataset.cid);
        if (s) requestInlineRename(s, (e.target as HTMLInputElement).value, null);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        editingCid = ''; pendingOverwrite = null; renderBody(true);
      }
    });
    container.addEventListener('dblclick', (e) => {
      const titleEl = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-grole="card-title"]');
      if (!titleEl?.dataset.cid) return;
      const s = findSession(titleEl.dataset.cid);
      if (s) openInlineEdit(s);
    });
    container.addEventListener('click', (e) => {
      if (!latestState) return;
      const raw = e.target as HTMLElement | null;
      const triggerBtn = raw?.closest<HTMLElement>('[data-gact]');
      if (!triggerBtn || !raw) return;
      const act = triggerBtn.dataset.gact ?? '';
      const cid = triggerBtn.dataset.cid ?? '';
      if (act === 'tab' && triggerBtn.dataset.tab) { activeTab = triggerBtn.dataset.tab as GlobalTab; renderShell(container); return; }
      if (act === 'retry-failed' || act === 'dismiss-failed') {
        void withBusy('banner', triggerBtn, async () => {
          try { await handleFailedJobsAction(bridge, latestState, latestCanMessage, act === 'retry-failed' ? 'retry_all' : 'dismiss_failed', refreshOpts()); }
          catch (err) { bridge.notify(`操作失败: ${err instanceof Error ? err.message : String(err)}`, 'err'); }
        });
        return;
      }
      if (act === 'set-filter' && triggerBtn.dataset.filter) { filter = triggerBtn.dataset.filter as SessionFilter; renderBody(true); return; }
      if (act === 'refresh-all') { void withBusy('refresh', triggerBtn, refreshActive); return; }
      if (activeTab === 'batch' && batchTab.handleClick(act, cid, triggerBtn, raw, latestState)) return;
      if (activeTab === 'rules' && rulesTab.handleClick(act, triggerBtn, latestState)) return;
      if (activeTab === 'snapshots' && snapshotsTab.handleClick(act, triggerBtn, latestState)) return;
      handleSearchClick(act, cid, triggerBtn);
    });
  }

  function renderShell(container: HTMLElement): void {
    container.innerHTML = `<div class="sc-tabs">${TABS.map(([id, label]) =>
      `<button type="button" class="sc-tab ${activeTab === id ? 'active' : ''}" data-gact="tab" data-tab="${id}">${label}</button>`).join('')}</div>
      <div data-grole="banner"></div><div class="sc-global-body" data-grole="body"></div>`;
    renderBody();
  }

  let bound = false;
  return {
    setInitialTab(tab: GlobalTab): void { activeTab = tab; },
    render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void {
      rootEl = container;
      latestState = state;
      latestCanMessage = canMessage;
      syncSearchResults(state);
      if (!bound) { bound = true; bindEvents(container); }
      if (!container.querySelector('[data-grole="body"]')) renderShell(container);
      else {
        container.querySelectorAll<HTMLElement>('.sc-tab[data-tab]').forEach((el) => {
          el.classList.toggle('active', el.dataset.tab === activeTab);
        });
        renderBody();
      }
    },
  };
}
