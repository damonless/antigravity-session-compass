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

export interface SnapshotEntry {
  conversationId: string;
  prevTitle: string | null;
  newTitle: string | null;
  prevTags: string[];
  createdAt?: string;
}

export interface SnapshotBatch {
  snapshotId: string;
  createdAt: string;
  entryCount: number;
  entries: SnapshotEntry[];
}

export interface BootstrapState {
  ok: boolean;
  sessions: EnrichedSession[];
  projects: ProjectSummary[];
  rules: RenameRulesConfig;
  rulesWarning: string | null;
  pendingJobs: PendingJobSummary[];
  snapshots: SnapshotBatch[];
  syncCommands: {
    drainCommand: string;
    refreshCommand: string;
  };
  legacyRulesAvailable: boolean;
  legacyRulesPath: string;
  dataDir: string;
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
  notify(msg: string, tone?: 'info' | 'ok' | 'err'): void;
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
