import {
  BootstrapState,
  EnrichedSession,
  SearchSessionsResult,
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

export interface AuxController {
  render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void;
}

interface PendingOverwrite {
  cid: string;
  title: string;
  label: string;
}

export function createAuxController(bridge: UiBridge): AuxController {
  let query = '';
  let searchResults: EnrichedSession[] | null = null;
  let latestState: BootstrapState | null = null;
  let latestCanMessage = false;
  let rootEl: HTMLElement | null = null;
  let pendingOverwrite: PendingOverwrite | null = null;
  const savedOutcomeMap = new Map<string, string>();
  const busyKeys = new Set<string>();

  const refreshOpts = (): { query?: string } | undefined =>
    query.trim() ? { query: query.trim() } : undefined;

  function syncSearchResults(state: BootstrapState): void {
    if (!searchResults) return;
    const byId = new Map(state.sessions.map((s) => [s.conversationId, s]));
    searchResults = searchResults.map((s) => byId.get(s.conversationId) ?? s);
  }

  function activeSessions(state: BootstrapState): EnrichedSession[] {
    if (query.trim() && searchResults) return searchResults;
    const sorted = [...state.sessions].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return sorted.slice(0, 20);
  }

  function findSession(cid: string): EnrichedSession | undefined {
    const fromSearch = searchResults?.find((x) => x.conversationId === cid);
    if (fromSearch) return fromSearch;
    return latestState?.sessions.find((x) => x.conversationId === cid);
  }

  async function refreshActive(): Promise<void> {
    const trimmed = query.trim();
    if (trimmed) {
      try {
        const res = await bridge.callTool<SearchSessionsResult>('compass_search_sessions', {
          query: trimmed,
          includeArchived: true,
          limit: 25,
        });
        searchResults = res.sessions ?? [];
      } catch {
        // Fallback to state refresh below.
      }
    }
    await bridge.refreshState(refreshOpts());
  }

  function renderCard(s: EnrichedSession): string {
    const id = escapeHtml(s.conversationId);
    const pendingForCard = pendingOverwrite?.cid === s.conversationId ? pendingOverwrite : null;
    const titleVal = pendingForCard ? pendingForCard.title : (s.liveTitle || s.candidates?.[0] || '');
    const chips = (s.candidates ?? []).slice(0, 3);
    const outcome = s.outcomeSummary ?? '';
    savedOutcomeMap.set(s.conversationId, outcome);

    const applyBusy = busyKeys.has(`apply:${s.conversationId}`);
    const pinBusy = busyKeys.has(`pin:${s.conversationId}`);
    const starBusy = busyKeys.has(`star:${s.conversationId}`);
    const archBusy = busyKeys.has(`arch:${s.conversationId}`);
    const lockBusy = busyKeys.has(`lock:${s.conversationId}`);

    return `
      <div class="sc-card" data-cid="${id}">
        <div class="sc-card-head">
          <div class="sc-card-meta">
            ${renderSyncDot(s)}
            ${s.projectName ? `<span class="sc-pill">${escapeHtml(s.projectName)}</span>` : ''}
            ${s.gitBranch ? `<span class="sc-pill sc-pill-mono">${escapeHtml(s.gitBranch)}</span>` : ''}
            ${s.isLowValue ? `<span class="sc-pill sc-pill-warn">低值</span>` : ''}
            <span class="sc-muted">${escapeHtml(formatRelTime(s.updatedAt))}</span>
          </div>
          <button type="button" class="sc-btn sc-btn-xs" data-act="copy-title" data-cid="${id}" title="复制标题">复制标题</button>
        </div>

        <div class="sc-row">
          <input class="sc-input" data-role="title-input" data-cid="${id}" value="${escapeHtml(titleVal)}" placeholder="输入或点选备选标题..." />
          <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-act="apply-title" data-cid="${id}" ${applyBusy ? 'disabled' : ''}>应用</button>
        </div>

        ${
          pendingForCard
            ? `<div class="sc-confirm-bar">
                <span>此会话已锁定，确认覆盖标题？</span>
                <div class="sc-row">
                  <button type="button" class="sc-btn sc-btn-primary sc-btn-xs" data-act="confirm-overwrite" data-cid="${id}" ${applyBusy ? 'disabled' : ''}>确认覆盖</button>
                  <button type="button" class="sc-btn sc-btn-xs" data-act="cancel-overwrite" data-cid="${id}" ${applyBusy ? 'disabled' : ''}>取消</button>
                </div>
              </div>`
            : ''
        }

        ${
          chips.length > 0
            ? `<div class="sc-chips">${chips
                .map(
                  (c) =>
                    `<button type="button" class="sc-chip" data-act="pick-chip" data-cid="${id}" data-title="${escapeHtml(c)}" title="${escapeHtml(c)}" ${applyBusy ? 'disabled' : ''}>${escapeHtml(truncateText(c, 42))}</button>`
                )
                .join('')}</div>`
            : ''
        }

        <div class="sc-row" style="justify-content: space-between;">
          <div class="sc-row">
            <button type="button" class="sc-btn sc-btn-xs sc-btn-icon ${s.pinned ? 'active' : ''}" data-act="toggle-pin" data-cid="${id}" title="${s.pinned ? '取消置顶' : '置顶到侧栏顶部'}" ${pinBusy ? 'disabled' : ''}>📌</button>
            <button type="button" class="sc-btn sc-btn-xs sc-btn-icon ${s.starred ? 'active' : ''}" data-act="toggle-star" data-cid="${id}" title="${s.starred ? '取消标星' : '标星'}" ${starBusy ? 'disabled' : ''}>⭐</button>
            <button type="button" class="sc-btn sc-btn-xs sc-btn-icon ${s.archived ? 'active' : ''}" data-act="toggle-arch" data-cid="${id}" title="${s.archived ? '恢复归档' : '归档'}" ${archBusy ? 'disabled' : ''}>📦</button>
            <button type="button" class="sc-btn sc-btn-xs sc-btn-icon ${s.locked ? 'active' : ''}" data-act="toggle-lock" data-cid="${id}" title="${s.locked ? '已锁定（点击解锁）' : '未锁定（点击锁定禁止自动改名）'}" ${lockBusy ? 'disabled' : ''}>${s.locked ? '🔒' : '🔓'}</button>
          </div>
          <span class="sc-muted">${escapeHtml(truncateText(s.firstPrompt, 28))}</span>
        </div>

        <div class="sc-meta-note">
          <input class="sc-input" data-role="outcome-input" data-cid="${id}" value="${escapeHtml(outcome)}" placeholder="1 句结论，输入即存" />
          <span class="sc-save-hint" data-save-hint="${id}"></span>
        </div>
      </div>
    `;
  }

  function renderListOnly(): void {
    if (!rootEl || !latestState) return;
    const bannerWrap = rootEl.querySelector<HTMLElement>('[data-role="aux-banner-wrap"]');
    const listWrap = rootEl.querySelector<HTMLElement>('[data-role="aux-list-wrap"]');
    const refreshBtn = rootEl.querySelector<HTMLButtonElement>('[data-act="aux-refresh"]');
    if (refreshBtn) refreshBtn.disabled = busyKeys.has('aux:refresh');
    if (bannerWrap) {
      bannerWrap.innerHTML = renderFailedJobsBanner(latestState, 'data-act', busyKeys.has('banner'));
    }
    if (!listWrap) return;
    const items = activeSessions(latestState);
    listWrap.innerHTML =
      items.length > 0
        ? items.map(renderCard).join('')
        : '<div class="sc-empty">暂无匹配会话</div>';
  }

  async function withBusy(key: string, btn: HTMLElement | null, fn: () => Promise<void>): Promise<void> {
    if (busyKeys.has(key)) return;
    busyKeys.add(key);
    if (btn instanceof HTMLButtonElement) btn.disabled = true;
    try {
      await fn();
    } finally {
      busyKeys.delete(key);
      renderListOnly();
    }
  }

  const runSearch = debounce(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) {
      searchResults = null;
      renderListOnly();
      return;
    }
    try {
      const res = await bridge.callTool<SearchSessionsResult>('compass_search_sessions', {
        query: trimmed,
        includeArchived: true,
        limit: 25,
      });
      searchResults = res.sessions ?? [];
      renderListOnly();
    } catch (err) {
      bridge.notify(`检索失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    }
  }, 220);

  async function saveOutcome(cid: string, value: string): Promise<void> {
    if (savedOutcomeMap.get(cid) === value) return;
    const hint = rootEl?.querySelector<HTMLElement>(`[data-save-hint="${escapeSelector(cid)}"]`);
    if (hint) hint.textContent = '保存中';
    try {
      const res = await bridge.callTool<{ ok: boolean; session: EnrichedSession }>('compass_save_local_meta', {
        conversationId: cid,
        outcomeSummary: value,
      });
      savedOutcomeMap.set(cid, value);
      if (latestState && res.session) {
        const target = latestState.sessions.find((x) => x.conversationId === cid);
        if (target) target.outcomeSummary = res.session.outcomeSummary;
      }
      if (hint) hint.textContent = '已存';
    } catch (err) {
      if (hint) hint.textContent = '失败';
      bridge.notify(`保存结论失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
    }
  }

  const debouncedSaveOutcome = debounce((cid: string, val: string) => {
    void saveOutcome(cid, val);
  }, 300);

  async function executeRename(s: EnrichedSession, title: string, label: string, forceUnlock: boolean): Promise<void> {
    const cid = s.conversationId;
    const prevTitle = s.liveTitle;
    const prevLocked = s.locked;
    const payload: SyncQueuePayload = {
      kind: 'manual-update',
      items: [{ conversationId: cid, title, ...(forceUnlock ? { forceUnlock: true } : {}) }],
    };
    const res = await dispatchSyncQueue(bridge, latestState, latestCanMessage, payload, label, refreshOpts());
    pendingOverwrite = null;
    const msg = latestCanMessage
      ? (res.syncTriggered ? '标题已更新' : '标题已保存，待触发同步')
      : '标题已保存，下轮对话自动写入';
    bridge.notify(msg, !latestCanMessage || res.syncTriggered ? 'ok' : 'info', {
      undoLabel: '撤销',
      onUndo: () =>
        undoQueuedSync(
          bridge,
          () => latestState,
          latestCanMessage,
          res.jobId,
          cid,
          (cur) => !cur || (cur.liveTitle ?? '') !== (prevTitle ?? '') || cur.locked !== prevLocked,
          [{ conversationId: cid, title: prevTitle ?? '', locked: prevLocked, forceUnlock: true }],
          undefined,
          refreshOpts()
        ),
    });
  }

  function requestRename(s: EnrichedSession, title: string, label: string, triggerBtn: HTMLElement | null): void {
    const clean = title.trim();
    if (!clean) return;
    if (s.locked) {
      pendingOverwrite = { cid: s.conversationId, title: clean, label };
      renderListOnly();
      return;
    }
    void withBusy(`apply:${s.conversationId}`, triggerBtn, async () => {
      try {
        await executeRename(s, clean, label, false);
      } catch (err) {
        bridge.notify(`更新标题失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
      }
    });
  }

  function toggleBoolSync(
    s: EnrichedSession,
    field: 'pinned' | 'starred' | 'archived',
    busyPrefix: string,
    trueMsg: string,
    falseMsg: string,
    btn: HTMLElement
  ): void {
    const cid = s.conversationId;
    const prevVal = s[field];
    const nextVal = !prevVal;
    const label = nextVal ? trueMsg : falseMsg;
    void withBusy(`${busyPrefix}:${cid}`, btn, async () => {
      try {
        const res = await dispatchSyncQueue(
          bridge,
          latestState,
          latestCanMessage,
          { kind: 'manual-update', items: [{ conversationId: cid, [field]: nextVal }] },
          label,
          refreshOpts()
        );
        const msg = latestCanMessage
          ? (res.syncTriggered ? label : `${label}已保存，待触发同步`)
          : `${label}已保存，下轮对话自动写入`;
        bridge.notify(msg, !latestCanMessage || res.syncTriggered ? 'ok' : 'info', {
          undoLabel: '撤销',
          onUndo: () =>
            undoQueuedSync(
              bridge,
              () => latestState,
              latestCanMessage,
              res.jobId,
              cid,
              (cur) => (cur ? cur[field] !== prevVal : true),
              [{ conversationId: cid, [field]: prevVal }],
              undefined,
              refreshOpts()
            ),
        });
      } catch (err) {
        bridge.notify(`${label}失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
      }
    });
  }

  function bindEvents(container: HTMLElement): void {
    container.addEventListener('input', (e) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (target.dataset.role === 'aux-search') {
        query = (target as HTMLInputElement).value;
        runSearch(query);
      } else if (target.dataset.role === 'outcome-input' && target.dataset.cid) {
        debouncedSaveOutcome(target.dataset.cid, (target as HTMLInputElement).value);
      }
    });

    container.addEventListener(
      'blur',
      (e) => {
        const target = e.target as HTMLElement | null;
        if (target?.dataset.role === 'outcome-input' && target.dataset.cid) {
          void saveOutcome(target.dataset.cid, (target as HTMLInputElement).value);
        }
      },
      true
    );

    container.addEventListener('keydown', (e) => {
      const target = e.target as HTMLElement | null;
      if (e.key === 'Enter' && target?.dataset.role === 'title-input' && target.dataset.cid) {
        e.preventDefault();
        const s = findSession(target.dataset.cid);
        if (s) requestRename(s, (target as HTMLInputElement).value, '应用标题', null);
      }
    });

    container.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const cid = btn.dataset.cid ?? '';

      if (act === 'aux-refresh') {
        void withBusy('aux:refresh', btn, refreshActive);
        return;
      }
      if (act === 'retry-failed' || act === 'dismiss-failed') {
        const action = act === 'retry-failed' ? 'retry_all' : 'dismiss_failed';
        void withBusy('banner', btn, async () => {
          try {
            await handleFailedJobsAction(bridge, latestState, latestCanMessage, action, refreshOpts());
          } catch (err) {
            bridge.notify(`操作失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
          }
        });
        return;
      }

      const s = findSession(cid);
      if (!s) return;

      if (act === 'copy-title') {
        const input = container.querySelector<HTMLInputElement>(
          `[data-role="title-input"][data-cid="${escapeSelector(cid)}"]`
        );
        const text = input?.value.trim() || s.liveTitle || s.candidates?.[0] || '';
        void bridge.copyToClipboard(text, '会话标题');
      } else if (act === 'apply-title') {
        const input = container.querySelector<HTMLInputElement>(
          `[data-role="title-input"][data-cid="${escapeSelector(cid)}"]`
        );
        requestRename(s, input?.value ?? '', '应用标题', btn);
      } else if (act === 'pick-chip' && btn.dataset.title) {
        const input = container.querySelector<HTMLInputElement>(
          `[data-role="title-input"][data-cid="${escapeSelector(cid)}"]`
        );
        if (input) input.value = btn.dataset.title;
        requestRename(s, btn.dataset.title, '采纳候选标题', btn);
      } else if (act === 'confirm-overwrite' && pendingOverwrite?.cid === cid) {
        const pending = pendingOverwrite;
        void withBusy(`apply:${cid}`, btn, async () => {
          try {
            await executeRename(s, pending.title, pending.label, true);
          } catch (err) {
            bridge.notify(`覆盖标题失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
          }
        });
      } else if (act === 'cancel-overwrite') {
        pendingOverwrite = null;
        renderListOnly();
      } else if (act === 'toggle-pin') {
        toggleBoolSync(s, 'pinned', 'pin', '已置顶', '已取消置顶', btn);
      } else if (act === 'toggle-star') {
        toggleBoolSync(s, 'starred', 'star', '已标星', '已取消标星', btn);
      } else if (act === 'toggle-arch') {
        toggleBoolSync(s, 'archived', 'arch', '已归档', '已恢复归档', btn);
      } else if (act === 'toggle-lock') {
        const prevLocked = s.locked;
        const nextLocked = !prevLocked;
        void withBusy(`lock:${cid}`, btn, async () => {
          try {
            await bridge.callTool('compass_save_local_meta', { conversationId: cid, locked: nextLocked });
            await refreshActive();
            bridge.notify(nextLocked ? '已锁定，禁止自动改名' : '已解锁，允许自动改名', 'ok', {
              undoLabel: '撤销',
              onUndo: async () => {
                await bridge.callTool('compass_save_local_meta', { conversationId: cid, locked: prevLocked });
                await refreshActive();
              },
            });
          } catch (err) {
            bridge.notify(`锁定切换失败: ${err instanceof Error ? err.message : String(err)}`, 'err');
          }
        });
      }
    });
  }

  let bound = false;

  return {
    render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void {
      rootEl = container;
      latestState = state;
      latestCanMessage = canMessage;
      syncSearchResults(state);
      if (!bound) {
        bound = true;
        bindEvents(container);
      }
      if (!container.querySelector('[data-role="aux-search"]')) {
        container.innerHTML = `
          <div class="sc-omnibox">
            <input class="sc-input" data-role="aux-search" value="${escapeHtml(query)}" placeholder="快搜标题 / 文件 / 分支 / 单号 / 结论..." />
            <button type="button" class="sc-btn" data-act="aux-refresh" title="刷新会话">刷新</button>
          </div>
          <div data-role="aux-banner-wrap"></div>
          <div class="sc-aux-list" data-role="aux-list-wrap"></div>
        `;
      }
      renderListOnly();
    },
  };
}
