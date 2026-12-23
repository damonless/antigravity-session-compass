import type { CompassStore, SnapshotEntry } from '../index/store.js';
import { resolvePrefixRouting } from '../rules/preference-learner.js';
import {
  normalizeFinalTitle,
  sameBracketTag,
  titleBigramSimilarity,
} from '../rules/title-normalizer.js';
import {
  cleanPromptText,
  isLowValuePrompt,
  isMeaningfulCustomBracketedTitle,
} from '../rules/title-synthesizer.js';
import type { StaticPreferencesConfig } from '../rules/types.js';
import type { ConversationAnnotations, ConversationClient, RemoteConversation } from './conversation-client.js';

export type SyncJobKind = 'auto-rename' | 'manual-update' | 'batch-rename' | 'rollback' | 'stop-fallback';

export interface SyncJobItem {
  conversationId: string;
  annotations: ConversationAnnotations;
  stage?: number;
  rev?: number;
  force?: boolean;
  outcomeSummary?: string;
  userNote?: string;
  projectName?: string;
  gitBranch?: string;
  touchedFiles?: string[];
  entities?: string[];
  firstPrompt?: string;
  planHeading?: string;
  forceUnlock?: boolean;
  locked?: boolean;
  restoreLocked?: boolean;
  restoreStage?: number;
  restoreLastAutoTitle?: string | null;
}

export interface SyncJobPayload {
  jobId?: string;
  kind: SyncJobKind;
  items: SyncJobItem[];
  preserveExistingTag?: boolean;
  sourceKindOverride?: string;
}

export interface SyncItemOutcome {
  conversationId: string;
  status:
    | 'updated'
    | 'skipped_locked'
    | 'skipped_ephemeral'
    | 'skipped_human_edited'
    | 'skipped_existing_custom'
    | 'skipped_stale_stage'
    | 'skipped_identical'
    | 'skipped_similar'
    | 'error';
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

const EPHEMERAL_ERROR_RE = /HTTP 404|\bnot_found\b|SIDE_QUESTION/i;
const SIMILARITY_SKIP_THRESHOLD = 0.75;

function makeSnapshotId(): string {
  return `snap-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
}

export function isNotFoundEphemeralError(msg: string): boolean {
  return EPHEMERAL_ERROR_RE.test(msg);
}

function isUsableRemoteSummary(text: string | null | undefined): text is string {
  const trimmed = String(text ?? '').trim();
  if (trimmed.length < 2) return false;
  if (trimmed.startsWith('/') || trimmed.includes('…') || trimmed.includes('请查看@')) return false;
  return !isLowValuePrompt(trimmed, 2);
}

function applyRemoteStateToStore(
  store: CompassStore,
  remote: RemoteConversation,
  extra: Partial<{
    lastAutoTitle: string | null;
    pendingAutoTitle: string | null;
    remoteSummary: string | null;
    locked: boolean;
    ephemeral: boolean;
    stage: number;
    rev: number;
    lastRenamedTurn: number;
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
  const remoteAnnTitle = (ann.title ?? '').trim() || null;
  const remoteSummary = (remote.state?.summary ?? '').trim() || null;
  store.upsertSession({
    conversationId: remote.id,
    projectId: remote.metadata?.projectId ?? undefined,
    liveTitle: remoteAnnTitle ?? remoteSummary ?? null,
    remoteSummary,
    pinned: ann.pinned ?? undefined,
    starred: ann.starred ?? undefined,
    archived: ann.archived ?? undefined,
    tags: ann.tags ?? undefined,
    groupId: ann.conversationGroupId ?? undefined,
    updatedAt: remote.state?.updateTime ?? new Date().toISOString(),
    syncStatus: 'synced',
    syncError: null,
    ...extra,
  });
}

function harvestHumanEdit(
  store: CompassStore,
  conversationId: string,
  remoteAnnTitle: string,
  oldAutoTitle: string | null,
  item: SyncJobItem,
  local: ReturnType<CompassStore['getSession']>
): void {
  store.markLocked(conversationId, remoteAnnTitle);
  store.upsertExemplar({
    conversationId,
    projectName: item.projectName ?? local?.projectName ?? null,
    gitBranch: item.gitBranch ?? local?.gitBranch ?? null,
    title: remoteAnnTitle,
    oldAutoTitle,
    firstPrompt: item.firstPrompt ?? local?.firstPrompt ?? null,
    entities: item.entities ?? local?.entities ?? [],
    source: 'human_edit',
  });
}

function synthesizeFallbackTitle(
  item: SyncJobItem,
  local: ReturnType<CompassStore['getSession']>,
  remoteSummary: string | null,
  store: CompassStore,
  prefs?: StaticPreferencesConfig
): string {
  const rawTopic = isUsableRemoteSummary(remoteSummary)
    ? remoteSummary
    : item.planHeading?.trim()
      ? item.planHeading.trim()
      : (item.firstPrompt ?? local?.firstPrompt ?? '');
  const cleanTopic = cleanPromptText(rawTopic) || rawTopic.trim() || '会话整理';

  const routing = resolvePrefixRouting(
    {
      projectName: item.projectName ?? local?.projectName ?? null,
      gitBranch: item.gitBranch ?? local?.gitBranch ?? null,
      promptText: `${item.firstPrompt ?? local?.firstPrompt ?? ''} ${cleanTopic}`,
      touchedFiles: item.touchedFiles ?? local?.touchedFiles ?? [],
      entities: item.entities ?? local?.entities ?? [],
    },
    store.listExemplars(),
    prefs
  );

  return normalizeFinalTitle(`【${routing.primaryTag}】${cleanTopic}`, {
    requiredPrefix: routing.primaryTag,
    forcePrefix: true,
    maxVisualWidth: 40,
  });
}

export async function executeSyncJob(
  job: SyncJobPayload,
  deps: { client: ConversationClient; store: CompassStore; prefs?: StaticPreferencesConfig }
): Promise<SyncExecutionResult> {
  const { client, store, prefs } = deps;
  const outcomes: SyncItemOutcome[] = [];
  const snapshotEntries: SnapshotEntry[] = [];
  const preserveExistingTag = job.preserveExistingTag ?? true;
  const isAutoManaged = job.kind === 'auto-rename' || job.kind === 'batch-rename' || job.kind === 'stop-fallback';

  for (const item of job.items) {
    try {
      const remote = await client.getConversation(item.conversationId);
      const local = store.getSession(item.conversationId);
      const remoteAnnTitle = (remote.annotations?.title ?? '').trim() || null;
      const remoteSummary = (remote.state?.summary ?? '').trim() || null;

      if (local?.ephemeral && !item.forceUnlock) {
        outcomes.push({ conversationId: item.conversationId, status: 'skipped_ephemeral', prevTitle: remoteAnnTitle, newTitle: null });
        continue;
      }

      const incomingRev = item.rev ?? item.stage;
      const localRev = local ? Math.max(local.rev, local.stage) : 0;
      if (job.kind === 'auto-rename' && !item.force && !item.forceUnlock && incomingRev !== undefined && local && incomingRev < localRev) {
        if (local.syncStatus === 'pending') {
          store.upsertSession({ conversationId: item.conversationId, syncStatus: 'synced', syncError: null }, { touchUpdatedAt: false });
        }
        outcomes.push({ conversationId: item.conversationId, status: 'skipped_stale_stage', prevTitle: remoteAnnTitle, newTitle: null });
        continue;
      }

      if (isAutoManaged && !item.forceUnlock) {
        if (local?.locked) {
          if (local.syncStatus === 'pending') {
            store.upsertSession({ conversationId: item.conversationId, syncStatus: 'synced', syncError: null }, { touchUpdatedAt: false });
          }
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_locked', prevTitle: remoteAnnTitle, newTitle: null });
          continue;
        }
        if (
          local?.lastAutoTitle &&
          remoteAnnTitle &&
          remoteAnnTitle !== local.lastAutoTitle &&
          remoteAnnTitle !== local.pendingAutoTitle
        ) {
          harvestHumanEdit(store, item.conversationId, remoteAnnTitle, local.lastAutoTitle, item, local);
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_human_edited', prevTitle: remoteAnnTitle, newTitle: null });
          continue;
        }
        if (
          !local?.lastAutoTitle &&
          preserveExistingTag &&
          remoteAnnTitle &&
          remoteAnnTitle !== remoteSummary &&
          isMeaningfulCustomBracketedTitle(remoteAnnTitle)
        ) {
          harvestHumanEdit(store, item.conversationId, remoteAnnTitle, null, item, local);
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_existing_custom', prevTitle: remoteAnnTitle, newTitle: null });
          continue;
        }
      }

      let rawTitle = item.annotations.title?.trim();
      if (job.kind === 'stop-fallback' && !rawTitle) {
        rawTitle = synthesizeFallbackTitle(item, local, remoteSummary, store, prefs);
      }

      const nextTitle =
        rawTitle !== undefined && isAutoManaged
          ? normalizeFinalTitle(rawTitle, { maxVisualWidth: 40 })
          : rawTitle;

      if (job.kind === 'auto-rename' && !item.force && nextTitle && local?.lastAutoTitle) {
        if (nextTitle === local.lastAutoTitle) {
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_identical', prevTitle: remoteAnnTitle, newTitle: null });
          continue;
        }
        if (
          sameBracketTag(nextTitle, local.lastAutoTitle) &&
          titleBigramSimilarity(nextTitle, local.lastAutoTitle) > SIMILARITY_SKIP_THRESHOLD
        ) {
          outcomes.push({ conversationId: item.conversationId, status: 'skipped_similar', prevTitle: remoteAnnTitle, newTitle: null });
          continue;
        }
      }

      if (isAutoManaged && nextTitle) {
        store.upsertSession(
          { conversationId: item.conversationId, pendingAutoTitle: nextTitle, remoteSummary },
          { touchUpdatedAt: false }
        );
      }

      const annotationsToSend: ConversationAnnotations =
        nextTitle !== undefined ? { ...item.annotations, title: nextTitle } : { ...item.annotations };

      const updatedRemote = await client.updateConversation(item.conversationId, annotationsToSend);

      const prevTags = remote.annotations?.tags ?? [];
      const tagsChangedOnRollback =
        job.kind === 'rollback' &&
        item.annotations.tags !== undefined &&
        JSON.stringify(prevTags) !== JSON.stringify(item.annotations.tags);
      if ((nextTitle !== undefined && nextTitle !== (remoteAnnTitle ?? '')) || tagsChangedOnRollback) {
        snapshotEntries.push({
          conversationId: item.conversationId,
          prevTitle: remoteAnnTitle,
          newTitle: nextTitle ?? remoteAnnTitle,
          prevTags,
          prevLocked: local?.locked ?? false,
          prevStage: localRev,
          prevLastAutoTitle: local?.lastAutoTitle ?? null,
          sourceKind: job.sourceKindOverride ?? job.kind,
        });
      }

      const storeExtra: Parameters<typeof applyRemoteStateToStore>[2] = {
        pendingAutoTitle: null,
        remoteSummary: (updatedRemote.state?.summary ?? remoteSummary ?? '').trim() || null,
        ...(item.outcomeSummary !== undefined ? { outcomeSummary: item.outcomeSummary } : {}),
        ...(item.userNote !== undefined ? { userNote: item.userNote } : {}),
        ...(item.projectName !== undefined ? { projectName: item.projectName } : {}),
        ...(item.gitBranch !== undefined ? { gitBranch: item.gitBranch } : {}),
        ...(item.touchedFiles !== undefined ? { touchedFiles: item.touchedFiles } : {}),
        ...(item.entities !== undefined ? { entities: item.entities } : {}),
        ...(item.firstPrompt !== undefined ? { firstPrompt: item.firstPrompt } : {}),
      };

      if (isAutoManaged && nextTitle) {
        const nextRev = incomingRev !== undefined ? Math.max(incomingRev, localRev) : Math.max(1, localRev + 1);
        storeExtra.lastAutoTitle = nextTitle;
        storeExtra.rev = nextRev;
        storeExtra.stage = Math.min(nextRev, 2);
        storeExtra.lastRenamedTurn = Math.max(1, local?.userTurnCount ?? 1);
      } else if (job.kind === 'manual-update' && (nextTitle !== undefined || item.locked !== undefined)) {
        storeExtra.locked = item.locked ?? true;
      } else if (job.kind === 'rollback') {
        const restoreLocked = item.restoreLocked ?? true;
        const restoreRev = item.restoreStage ?? 0;
        storeExtra.locked = restoreLocked;
        storeExtra.rev = restoreRev;
        storeExtra.stage = Math.min(restoreRev, 2);
        storeExtra.lastAutoTitle = restoreLocked ? null : (item.restoreLastAutoTitle ?? null);
      }

      applyRemoteStateToStore(store, updatedRemote, storeExtra);
      outcomes.push({
        conversationId: item.conversationId,
        status: 'updated',
        prevTitle: remoteAnnTitle,
        newTitle: updatedRemote.annotations?.title ?? nextTitle ?? remoteAnnTitle,
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (isNotFoundEphemeralError(msg)) {
        try {
          store.upsertSession(
            { conversationId: item.conversationId, ephemeral: true, locked: true, pendingAutoTitle: null, syncStatus: 'synced', syncError: null },
            { touchUpdatedAt: false }
          );
        } catch {
          // Ignore secondary DB failure when marking ephemeral.
        }
        outcomes.push({ conversationId: item.conversationId, status: 'skipped_ephemeral', prevTitle: null, newTitle: null });
        continue;
      }
      try {
        store.upsertSession(
          { conversationId: item.conversationId, pendingAutoTitle: null, syncStatus: 'failed', syncError: msg },
          { touchUpdatedAt: false }
        );
      } catch {
        // Ignore secondary DB failure when recording sync error state.
      }
      outcomes.push({
        conversationId: item.conversationId,
        status: 'error',
        prevTitle: null,
        newTitle: null,
        error: msg,
      });
    }
  }

  let snapshotId: string | null = null;
  if (snapshotEntries.length > 0) {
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
  const maxPages = 50;
  const seenTokens = new Set<string>();
  let pageToken: string | undefined;
  let totalSynced = 0;

  for (let page = 0; page < maxPages; page += 1) {
    const res = await client.listConversations({
      pageSize,
      ...(pageToken ? { pageToken } : {}),
      includeArchived: true,
    });
    const conversations = res.conversations ?? [];
    for (const conv of conversations) {
      const local = store.getSession(conv.id);
      const remoteAnnTitle = (conv.annotations?.title ?? '').trim() || null;
      const humanEdited = Boolean(
        local?.lastAutoTitle &&
        remoteAnnTitle &&
        remoteAnnTitle !== local.lastAutoTitle &&
        remoteAnnTitle !== local.pendingAutoTitle
      );
      if (humanEdited && remoteAnnTitle) {
        harvestHumanEdit(store, conv.id, remoteAnnTitle, local!.lastAutoTitle, {
          conversationId: conv.id,
          annotations: {},
        }, local);
      }
      applyRemoteStateToStore(store, conv, humanEdited ? { locked: true, pendingAutoTitle: null } : {});
      totalSynced += 1;
    }
    const nextToken = res.nextPageToken?.trim();
    if (!nextToken || seenTokens.has(nextToken)) break;
    seenTokens.add(nextToken);
    pageToken = nextToken;
  }

  store.setSyncMeta('last_refresh_at', new Date().toISOString());
  store.setSyncMeta('initial_refresh_done', '1');
  store.setSyncMeta('needs_initial_refresh', '0');
  return totalSynced;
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

  const autoKinds = new Set(['auto-rename', 'batch-rename', 'stop-fallback', 'legacy-repair']);
  return {
    kind: 'rollback',
    items: selected.map((e) => {
      const restoreLocked = autoKinds.has(String(e.sourceKind ?? ''))
        ? true
        : (e.prevLocked ?? false);
      return {
        conversationId: e.conversationId,
        annotations: {
          title: e.prevTitle ?? '',
          tags: e.prevTags ?? [],
        },
        forceUnlock: true,
        restoreLocked,
        restoreStage: e.prevStage ?? 0,
        restoreLastAutoTitle: e.prevLastAutoTitle ?? null,
      };
    }),
  };
}
