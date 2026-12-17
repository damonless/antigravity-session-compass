import {
  BootstrapState,
  EnrichedSession,
  QueueSyncResult,
  SearchSessionsResult,
  SyncQueuePayload,
  UiBridge,
  debounce,
  escapeHtml,
  formatRelTime,
  truncateText,
} from './types.js';

export interface AuxController {
  render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void;
}

export function createAuxController(bridge: UiBridge): AuxController {
  let query = '';
  let searchResults: EnrichedSession[] | null = null;
  let lastCommandBanner = '';
  let latestState: BootstrapState | null = null;
  let latestCanMessage = false;
  let rootEl: HTMLElement | null = null;
  const savedOutcomeMap = new Map<string, string>();

  function activeSessions(state: BootstrapState): EnrichedSession[] {
    if (query.trim() && searchResults) return searchResults;
    const sorted = [...state.sessions].sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      return b.updatedAt.localeCompare(a.updatedAt);
    });
    return sorted.slice(0, 20);
  }

  function renderBanner(state: BootstrapState, canMessage: boolean): string {
    const parts: string[] = [];
    if (state.pendingJobs.length > 0) {
      const totalItems = state.pendingJobs.reduce((acc, j) => acc + (j.itemCount || 0), 0);
      parts.push(`
        <div class="sc-banner">
          <span>待同步队列：<strong>${state.pendingJobs.length}</strong> 批（${totalItems} 项）</span>
          <div class="sc-row">
            <button class="sc-btn sc-btn-primary sc-btn-xs" data-act="drain-queue">
              ${canMessage ? '一键同步队列' : '复制同步命令'}
            </button>
          </div>
        </div>
      `);
    }
    if (!canMessage && lastCommandBanner) {
      parts.push(`
        <div class="sc-banner">
          <code>${escapeHtml(lastCommandBanner)}</code>
          <button class="sc-btn sc-btn-xs" data-act="copy-cmd">复制命令</button>
        </div>
      `);
    }
    return parts.join('');
  }

  function renderCard(s: EnrichedSession): string {
    const id = escapeHtml(s.conversationId);
    const titleVal = s.liveTitle || s.candidates?.[0] || '';
    const chips = (s.candidates ?? []).slice(0, 3);
    const outcome = s.outcomeSummary ?? '';
    savedOutcomeMap.set(s.conversationId, outcome);

    return `
      <div class="sc-card" data-cid="${id}">
        <div class="sc-card-head">
          <div class="sc-card-meta">
            ${s.projectName ? `<span class="sc-pill">${escapeHtml(s.projectName)}</span>` : ''}
            ${s.gitBranch ? `<span class="sc-pill sc-pill-mono">${escapeHtml(s.gitBranch)}</span>` : ''}
            ${s.isLowValue ? `<span class="sc-pill sc-pill-warn">低值</span>` : ''}
            <span class="sc-muted">${escapeHtml(formatRelTime(s.updatedAt))}</span>
          </div>
          <button class="sc-btn sc-btn-xs" data-act="copy-title" data-cid="${id}" title="复制标题用于 Ctrl+K">复制 Ctrl+K</button>
        </div>

        <div class="sc-row">
          <input class="sc-input" data-role="title-input" data-cid="${id}" value="${escapeHtml(titleVal)}" placeholder="输入或点选备选标题..." />
          <button class="sc-btn sc-btn-primary sc-btn-xs" data-act="apply-title" data-cid="${id}">应用</button>
        </div>

        ${
          chips.length > 0
            ? `<div class="sc-chips">${chips
                .map(
                  (c) =>
                    `<button class="sc-chip" data-act="pick-chip" data-cid="${id}" data-title="${escapeHtml(c)}" title="${escapeHtml(c)}">${escapeHtml(truncateText(c, 42))}</button>`
                )
                .join('')}</div>`
            : ''
        }

        <div class="sc-row" style="justify-content: space-between;">
          <div class="sc-row">
            <button class="sc-btn sc-btn-xs sc-btn-icon ${s.pinned ? 'active' : ''}" data-act="toggle-pin" data-cid="${id}" title="置顶到侧栏顶部">📌</button>
            <button class="sc-btn sc-btn-xs sc-btn-icon ${s.starred ? 'active' : ''}" data-act="toggle-star" data-cid="${id}" title="标星">⭐</button>
            <button class="sc-btn sc-btn-xs sc-btn-icon ${s.archived ? 'active' : ''}" data-act="toggle-arch" data-cid="${id}" title="归档">📦</button>
            <button class="sc-btn sc-btn-xs sc-btn-icon ${s.locked ? 'active' : ''}" data-act="toggle-lock" data-cid="${id}" title="锁定禁止自动改名">🔒</button>
          </div>
          <span class="sc-muted">${escapeHtml(truncateText(s.firstPrompt, 28))}</span>
        </div>

        <div class="sc-meta-note">
          <input class="sc-input" data-role="outcome-input" data-cid="${id}" value="${escapeHtml(outcome)}" placeholder="1 句人话结论（300ms 自动存本地 FTS5）" />
          <span class="sc-save-hint" data-save-hint="${id}"></span>
        </div>
      </div>
    `;
  }

  function renderListOnly(): void {
    if (!rootEl || !latestState) return;
    const listWrap = rootEl.querySelector<HTMLElement>('[data-role="aux-list-wrap"]');
    const bannerWrap = rootEl.querySelector<HTMLElement>('[data-role="aux-banner-wrap"]');
    if (bannerWrap) bannerWrap.innerHTML = renderBanner(latestState, latestCanMessage);
    if (!listWrap) return;
    const items = activeSessions(latestState);
    listWrap.innerHTML =
      items.length > 0
        ? items.map(renderCard).join('')
        : '<div class="sc-empty">暂无匹配会话</div>';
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
      bridge.notify(`检索失败: ${(err as Error).message}`, 'err');
    }
  }, 220);

  async function saveOutcome(cid: string, value: string): Promise<void> {
    if (savedOutcomeMap.get(cid) === value) return;
    const hint = rootEl?.querySelector<HTMLElement>(`[data-save-hint="${CSS.escape(cid)}"]`);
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
      bridge.notify(`保存结论失败: ${(err as Error).message}`, 'err');
    }
  }

  const debouncedSaveOutcome = debounce((cid: string, val: string) => {
    void saveOutcome(cid, val);
  }, 300);

  async function queueManualSync(payload: SyncQueuePayload, label: string): Promise<void> {
    try {
      const res = await bridge.callTool<QueueSyncResult>('compass_queue_sync', payload as unknown as Record<string, unknown>);
      const cmd = res.drainCommand || res.command || latestState?.syncCommands.drainCommand || '';
      if (latestCanMessage) {
        await bridge.sendSyncCommand(cmd, label);
        await bridge.refreshState();
      } else {
        lastCommandBanner = cmd;
        bridge.notify(`${label} 已入队，请复制命令执行同步`, 'ok');
        await bridge.refreshState();
      }
    } catch (err) {
      bridge.notify(`入队失败: ${(err as Error).message}`, 'err');
    }
  }

  function findSession(cid: string): EnrichedSession | undefined {
    const fromSearch = searchResults?.find((x) => x.conversationId === cid);
    if (fromSearch) return fromSearch;
    return latestState?.sessions.find((x) => x.conversationId === cid);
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
        const title = (target as HTMLInputElement).value.trim();
        if (title) {
          void queueManualSync(
            { kind: 'manual-update', items: [{ conversationId: target.dataset.cid, title, forceUnlock: true }] },
            '应用标题'
          );
        }
      }
    });

    container.addEventListener('click', (e) => {
      const btn = (e.target as HTMLElement | null)?.closest<HTMLElement>('[data-act]');
      if (!btn) return;
      const act = btn.dataset.act;
      const cid = btn.dataset.cid ?? '';

      if (act === 'aux-refresh') {
        void bridge.refreshState({ query: query.trim() || undefined });
        return;
      }
      if (act === 'drain-queue' && latestState) {
        const cmd = latestState.syncCommands.drainCommand;
        if (latestCanMessage) {
          void bridge.sendSyncCommand(cmd, '排空同步队列');
        } else {
          lastCommandBanner = cmd;
          void bridge.copyToClipboard(cmd, '同步命令');
          renderListOnly();
        }
        return;
      }
      if (act === 'copy-cmd' && lastCommandBanner) {
        void bridge.copyToClipboard(lastCommandBanner, '同步命令');
        return;
      }
      const s = findSession(cid);
      if (!s) return;

      if (act === 'copy-title') {
        const input = container.querySelector<HTMLInputElement>(`[data-role="title-input"][data-cid="${CSS.escape(cid)}"]`);
        const text = input?.value.trim() || s.liveTitle || s.candidates?.[0] || '';
        void bridge.copyToClipboard(text, '会话标题');
      } else if (act === 'apply-title') {
        const input = container.querySelector<HTMLInputElement>(`[data-role="title-input"][data-cid="${CSS.escape(cid)}"]`);
        const title = input?.value.trim() ?? '';
        if (!title) return;
        void queueManualSync(
          { kind: 'manual-update', items: [{ conversationId: cid, title, forceUnlock: true }] },
          '应用标题'
        );
      } else if (act === 'pick-chip') {
        const title = btn.dataset.title ?? '';
        if (!title) return;
        const input = container.querySelector<HTMLInputElement>(`[data-role="title-input"][data-cid="${CSS.escape(cid)}"]`);
        if (input) input.value = title;
        void queueManualSync(
          { kind: 'manual-update', items: [{ conversationId: cid, title, forceUnlock: true }] },
          '采纳候选标题'
        );
      } else if (act === 'toggle-pin') {
        void queueManualSync(
          { kind: 'manual-update', items: [{ conversationId: cid, pinned: !s.pinned }] },
          s.pinned ? '取消置顶' : '置顶会话'
        );
      } else if (act === 'toggle-star') {
        void queueManualSync(
          { kind: 'manual-update', items: [{ conversationId: cid, starred: !s.starred }] },
          s.starred ? '取消标星' : '标星会话'
        );
      } else if (act === 'toggle-arch') {
        void queueManualSync(
          { kind: 'manual-update', items: [{ conversationId: cid, archived: !s.archived }] },
          s.archived ? '取消归档' : '归档会话'
        );
      } else if (act === 'toggle-lock') {
        void bridge
          .callTool('compass_save_local_meta', { conversationId: cid, locked: !s.locked })
          .then(() => bridge.refreshState({ query: query.trim() || undefined }))
          .catch((err: Error) => bridge.notify(`锁定切换失败: ${err.message}`, 'err'));
      }
    });
  }

  let bound = false;

  return {
    render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void {
      rootEl = container;
      latestState = state;
      latestCanMessage = canMessage;
      if (!bound) {
        bound = true;
        bindEvents(container);
      }
      if (!container.querySelector('[data-role="aux-search"]')) {
        container.innerHTML = `
          <div class="sc-omnibox">
            <input class="sc-input" data-role="aux-search" value="${escapeHtml(query)}" placeholder="快搜标题 / 文件 / 分支 / 单号 / 结论..." />
            <button class="sc-btn" data-act="aux-refresh" title="刷新会话">刷新</button>
          </div>
          <div data-role="aux-banner-wrap"></div>
          <div class="sc-aux-list" data-role="aux-list-wrap"></div>
        `;
      }
      renderListOnly();
    },
  };
}
