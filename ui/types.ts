export type SyncStatus = 'synced' | 'pending' | 'failed';

export type CompassViewTarget = 'aux_pane' | 'global' | 'search' | 'batch' | 'rules' | 'snapshots';

export interface ToastOptions {
  undoLabel?: string;
  onUndo?: () => void | Promise<void>;
  durationMs?: number;
}

export interface MultiRepoRule {
  id: string;
  displayName: string;
  modelMatchers: string[];
  branchRegexes: string[];
}

export interface RenameRulesConfig {
  version: number;
  defaultFormat: string;
  preserveExistingTag: boolean;
  keepExistingBracketedPrefix?: boolean;
  includeGitBranch: boolean;
  projectAliases: Record<string, string>;
  multiRepoRules: MultiRepoRule[];
}

export interface EnrichedSession {
  conversationId: string;
  projectId: string | null;
  projectName: string | null;
  gitBranch: string | null;
  liveTitle: string | null;
  lastAutoTitle: string | null;
  locked: boolean;
  stage: number;
  pinned: boolean;
  starred: boolean;
  archived: boolean;
  tags: string[];
  groupId: string | null;
  firstPrompt: string | null;
  outcomeSummary: string | null;
  userNote: string | null;
  touchedFiles: string[];
  entities: string[];
  updatedAt: string;
  syncStatus?: SyncStatus;
  syncError?: string | null;
  userTurnCount?: number;
  snippet?: string;
  candidates?: string[];
  isLowValue?: boolean;
}

export interface ProjectSummary {
  id: string;
  name: string;
  count: number;
}

export interface PendingJobSummary {
  jobId: string;
  kind: string;
  itemCount: number;
  createdAt: string;
}

export interface FailedJobSummary {
  jobId: string;
  kind: string;
  itemCount: number;
  createdAt: string;
  updatedAt: string;
  errorSummary: string;
}

export interface SnapshotEntry {
  conversationId: string;
  prevTitle: string | null;
  newTitle: string | null;
  prevTags: string[];
  prevLocked?: boolean;
  prevStage?: number;
  prevLastAutoTitle?: string | null;
  sourceKind?: string | null;
  createdAt?: string;
}

export interface SnapshotBatch {
  snapshotId: string;
  createdAt: string;
  entryCount: number;
  sourceKind?: string | null;
  entries: SnapshotEntry[];
}

export interface BootstrapState {
  ok: boolean;
  sessions: EnrichedSession[];
  projects: ProjectSummary[];
  rules: RenameRulesConfig;
  rulesWarning: string | null;
  pendingJobs: PendingJobSummary[];
  failedJobs?: FailedJobSummary[];
  snapshots: SnapshotBatch[];
  syncCommands: {
    drainCommand: string;
    refreshCommand: string;
  };
  legacyRulesAvailable: boolean;
  legacyRulesAutoMigrated?: boolean;
  legacyRulesPath: string;
  dataDir: string;
  initialView?: CompassViewTarget;
}

export interface SearchSessionsResult {
  ok: boolean;
  query: string;
  elapsedMs: number;
  sessions: EnrichedSession[];
}

export interface QueueSyncResult {
  ok: boolean;
  jobId: string;
  command: string;
  drainCommand: string;
  itemCount: number;
  pendingCount: number;
}

export interface ManageJobsResult {
  ok: boolean;
  action: 'retry' | 'cancel' | 'retry_all' | 'dismiss_failed';
  affected: number;
  pendingCount: number;
  failedCount: number;
}

export interface SandboxPreviewRow {
  conversationId: string;
  projectName?: string | null;
  gitBranch?: string | null;
  currentTitle?: string | null;
  suggestedTitle?: string | null;
  candidates?: string[];
  matchedRuleId?: string | null;
  preservedExisting?: boolean;
  isLowValue?: boolean;
  changed?: boolean;
  locked?: boolean;
}

export interface SandboxPreviewResult {
  ok: boolean;
  total: number;
  changedCount: number;
  rows: SandboxPreviewRow[];
}

export interface AiPolishItemResult {
  conversationId: string;
  title?: string;
  tags?: string[];
  outcomeSummary?: string;
  source?: 'ai' | 'fallback';
  fallbackReason?: string;
  durationMs?: number;
}

export type ViewMode = 'aux_pane' | 'global';
export type GlobalTab = 'search' | 'batch' | 'rules' | 'snapshots';
export type SessionFilter = 'all' | 'active' | 'archived' | 'low_value' | 'locked' | 'unnamed';

export interface SyncQueuePayload {
  kind: 'manual-update' | 'batch-rename' | 'rollback';
  items?: Array<{
    conversationId: string;
    title?: string;
    pinned?: boolean;
    starred?: boolean;
    archived?: boolean;
    tags?: string[];
    locked?: boolean;
    outcomeSummary?: string;
    userNote?: string;
    forceUnlock?: boolean;
  }>;
  snapshotId?: string;
  conversationIds?: string[];
}

export interface UiBridge {
  callTool<T>(name: string, args: Record<string, unknown>): Promise<T>;
  sendSyncCommand(command: string, label: string): Promise<boolean>;
  notify(msg: string, tone?: 'info' | 'ok' | 'err', opts?: ToastOptions): void;
  refreshState(opts?: { query?: string; filter?: string; projectId?: string }): Promise<void>;
  copyToClipboard(text: string, label?: string): Promise<void>;
}

export function escapeHtml(input: unknown): string {
  const s = input === null || input === undefined ? '' : String(input);
  return s
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

export function escapeSelector(value: string): string {
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(value);
  return value.replace(/[^a-zA-Z0-9_-]/g, '\\$&');
}

export function debounce<T extends (...args: never[]) => void>(
  fn: T,
  ms: number
): (...args: Parameters<T>) => void {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return (...args: Parameters<T>) => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      fn(...args);
    }, ms);
  };
}

export function formatRelTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const ts = Date.parse(iso);
  if (Number.isNaN(ts)) return iso.slice(0, 10);
  const diffSec = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diffSec < 60) return '刚刚';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

export function formatDateTime(iso: string | null | undefined): string {
  if (!iso) return '-';
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso.slice(0, 16);
  const pad = (n: number): string => String(n).padStart(2, '0');
  const mdhm = `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
  return d.getFullYear() === new Date().getFullYear() ? mdhm : `${d.getFullYear()}-${mdhm}`;
}

export function formatSnapshotKind(kind: string | null | undefined): string {
  if (kind === 'auto-rename') return '自动改名';
  if (kind === 'batch-rename') return '批量改名';
  if (kind === 'manual-update') return '手动整理';
  if (kind === 'rollback') return '快照回滚';
  return '改名记录';
}

export function truncateText(input: string | null | undefined, max: number): string {
  const s = (input ?? '').trim();
  if (s.length <= max) return s;
  return `${s.slice(0, Math.max(1, max - 1))}…`;
}

export function extractToolPayload<T>(raw: unknown): T | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  };
  if (obj.isError) {
    const errText = obj.content?.find((c) => typeof c.text === 'string')?.text ?? 'Tool returned an error';
    throw new Error(errText);
  }
  if (obj.structuredContent && typeof obj.structuredContent === 'object') {
    return obj.structuredContent as T;
  }
  const textBlock = obj.content?.find((c) => c.type === 'text' && typeof c.text === 'string');
  if (!textBlock?.text) return null;
  try {
    return JSON.parse(textBlock.text) as T;
  } catch {
    return null;
  }
}

export function renderSyncDot(s: EnrichedSession): string {
  if (s.syncStatus === 'pending') {
    return '<span class="sc-sync-dot pending" title="待同步，下轮对话自动写入" aria-label="待同步，下轮对话自动写入"></span>';
  }
  if (s.syncStatus === 'failed') {
    const tip = s.syncError || '同步失败';
    return `<span class="sc-sync-dot failed" title="${escapeHtml(tip)}" aria-label="${escapeHtml(tip)}"></span>`;
  }
  return '';
}

export function renderFailedJobsBanner(
  state: BootstrapState,
  actAttr: 'data-act' | 'data-gact',
  busy: boolean
): string {
  const failed = state.failedJobs ?? [];
  if (failed.length === 0) return '';
  const summary = failed.map((j) => j.errorSummary).filter(Boolean).slice(0, 3).join('；');
  return `<div class="sc-banner sc-banner-err" title="${escapeHtml(summary)}">
    <span>有 <strong>${failed.length}</strong> 个同步任务未完成</span>
    <div class="sc-row">
      <button type="button" class="sc-btn sc-btn-xs sc-btn-primary" ${actAttr}="retry-failed" ${busy ? 'disabled' : ''}>重试</button>
      <button type="button" class="sc-btn sc-btn-xs" ${actAttr}="dismiss-failed" ${busy ? 'disabled' : ''}>忽略</button>
    </div>
  </div>`;
}

export async function handleFailedJobsAction(
  bridge: UiBridge,
  state: BootstrapState | null,
  canMessage: boolean,
  action: 'retry_all' | 'dismiss_failed',
  refreshOpts?: { query?: string }
): Promise<void> {
  await bridge.callTool<ManageJobsResult>('compass_manage_jobs', { action });
  if (action === 'retry_all') {
    const cmd = state?.syncCommands.drainCommand ?? '';
    if (canMessage && cmd) await bridge.sendSyncCommand(cmd, '重试同步');
    else bridge.notify('已重新加入同步队列，下轮对话自动写入', 'ok');
  } else {
    bridge.notify('已忽略未完成同步任务', 'info');
  }
  await bridge.refreshState(refreshOpts);
}

export interface DispatchSyncResult extends QueueSyncResult {
  syncTriggered: boolean;
}

export async function dispatchSyncQueue(
  bridge: UiBridge,
  state: BootstrapState | null,
  canMessage: boolean,
  payload: SyncQueuePayload,
  label: string,
  refreshOpts?: { query?: string },
  skipRefresh = false
): Promise<DispatchSyncResult> {
  const res = await bridge.callTool<QueueSyncResult>(
    'compass_queue_sync',
    payload as unknown as Record<string, unknown>
  );
  const cmd = res.drainCommand || res.command || state?.syncCommands.drainCommand || '';
  let syncTriggered = false;
  if (canMessage && cmd) {
    syncTriggered = await bridge.sendSyncCommand(cmd, label);
  }
  if (!skipRefresh) {
    await bridge.refreshState(refreshOpts);
  }
  return { ...res, syncTriggered };
}

export async function undoQueuedSync(
  bridge: UiBridge,
  getState: () => BootstrapState | null,
  canMessage: boolean,
  jobId: string,
  cid: string,
  isStillModified: (s: EnrichedSession | undefined) => boolean,
  undoItems: NonNullable<SyncQueuePayload['items']>,
  afterUndo?: () => Promise<void>,
  refreshOpts?: { query?: string }
): Promise<void> {
  let cancelled = false;
  try {
    const cancelRes = await bridge.callTool<ManageJobsResult>('compass_manage_jobs', {
      action: 'cancel',
      jobId,
    });
    cancelled = cancelRes.affected > 0;
  } catch {
    cancelled = false;
  }
  await bridge.refreshState(refreshOpts);
  const current = getState()?.sessions.find((x) => x.conversationId === cid);
  if (!cancelled || (current ? isStillModified(current) : true)) {
    await dispatchSyncQueue(
      bridge,
      getState(),
      canMessage,
      { kind: 'manual-update', items: undoItems },
      '撤销操作',
      refreshOpts,
      Boolean(afterUndo)
    );
  }
  if (afterUndo) {
    await afterUndo();
    await bridge.refreshState(refreshOpts);
  }
}
