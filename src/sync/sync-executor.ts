import type { CompassStore, SnapshotEntry } from '../index/store.js';
import { isMeaningfulCustomBracketedTitle } from '../rules/title-synthesizer.js';
import type { ConversationAnnotations, ConversationClient, RemoteConversation } from './conversation-client.js';

export type SyncJobKind = 'auto-rename' | 'manual-update' | 'batch-rename' | 'rollback';

export interface SyncJobItem {
  conversationId: string;
  annotations: ConversationAnnotations;
  stage?: number;
  outcomeSummary?: string;
  userNote?: string;
  projectName?: string;
  gitBranch?: string;
  touchedFiles?: string[];
  entities?: string[];
  firstPrompt?: string;
  forceUnlock?: boolean;
}

export interface SyncJobPayload {
  jobId?: string;
  kind: SyncJobKind;
  items: SyncJobItem[];
  preserveExistingTag?: boolean;
}

export interface SyncItemOutcome {
  conversationId: string;
  status: 'updated' | 'skipped_locked' | 'skipped_human_edited' | 'skipped_existing_custom' | 'error';
  prevTitle: string | null;
  newTitle: string | null;
  error?: string;
}

export interface SyncExecutionResult {
  kind: SyncJobKind;
  snapshotId: string | null;
  updated: number;
  skipped: number;
  failed: number;
  outcomes: SyncItemOutcome[];
}

function makeSnapshotId(): string {
  return `snap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

function applyRemoteStateToStore(
  store: CompassStore,
  remote: RemoteConversation,
  extra: Partial<{
    lastAutoTitle: string;
    locked: boolean;
    stage: number;
    outcomeSummary: string;
    userNote: string;
    projectName: string;
    gitBranch: string;
    touchedFiles: string[];
    entities: string[];
    firstPrompt: string;
  }> = {}
): void {
  const ann = remote.annotations ?? {};
  store.upsertSession({
    conversationId: remote.id,
    projectId: remote.metadata?.projectId ?? undefined,
    liveTitle: ann.title ?? remote.state?.summary ?? null,
    pinned: ann.pinned ?? undefined,
    starred: ann.starred ?? undefined,
    archived: ann.archived ?? undefined,
    tags: ann.tags ?? undefined,
    groupId: ann.conversationGroupId ?? undefined,
    updatedAt: remote.state?.updateTime ?? new Date().toISOString(),
    ...extra,
  });
}

export async function executeSyncJob(
  job: SyncJobPayload,
  deps: { client: ConversationClient; store: CompassStore }
): Promise<SyncExecutionResult> {
  const { client, store } = deps;
  const outcomes: SyncItemOutcome[] = [];
  const snapshotEntries: SnapshotEntry[] = [];
  const preserveExistingTag = job.preserveExistingTag ?? true;

  for (const item of job.items) {
    try {
      const remote = await client.getConversation(item.conversationId);
      const local = store.getSession(item.conversationId);
      const liveTitle = (remote.annotations?.title ?? '').trim() || null;

      if (job.kind === 'auto-rename' && !item.forceUnlock) {
        if (local?.locked) {
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_locked', prevTitle: liveTitle, newTitle: null });
          continue;
        }
        if (local?.lastAutoTitle && liveTitle && liveTitle !== local.lastAutoTitle) {
          store.markLocked(item.conversationId, liveTitle);
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_human_edited', prevTitle: liveTitle, newTitle: null });
          continue;
        }
        if (!local?.lastAutoTitle && preserveExistingTag && isMeaningfulCustomBracketedTitle(liveTitle)) {
          store.markLocked(item.conversationId, liveTitle!);
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_existing_custom', prevTitle: liveTitle, newTitle: null });
          continue;
        }
      }

      const nextTitle = item.annotations.title?.trim();
      const updatedRemote = await client.updateConversation(item.conversationId, item.annotations);

      if (nextTitle !== undefined && nextTitle !== liveTitle) {
        snapshotEntries.push({
          conversationId: item.conversationId,
          prevTitle: liveTitle,
          newTitle: nextTitle,
          prevTags: remote.annotations?.tags ?? [],
        });
      }

      const storeExtra: Parameters<typeof applyRemoteStateToStore>[2] = {
        ...(item.stage !== undefined ? { stage: item.stage } : {}),
        ...(item.outcomeSummary !== undefined ? { outcomeSummary: item.outcomeSummary } : {}),
        ...(item.userNote !== undefined ? { userNote: item.userNote } : {}),
        ...(item.projectName !== undefined ? { projectName: item.projectName } : {}),
        ...(item.gitBranch !== undefined ? { gitBranch: item.gitBranch } : {}),
        ...(item.touchedFiles !== undefined ? { touchedFiles: item.touchedFiles } : {}),
        ...(item.entities !== undefined ? { entities: item.entities } : {}),
        ...(item.firstPrompt !== undefined ? { firstPrompt: item.firstPrompt } : {}),
      };

      if (job.kind === 'auto-rename' && nextTitle) {
        storeExtra.lastAutoTitle = nextTitle;
      } else if (job.kind === 'manual-update' && nextTitle) {
        storeExtra.locked = true;
      } else if (job.kind === 'rollback') {
        storeExtra.locked = false;
      }

      applyRemoteStateToStore(store, updatedRemote, storeExtra);
      outcomes.push({
        conversationId: item.conversationId,
        status: 'updated',
        prevTitle: liveTitle,
        newTitle: updatedRemote.annotations?.title ?? nextTitle ?? liveTitle,
      });
    } catch (err) {
      outcomes.push({
        conversationId: item.conversationId,
        status: 'error',
        prevTitle: null,
        newTitle: null,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  let snapshotId: string | null = null;
  if (snapshotEntries.length > 0 && job.kind !== 'rollback') {
    snapshotId = makeSnapshotId();
    store.createSnapshot(snapshotId, snapshotEntries);
  }

  return {
    kind: job.kind,
    snapshotId,
    updated: outcomes.filter((o) => o.status === 'updated').length,
    skipped: outcomes.filter((o) => o.status.startsWith('skipped_')).length,
    failed: outcomes.filter((o) => o.status === 'error').length,
    outcomes,
  };
}

export async function refreshConversationsCache(
  client: ConversationClient,
  store: CompassStore,
  pageSize = 100
): Promise<number> {
  const { conversations } = await client.listConversations({ pageSize, includeArchived: true });
  for (const conv of conversations) {
    const local = store.getSession(conv.id);
    const liveTitle = (conv.annotations?.title ?? '').trim();
    const humanEdited = Boolean(local?.lastAutoTitle && liveTitle && liveTitle !== local.lastAutoTitle);
    applyRemoteStateToStore(store, conv, humanEdited ? { locked: true } : {});
  }
  return conversations.length;
}

export function buildRollbackJob(
  store: CompassStore,
  snapshotId: string,
  conversationIds?: string[]
): SyncJobPayload {
  const entries = store.getSnapshotEntries(snapshotId);
  const filterSet = conversationIds && conversationIds.length > 0 ? new Set(conversationIds) : null;
  const selected = filterSet ? entries.filter((e) => filterSet.has(e.conversationId)) : entries;

  if (selected.length === 0) {
    throw new Error(`No matching entries found for snapshot "${snapshotId}".`);
  }

  return {
    kind: 'rollback',
    items: selected.map((e) => ({
      conversationId: e.conversationId,
      annotations: {
        title: e.prevTitle ?? '',
        ...(e.prevTags.length > 0 ? { tags: e.prevTags } : {}),
      },
      forceUnlock: true,
    })),
  };
}
