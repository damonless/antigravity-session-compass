import {
  AiPolishItemResult, BootstrapState, EnrichedSession, GlobalTab, QueueSyncResult,
  RenameRulesConfig, SandboxPreviewResult, SearchSessionsResult, SessionFilter,
  UiBridge, debounce, escapeHtml, formatRelTime, truncateText,
} from './types.js';

export interface GlobalController {
  render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void;
}

const FILTERS: Array<[SessionFilter, string]> = [
  ['all', '全部'], ['active', '活态'], ['archived', '已归档'],
  ['low_value', '低值'], ['locked', '已锁定'], ['unnamed', '未命名'],
];
const TABS: Array<[GlobalTab, string]> = [
  ['search', '全维检索与总览'], ['batch', '批量改名与 AI 润色'],
  ['rules', '规则编辑器与沙盒试跑'], ['snapshots', '快照与精准回滚'],
];

export function createGlobalController(bridge: UiBridge): GlobalController {
  let activeTab: GlobalTab = 'search', searchQuery = '', filter: SessionFilter = 'all', projectId = '';
  let searchResults: EnrichedSession[] | null = null, lastElapsedMs: number | null = null;
  let selectedIds = new Set<string>(), inspectedId = '', ruleMode: 'form' | 'json' = 'form';
  let draftRules: RenameRulesConfig | null = null, draftRulesJson = '';
  let sandboxResult: SandboxPreviewResult | null = null, expandedSnapId = '', queueBanner = '';
  let latestState: BootstrapState | null = null, latestCanMessage = false, rootEl: HTMLElement | null = null;
  const proposedTitles = new Map<string, string>(), aiPolishedIds = new Set<string>();
  const savedOutcomeMap = new Map<string, string>(), rollbackChecked = new Map<string, Set<string>>();

  function ensureDraft(state: BootstrapState): RenameRulesConfig {
    if (!draftRules) {
      draftRules = structuredClone(state.rules);
      draftRulesJson = JSON.stringify(draftRules, null, 2);
    }
    return draftRules;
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

  const btn = (act: string, label: string, extra = '', cls = ''): string =>
    `<button class="sc-btn ${cls}" data-gact="${act}" ${extra}>${label}</button>`;
  const proposedFor = (s: EnrichedSession): string =>
    proposedTitles.get(s.conversationId) ?? s.candidates?.[0] ?? s.liveTitle ?? '';

  function renderQueueBanner(state: BootstrapState): string {
    if (!queueBanner && state.pendingJobs.length === 0) return '';
    const cmd = queueBanner || state.syncCommands.drainCommand;
    const count = state.pendingJobs.reduce((acc, j) => acc + (j.itemCount || 0), 0);
    return `<div class="sc-banner"><span>待同步队列：<strong>${state.pendingJobs.length}</strong> 批（${count} 项）· <code>${escapeHtml(cmd)}</code></span><div class="sc-row">${latestCanMessage ? `<button class="sc-btn sc-btn-primary sc-btn-xs" data-gact="send-drain">立即同步</button>` : ''}<button class="sc-btn sc-btn-xs" data-gact="copy-drain">复制命令</button></div></div>`;
  }

  const filterBarHtml = (): string =>
    FILTERS.map(([id, label]) =>
      `<button class="sc-btn sc-btn-xs ${filter === id ? 'sc-btn-primary' : ''}" data-gact="set-filter" data-filter="${id}">${label}</button>`
    ).join('');

  function renderSearchResults(rows: EnrichedSession[]): string {
    if (rows.length === 0) return '<div class="sc-empty">无匹配会话</div>';
    return rows.slice(0, 60).map((s) => {
      const id = escapeHtml(s.conversationId);
      const outcome = s.outcomeSummary ?? '';
      savedOutcomeMap.set(s.conversationId, outcome);
      return `<div class="sc-card">
        <div class="sc-card-head">
          <div class="sc-card-meta">
            <strong>${escapeHtml(s.liveTitle || '(未命名会话)')}</strong>
            ${s.projectName ? `<span class="sc-pill">${escapeHtml(s.projectName)}</span>` : ''}${s.gitBranch ? `<span class="sc-pill sc-pill-mono">${escapeHtml(s.gitBranch)}</span>` : ''}
            ${s.locked ? '<span class="sc-pill sc-pill-ok">🔒 已锁</span>' : ''}${s.archived ? '<span class="sc-pill">已归档</span>' : ''}${s.isLowValue ? '<span class="sc-pill sc-pill-warn">低值</span>' : ''}
            <span class="sc-muted">${escapeHtml(formatRelTime(s.updatedAt))}</span>
          </div>
          <div class="sc-row">
            ${btn('copy-title', '复制 Ctrl+K', `data-cid="${id}"`, 'sc-btn-xs')}
            ${btn('toggle-lock', s.locked ? '解锁' : '锁定', `data-cid="${id}"`, `sc-btn-xs ${s.locked ? 'sc-btn-primary' : ''}`)}
            ${btn('queue-pin', s.pinned ? '取消置顶' : '📌置顶', `data-cid="${id}"`, 'sc-btn-xs')}
            ${btn('queue-arch', s.archived ? '恢复' : '📦归档', `data-cid="${id}"`, 'sc-btn-xs')}
          </div>
        </div>
        <div class="sc-card-meta">
          ${s.entities.slice(0, 4).map((e) => `<span class="sc-pill sc-pill-mono">${escapeHtml(e)}</span>`).join('')}
          ${s.touchedFiles.slice(0, 4).map((f) => `<span class="sc-pill sc-pill-mono">${escapeHtml(f)}</span>`).join('')}
          ${s.tags.slice(0, 3).map((t) => `<span class="sc-pill">#${escapeHtml(t)}</span>`).join('')}
        </div>
        ${s.firstPrompt ? `<div class="sc-muted">${escapeHtml(truncateText(s.firstPrompt, 140))}</div>` : ''}
        <div class="sc-meta-note">
          <input class="sc-input" data-grole="outcome-input" data-cid="${id}" value="${escapeHtml(outcome)}" placeholder="1 句人话结论（300ms 自动存本地）..." />
          <span class="sc-save-hint" data-gsave-hint="${id}"></span>
        </div>
      </div>`;
    }).join('');
  }

  function renderSearchTab(state: BootstrapState): string {
    const rows = filteredSessions(state);
    const stat = `${lastElapsedMs !== null ? `${lastElapsedMs.toFixed(1)}ms · ` : ''}${rows.length} 条`;
    return `<div class="sc-toolbar">
        <input class="sc-input" style="flex:1;min-width:200px;" data-grole="search-input" value="${escapeHtml(searchQuery)}" placeholder="FTS5 全维检索（标题 / 文件名 / 分支 / 单号 / 结论）..." />
        <select class="sc-select" style="width:auto;min-width:140px;" data-grole="project-select"><option value="">全部项目 (${state.sessions.length})</option>${state.projects.map((p) => `<option value="${escapeHtml(p.id)}" ${projectId === p.id ? 'selected' : ''}>${escapeHtml(p.name)} (${p.count})</option>`).join('')}</select>
        <button class="sc-btn" data-gact="refresh-all">刷新</button><span class="sc-muted" data-grole="search-stat">${escapeHtml(stat)}</span>
      </div>
      <div class="sc-toolbar" data-grole="filter-bar">${filterBarHtml()}</div>
      <div data-grole="search-results" style="display:flex;flex-direction:column;gap:8px;">${renderSearchResults(rows)}</div>`;
  }

  function renderBatchTab(state: BootstrapState): string {
    const list = state.sessions.slice(0, 80);
    if (!inspectedId && list[0]) inspectedId = list[0].conversationId;
    const active = list.find((s) => s.conversationId === inspectedId) ?? list[0];
    const chips = active ? (active.candidates ?? []).slice(0, 4) : [];
    return `<div class="sc-toolbar">
        <button class="sc-btn" data-gact="smart-select">智能勾选（未锁·非低值）</button>
        <button class="sc-btn" data-gact="clear-select">全不选</button>
        <button class="sc-btn" data-gact="ai-polish" ${selectedIds.size === 0 ? 'disabled' : ''}>AI 批量润色 (${selectedIds.size})</button>
        <button class="sc-btn sc-btn-primary" data-gact="queue-batch" ${selectedIds.size === 0 ? 'disabled' : ''}>加入同步队列 (${selectedIds.size})</button>
      </div>
      <div class="sc-split">
        <div class="sc-panel" style="max-height:66vh;overflow:auto;">
          <table class="sc-table"><thead><tr><th></th><th>当前标题</th><th>建议新标题</th><th>状态</th></tr></thead><tbody>
            ${list.map((s) => `<tr class="${active?.conversationId === s.conversationId ? 'selected' : ''} ${s.locked || s.isLowValue ? 'dimmed' : ''}" data-gact="inspect-row" data-cid="${escapeHtml(s.conversationId)}">
              <td><input type="checkbox" data-grole="batch-check" data-cid="${escapeHtml(s.conversationId)}" ${selectedIds.has(s.conversationId) ? 'checked' : ''} ${s.locked ? 'disabled' : ''} /></td>
              <td>${escapeHtml(truncateText(s.liveTitle || '(未命名)', 34))}</td>
              <td>${escapeHtml(truncateText(proposedFor(s), 38))}</td>
              <td>${s.locked ? '<span class="sc-pill sc-pill-ok">🔒</span>' : ''}${s.isLowValue ? '<span class="sc-pill sc-pill-warn">低值</span>' : ''}${aiPolishedIds.has(s.conversationId) ? '<span class="sc-pill">AI</span>' : ''}</td>
            </tr>`).join('')}
          </tbody></table>
        </div>
        <div class="sc-panel">${!active ? '<div class="sc-empty">暂无可选会话</div>' : `
          <div class="sc-field" style="margin-bottom:8px;">
            <label>检查器 · ${escapeHtml(active.projectName || '未分组')} ${active.gitBranch ? `· ${escapeHtml(active.gitBranch)}` : ''}</label>
            <input class="sc-input" data-grole="inspector-title" data-cid="${escapeHtml(active.conversationId)}" value="${escapeHtml(proposedFor(active))}" />
          </div>
          <div class="sc-chips" style="margin-bottom:8px;">
            ${chips.map((c) => `<button class="sc-chip" data-gact="pick-insp-chip" data-cid="${escapeHtml(active.conversationId)}" data-title="${escapeHtml(c)}">${escapeHtml(truncateText(c, 48))}</button>`).join('')}
          </div>
          <div class="sc-field" style="margin-bottom:6px;"><label>首问摘要</label><div class="sc-muted">${escapeHtml(truncateText(active.firstPrompt || '(空)', 220))}</div></div>
          <div class="sc-field" style="margin-bottom:6px;"><label>人话结论</label><div class="sc-muted">${escapeHtml(active.outcomeSummary || '(未填写)')}</div></div>
          <div class="sc-field"><label>涉及文件 / 实体</label><div class="sc-card-meta">${[...active.entities, ...active.touchedFiles].slice(0, 8).map((x) => `<span class="sc-pill sc-pill-mono">${escapeHtml(x)}</span>`).join('') || '<span class="sc-muted">无</span>'}</div></div>`}
        </div>
      </div>`;
  }

  function renderRulesTab(state: BootstrapState): string {
    const r = ensureDraft(state);
    const aliasText = Object.entries(r.projectAliases ?? {}).map(([k, v]) => `${k}=${v}`).join('\n');
    const formHtml = `<div class="sc-panel sc-form-grid">
      <div class="sc-field"><label>defaultFormat</label><input class="sc-input" data-grole="rule-default-format" value="${escapeHtml(r.defaultFormat)}" /></div>
      <div class="sc-field"><label>选项开关</label><div class="sc-row" style="gap:12px;padding-top:4px;">
        <label><input type="checkbox" data-grole="rule-preserve" ${r.preserveExistingTag ? 'checked' : ''} /> preserveExistingTag</label>
        <label><input type="checkbox" data-grole="rule-branch" ${r.includeGitBranch ? 'checked' : ''} /> includeGitBranch</label>
      </div></div>
      <div class="sc-field"><label>projectAliases（每行 key=alias）</label><textarea class="sc-textarea" rows="5" data-grole="rule-aliases">${escapeHtml(aliasText)}</textarea></div>
      <div class="sc-field"><label>multiRepoRules (${r.multiRepoRules.length}) <button class="sc-btn sc-btn-xs" data-gact="add-repo-rule">+ 新增</button></label>
        <div style="display:flex;flex-direction:column;gap:6px;max-height:170px;overflow:auto;">
          ${r.multiRepoRules.map((mr, i) => `<div class="sc-card" style="padding:6px;"><div class="sc-row">
            <input class="sc-input" data-grole="mr-id" data-idx="${i}" value="${escapeHtml(mr.id)}" placeholder="id" />
            <input class="sc-input" data-grole="mr-name" data-idx="${i}" value="${escapeHtml(mr.displayName)}" placeholder="displayName" />
            <button class="sc-btn sc-btn-xs" data-gact="del-repo-rule" data-idx="${i}">删</button>
          </div>
          <input class="sc-input" data-grole="mr-models" data-idx="${i}" value="${escapeHtml(mr.modelMatchers.join(', '))}" placeholder="modelMatchers（逗号分隔）" />
          <input class="sc-input" data-grole="mr-branches" data-idx="${i}" value="${escapeHtml(mr.branchRegexes.join(', '))}" placeholder="branchRegexes（逗号分隔）" /></div>`).join('')}
        </div>
      </div></div>`;
    const sandboxHtml = sandboxResult ? `<div class="sc-panel">
      <div style="margin-bottom:6px;"><strong>沙盒试跑结果（共 ${sandboxResult.total} 条，命中变更 ${sandboxResult.changedCount} 条 · 零写盘）</strong></div>
      <table class="sc-table"><thead><tr><th>项目</th><th>旧标题</th><th>建议新标题</th><th>命中原因</th></tr></thead><tbody>
        ${sandboxResult.rows.map((row) => `<tr><td>${escapeHtml(row.projectName || '-')}</td><td>${escapeHtml(row.currentTitle ?? '(空)')}</td><td><strong>${escapeHtml(row.suggestedTitle ?? '(不变)')}</strong></td><td><span class="sc-pill">${escapeHtml(row.matchedRuleId ?? (row.preservedExisting ? 'preserved' : row.isLowValue ? 'low-value' : row.changed ? 'rule' : 'unchanged'))}</span></td></tr>`).join('')}
      </tbody></table></div>` : '';
    return `<div class="sc-toolbar">
        <button class="sc-btn ${ruleMode === 'form' ? 'sc-btn-primary' : ''}" data-gact="rule-mode" data-mode="form">可视化表单</button>
        <button class="sc-btn ${ruleMode === 'json' ? 'sc-btn-primary' : ''}" data-gact="rule-mode" data-mode="json">JSON 源码</button>
        <button class="sc-btn sc-btn-primary" data-gact="save-rules">保存规则</button>
        <button class="sc-btn" data-gact="import-legacy" title="${escapeHtml(state.legacyRulesPath)}">${state.legacyRulesAvailable ? '导入旧版 v2 规则' : '导入旧版规则'}</button>
        <button class="sc-btn" data-gact="run-sandbox">沙盒试跑 (20条)</button>
      </div>
      ${state.rulesWarning ? `<div class="sc-toast err">${escapeHtml(state.rulesWarning)}</div>` : ''}
      ${ruleMode === 'json' ? `<textarea class="sc-textarea" rows="13" data-grole="rules-json">${escapeHtml(draftRulesJson)}</textarea>` : formHtml}
      ${sandboxHtml}`;
  }

  function renderSnapshotsTab(state: BootstrapState): string {
    const snaps = state.snapshots.slice(0, 15);
    if (snaps.length === 0) return '<div class="sc-empty">暂无改名快照记录</div>';
    return snaps.map((snap) => {
      const sid = escapeHtml(snap.snapshotId);
      const open = expandedSnapId === snap.snapshotId;
      const checked = rollbackChecked.get(snap.snapshotId) ?? new Set<string>();
      return `<div class="sc-card">
        <div class="sc-card-head">
          <div class="sc-card-meta"><strong class="sc-pill-mono">${sid}</strong><span class="sc-muted">${escapeHtml(formatRelTime(snap.createdAt))} · ${snap.entryCount} 条</span></div>
          <div class="sc-row">
            <button class="sc-btn sc-btn-xs" data-gact="toggle-snap" data-sid="${sid}">${open ? '收起' : '展开逐条'}</button>
            <button class="sc-btn sc-btn-primary sc-btn-xs" data-gact="queue-rollback" data-sid="${sid}" ${checked.size === 0 ? 'disabled' : ''}>回滚选中 (${checked.size})</button>
          </div>
        </div>
        ${open ? `<table class="sc-table"><thead><tr><th><input type="checkbox" data-grole="snap-all" data-sid="${sid}" /></th><th>原标题（将恢复）</th><th>改后标题</th></tr></thead><tbody>
          ${snap.entries.map((e) => `<tr>
            <td><input type="checkbox" data-grole="snap-item" data-sid="${sid}" data-cid="${escapeHtml(e.conversationId)}" ${checked.has(e.conversationId) ? 'checked' : ''} /></td>
            <td>${escapeHtml(e.prevTitle || '(空)')}</td><td>${escapeHtml(e.newTitle || '(空)')}</td>
          </tr>`).join('')}
        </tbody></table>` : ''}
      </div>`;
    }).join('');
  }

  function renderBody(preserveControls = false): void {
    if (!rootEl || !latestState) return;
    const body = rootEl.querySelector<HTMLElement>('[data-grole="body"]');
    const banner = rootEl.querySelector<HTMLElement>('[data-grole="banner"]');
    if (banner) banner.innerHTML = renderQueueBanner(latestState);
    if (!body) return;
    if (activeTab === 'search') {
      const resEl = body.querySelector<HTMLElement>('[data-grole="search-results"]');
      if (preserveControls && resEl) {
        const rows = filteredSessions(latestState);
        resEl.innerHTML = renderSearchResults(rows);
        const stat = body.querySelector<HTMLElement>('[data-grole="search-stat"]');
        if (stat) stat.textContent = `${lastElapsedMs !== null ? `${lastElapsedMs.toFixed(1)}ms · ` : ''}${rows.length} 条`;
        const fbar = body.querySelector<HTMLElement>('[data-grole="filter-bar"]');
        if (fbar) fbar.innerHTML = filterBarHtml();
        return;
      }
      body.innerHTML = renderSearchTab(latestState);
    } else if (activeTab === 'batch') body.innerHTML = renderBatchTab(latestState);
    else if (activeTab === 'rules') body.innerHTML = renderRulesTab(latestState);
    else body.innerHTML = renderSnapshotsTab(latestState);
  }

  const debouncedSearch = debounce(async (q: string) => {
    const trimmed = q.trim();
    if (!trimmed) { searchResults = null; lastElapsedMs = null; renderBody(true); return; }
    try {
      const res = await bridge.callTool<SearchSessionsResult>('compass_search_sessions', { query: trimmed, includeArchived: true, limit: 60 });
      searchResults = res.sessions ?? [];
      lastElapsedMs = typeof res.elapsedMs === 'number' ? res.elapsedMs : null;
      renderBody(true);
    } catch (err) {
      bridge.notify(`检索失败: ${(err as Error).message}`, 'err');
    }
  }, 220);

  async function saveOutcome(cid: string, val: string): Promise<void> {
    if (savedOutcomeMap.get(cid) === val) return;
    const hint = rootEl?.querySelector<HTMLElement>(`[data-gsave-hint="${CSS.escape(cid)}"]`);
    if (hint) hint.textContent = '保存中';
    try {
      const res = await bridge.callTool<{ ok: boolean; session: EnrichedSession }>('compass_save_local_meta', { conversationId: cid, outcomeSummary: val });
      savedOutcomeMap.set(cid, val);
      const t = latestState?.sessions.find((x) => x.conversationId === cid);
      if (t && res.session) t.outcomeSummary = res.session.outcomeSummary;
      if (hint) hint.textContent = '已存';
    } catch (err) {
      if (hint) hint.textContent = '失败';
      bridge.notify(`保存失败: ${(err as Error).message}`, 'err');
    }
  }

  const debouncedOutcome = debounce((cid: string, val: string) => { void saveOutcome(cid, val); }, 300);
  const currentRulesJson = (): string => (ruleMode === 'json' ? draftRulesJson : JSON.stringify(draftRules, null, 2));

  async function queueAndNotify(payload: Record<string, unknown>, label: string): Promise<void> {
    const res = await bridge.callTool<QueueSyncResult>('compass_queue_sync', payload);
    queueBanner = res.drainCommand || res.command || latestState?.syncCommands.drainCommand || '';
    bridge.notify(`${label} 已入队（待同步 ${res.pendingCount} 批）`, 'ok');
    await bridge.refreshState();
  }

  function handleInput(el: HTMLElement): void {
    const role = el.dataset.grole;
    if (role === 'search-input') { searchQuery = (el as HTMLInputElement).value; debouncedSearch(searchQuery); }
    else if (role === 'outcome-input' && el.dataset.cid) debouncedOutcome(el.dataset.cid, (el as HTMLInputElement).value);
    else if (role === 'inspector-title' && el.dataset.cid) proposedTitles.set(el.dataset.cid, (el as HTMLInputElement).value);
    else if (role === 'rules-json') draftRulesJson = (el as HTMLTextAreaElement).value;
    else if (draftRules && role === 'rule-default-format') draftRules.defaultFormat = (el as HTMLInputElement).value;
    else if (draftRules && role === 'rule-aliases') {
      const next: Record<string, string> = {};
      for (const line of (el as HTMLTextAreaElement).value.split(/\r?\n/)) {
        const idx = line.indexOf('=');
        if (idx > 0) next[line.slice(0, idx).trim()] = line.slice(idx + 1).trim();
      }
      draftRules.projectAliases = next;
    } else if (draftRules && role?.startsWith('mr-')) {
      const mr = draftRules.multiRepoRules[Number(el.dataset.idx)];
      if (!mr) return;
      const val = (el as HTMLInputElement).value;
      const list = val.split(',').map((x) => x.trim()).filter(Boolean);
      if (role === 'mr-id') mr.id = val.trim();
      else if (role === 'mr-name') mr.displayName = val;
      else if (role === 'mr-models') mr.modelMatchers = list;
      else if (role === 'mr-branches') mr.branchRegexes = list;
    }
  }

  function handleBatchClick(act: string, cid: string, btn: HTMLElement, state: BootstrapState): boolean {
    if (act === 'smart-select') { selectedIds = new Set(state.sessions.slice(0, 80).filter((s) => !s.locked && !s.isLowValue).map((s) => s.conversationId)); renderBody(); }
    else if (act === 'clear-select') { selectedIds.clear(); renderBody(); }
    else if (act === 'pick-insp-chip' && btn.dataset.title) { proposedTitles.set(cid, btn.dataset.title); renderBody(); }
    else if (act === 'ai-polish') {
      const ids = [...selectedIds].slice(0, 20);
      void bridge.callTool<{ ok: boolean; results: AiPolishItemResult[] }>('compass_ai_polish_batch', { conversationIds: ids }).then((res) => {
        for (const item of res.results ?? []) {
          if (item.title) { proposedTitles.set(item.conversationId, item.title); aiPolishedIds.add(item.conversationId); }
        }
        bridge.notify(`AI 润色完成 ${res.results?.length ?? 0} 条`, 'ok'); renderBody();
      }).catch((err: Error) => bridge.notify(`AI 润色失败: ${err.message}`, 'err'));
    } else if (act === 'queue-batch') {
      const items = [...selectedIds].map((id) => state.sessions.find((s) => s.conversationId === id))
        .filter((s): s is EnrichedSession => Boolean(s)).map((s) => ({ conversationId: s.conversationId, title: proposedFor(s) }));
      if (items.length > 0) void queueAndNotify({ kind: 'batch-rename', items }, '批量改名');
    } else return false;
    return true;
  }

  async function applyRulesResponse(p: Promise<{ ok: boolean; rules: RenameRulesConfig }>, msg: string, refresh: boolean): Promise<void> {
    try {
      const res = await p;
      draftRules = structuredClone(res.rules);
      draftRulesJson = JSON.stringify(res.rules, null, 2);
      bridge.notify(msg, 'ok');
      if (refresh) await bridge.refreshState(); else renderBody();
    } catch (err) { bridge.notify(`操作失败: ${(err as Error).message}`, 'err'); }
  }

  function handleRuleClick(act: string, btn: HTMLElement): boolean {
    if (act === 'rule-mode' && btn.dataset.mode) {
      try {
        if (btn.dataset.mode === 'json') draftRulesJson = JSON.stringify(draftRules, null, 2);
        else draftRules = JSON.parse(draftRulesJson) as RenameRulesConfig;
        ruleMode = btn.dataset.mode as 'form' | 'json'; renderBody();
      } catch (err) { bridge.notify(`JSON 解析错误: ${(err as Error).message}`, 'err'); }
    } else if (act === 'add-repo-rule' && draftRules) {
      draftRules.multiRepoRules.push({ id: `rule-${Date.now()}`, displayName: 'New Repo', modelMatchers: [], branchRegexes: [] }); renderBody();
    } else if (act === 'del-repo-rule' && draftRules) {
      draftRules.multiRepoRules.splice(Number(btn.dataset.idx), 1); renderBody();
    } else if (act === 'save-rules') {
      try {
        const jsonStr = currentRulesJson();
        draftRules = JSON.parse(jsonStr) as RenameRulesConfig; draftRulesJson = jsonStr;
        void applyRulesResponse(bridge.callTool('compass_save_rules', { rulesJson: jsonStr }), '规则已保存至 ${PLUGIN_DATA}', true);
      } catch (err) { bridge.notify(`保存规则失败: ${(err as Error).message}`, 'err'); }
    } else if (act === 'import-legacy') {
      void applyRulesResponse(bridge.callTool('compass_import_rules', {}), '已导入旧版 v2 规则', false);
    } else if (act === 'run-sandbox') {
      try {
        const jsonStr = currentRulesJson(); JSON.parse(jsonStr);
        void bridge.callTool<SandboxPreviewResult>('compass_sandbox_preview', { rulesJson: jsonStr, limit: 20 })
          .then((res) => { sandboxResult = res; renderBody(); }).catch((err: Error) => bridge.notify(`沙盒试跑失败: ${err.message}`, 'err'));
      } catch (err) { bridge.notify(`沙盒试跑失败: ${(err as Error).message}`, 'err'); }
    } else return false;
    return true;
  }

  function handleClick(btn: HTMLElement, rawTarget: HTMLElement, container: HTMLElement): void {
    if (!latestState) return;
    const act = btn.dataset.gact ?? '';
    const cid = btn.dataset.cid ?? '';
    if (handleBatchClick(act, cid, btn, latestState) || handleRuleClick(act, btn)) return;
    const s = latestState.sessions.find((x) => x.conversationId === cid);
    if (act === 'tab' && btn.dataset.tab) { activeTab = btn.dataset.tab as GlobalTab; renderShell(container); }
    else if (act === 'set-filter' && btn.dataset.filter) { filter = btn.dataset.filter as SessionFilter; renderBody(true); }
    else if (act === 'refresh-all') void bridge.refreshState();
    else if (act === 'send-drain') void bridge.sendSyncCommand(queueBanner || latestState.syncCommands.drainCommand, '同步队列');
    else if (act === 'copy-drain') void bridge.copyToClipboard(queueBanner || latestState.syncCommands.drainCommand, '同步命令');
    else if (act === 'copy-title' && s) void bridge.copyToClipboard(s.liveTitle || s.candidates?.[0] || '', '会话标题');
    else if (act === 'toggle-lock' && s) void bridge.callTool('compass_save_local_meta', { conversationId: cid, locked: !s.locked }).then(() => bridge.refreshState()).catch((err: unknown) => bridge.notify(err instanceof Error ? err.message : String(err), 'err'));
    else if (act === 'queue-pin' && s) void queueAndNotify({ kind: 'manual-update', items: [{ conversationId: cid, pinned: !s.pinned }] }, s.pinned ? '取消置顶' : '置顶');
    else if (act === 'queue-arch' && s) void queueAndNotify({ kind: 'manual-update', items: [{ conversationId: cid, archived: !s.archived }] }, s.archived ? '恢复归档' : '归档');
    else if (act === 'inspect-row' && !rawTarget.matches('input')) { inspectedId = cid; renderBody(); }
    else if (act === 'toggle-snap' && btn.dataset.sid) { expandedSnapId = expandedSnapId === btn.dataset.sid ? '' : btn.dataset.sid; renderBody(); }
    else if (act === 'queue-rollback' && btn.dataset.sid) {
      const ids = [...(rollbackChecked.get(btn.dataset.sid) ?? [])];
      if (ids.length > 0) void queueAndNotify({ kind: 'rollback', snapshotId: btn.dataset.sid, conversationIds: ids }, '快照回滚');
    }
  }

  function handleChange(el: HTMLElement): void {
    const role = el.dataset.grole;
    if (role === 'project-select') { projectId = (el as HTMLSelectElement).value; renderBody(true); }
    else if (role === 'batch-check' && el.dataset.cid) {
      if ((el as HTMLInputElement).checked) selectedIds.add(el.dataset.cid); else selectedIds.delete(el.dataset.cid);
      renderBody();
    } else if (draftRules && role === 'rule-preserve') draftRules.preserveExistingTag = (el as HTMLInputElement).checked;
    else if (draftRules && role === 'rule-branch') draftRules.includeGitBranch = (el as HTMLInputElement).checked;
    else if (role === 'snap-item' && el.dataset.sid && el.dataset.cid) {
      const set = rollbackChecked.get(el.dataset.sid) ?? new Set<string>();
      if ((el as HTMLInputElement).checked) set.add(el.dataset.cid); else set.delete(el.dataset.cid);
      rollbackChecked.set(el.dataset.sid, set); renderBody();
    } else if (role === 'snap-all' && el.dataset.sid && latestState) {
      const snap = latestState.snapshots.find((x) => x.snapshotId === el.dataset.sid);
      if (snap) { rollbackChecked.set(el.dataset.sid, new Set((el as HTMLInputElement).checked ? snap.entries.map((x) => x.conversationId) : [])); renderBody(); }
    }
  }

  function bindEvents(container: HTMLElement): void {
    container.addEventListener('input', (e) => { if (e.target instanceof HTMLElement) handleInput(e.target); });
    container.addEventListener('change', (e) => { if (e.target instanceof HTMLElement) handleChange(e.target); });
    container.addEventListener('blur', (e) => {
      if (e.target instanceof HTMLElement && e.target.dataset.grole === 'outcome-input' && e.target.dataset.cid) {
        void saveOutcome(e.target.dataset.cid, (e.target as HTMLInputElement).value);
      }
    }, true);
    container.addEventListener('click', (e) => {
      const raw = e.target as HTMLElement | null;
      const btn = raw?.closest<HTMLElement>('[data-gact]');
      if (btn && raw) handleClick(btn, raw, container);
    });
  }

  function renderShell(container: HTMLElement): void {
    container.innerHTML = `<div class="sc-tabs">${TABS.map(([id, label]) =>
      `<button class="sc-tab ${activeTab === id ? 'active' : ''}" data-gact="tab" data-tab="${id}">${label}</button>`).join('')}</div>
      <div data-grole="banner"></div><div class="sc-global-body" data-grole="body"></div>`;
    renderBody();
  }

  let bound = false;
  return {
    render(container: HTMLElement, state: BootstrapState, canMessage: boolean): void {
      rootEl = container;
      latestState = state;
      latestCanMessage = canMessage;
      if (!bound) { bound = true; bindEvents(container); }
      if (!container.querySelector('[data-grole="body"]')) renderShell(container);
      else renderBody();
    },
  };
}
