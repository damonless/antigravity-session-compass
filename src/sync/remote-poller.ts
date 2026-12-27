import type { CompassStore, PolledRemoteSessionRow } from '../index/store.js';
import { hasCustomBracketPrefix } from '../rules/title-normalizer.js';
import type { ConversationClient, RemoteConversation } from './conversation-client.js';

export const POLL_INTERVAL_MS = 10 * 60 * 1000;
const DEFAULT_PAGE_SIZE = 25;
const DEFAULT_TIMEOUT_MS = 1500;

export interface PollRemoteOptions {
  currentCid?: string | null;
  force?: boolean;
  intervalMs?: number;
  pageSize?: number;
  timeoutMs?: number;
  nowMs?: number;
}

export interface PollRemoteResult {
  polled: boolean;
  scanned: number;
  learned: number;
  locked: number;
}

interface PendingExemplarHarvest {
  conversationId: string;
  projectName: string | null;
  gitBranch: string | null;
  title: string;
  oldAutoTitle: string | null;
  firstPrompt: string | null;
  entities: string[];
  updatedAt: string;
}

function isRunningState(runState: string | undefined): boolean {
  return runState === 'RUN_STATE_RUNNING' || runState === 'RUN_STATE_CANCELLING';
}

export async function pollRemoteConversations(
  client: ConversationClient,
  store: CompassStore,
  options?: PollRemoteOptions
): Promise<PollRemoteResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const intervalMs = options?.intervalMs ?? POLL_INTERVAL_MS;

  if (!options?.force) {
    const lastPollRaw = store.getSyncMeta('last_remote_poll_at');
    if (lastPollRaw) {
      const lastPollMs = Date.parse(lastPollRaw);
      if (Number.isFinite(lastPollMs) && nowMs - lastPollMs < intervalMs) {
        return { polled: false, scanned: 0, learned: 0, locked: 0 };
      }
    }
  }

  const timeoutMs = options?.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let res: { conversations?: RemoteConversation[] };
  try {
    const timeoutPromise = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error('remote poll timeout')), timeoutMs);
      if (typeof timer.unref === 'function') timer.unref();
    });
    res = await Promise.race([
      client.listConversations({
        pageSize: options?.pageSize ?? DEFAULT_PAGE_SIZE,
        includeArchived: false,
      }),
      timeoutPromise,
    ]);
  } catch {
    return { polled: false, scanned: 0, learned: 0, locked: 0 };
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }

  const nowIso = new Date(nowMs).toISOString();
  store.setSyncMeta('last_remote_poll_at', nowIso);

  const rows: PolledRemoteSessionRow[] = [];
  const harvests: PendingExemplarHarvest[] = [];
  let scanned = 0;
  let locked = 0;

  for (const conv of res.conversations ?? []) {
    if (!conv?.id) continue;
    if (options?.currentCid && conv.id === options.currentCid) continue;
    if (isRunningState(conv.state?.runState)) continue;

    scanned += 1;
    const local = store.getSession(conv.id);
    const ann = conv.annotations ?? {};
    const remoteAnnTitle = (ann.title ?? '').trim() || null;
    const remoteSummary = (conv.state?.summary ?? '').trim() || null;
    const updatedAt = conv.state?.updateTime ?? nowIso;

    let shouldLock = false;
    let harvestOldAutoTitle: string | null | undefined;

    // Case 1: Previously auto-named session was manually edited by the user.
    if (
      local?.lastAutoTitle &&
      remoteAnnTitle &&
      remoteAnnTitle !== local.lastAutoTitle &&
      remoteAnnTitle !== local.pendingAutoTitle
    ) {
      shouldLock = true;
      if (!local.locked || remoteAnnTitle !== local.liveTitle) {
        harvestOldAutoTitle = local.lastAutoTitle;
      }
    } else if (
      // Case 2: Never auto-named, but carries a custom bracket prefix (including tag-only like 【编译环境】).
      !local?.lastAutoTitle &&
      remoteAnnTitle &&
      hasCustomBracketPrefix(remoteAnnTitle) &&
      remoteAnnTitle !== local?.pendingAutoTitle
    ) {
      shouldLock = true;
      if (!local?.locked || remoteAnnTitle !== local?.liveTitle) {
        harvestOldAutoTitle = null;
      }
    } else if (
      // Case 3: Already locked session was renamed again for refinement.
      local?.locked &&
      remoteAnnTitle &&
      remoteAnnTitle !== local.liveTitle
    ) {
      shouldLock = true;
      harvestOldAutoTitle = local.lastAutoTitle ?? null;
    }

    if (shouldLock && !local?.locked) locked += 1;

    if (remoteAnnTitle && harvestOldAutoTitle !== undefined) {
      harvests.push({
        conversationId: conv.id,
        projectName: local?.projectName ?? null,
        gitBranch: local?.gitBranch ?? null,
        title: remoteAnnTitle,
        oldAutoTitle: harvestOldAutoTitle,
        firstPrompt: local?.firstPrompt ?? null,
        entities: local?.entities ?? [],
        updatedAt,
      });
    }

    rows.push({
      conversationId: conv.id,
      projectId: conv.metadata?.projectId ?? undefined,
      liveTitle: remoteAnnTitle ?? remoteSummary ?? null,
      remoteSummary,
      locked: shouldLock ? true : undefined,
      pinned: ann.pinned,
      starred: ann.starred,
      archived: ann.archived,
      tags: ann.tags,
      groupId: ann.conversationGroupId,
      updatedAt,
    });
  }

  store.applyPolledRemoteSessions(rows);

  let learned = 0;
  for (const h of harvests) {
    const saved = store.upsertExemplar({
      conversationId: h.conversationId,
      projectName: h.projectName,
      gitBranch: h.gitBranch,
      title: h.title,
      oldAutoTitle: h.oldAutoTitle,
      firstPrompt: h.firstPrompt,
      entities: h.entities,
      source: 'human_edit',
      updatedAt: h.updatedAt,
    });
    if (saved) learned += 1;
  }

  return { polled: true, scanned, learned, locked };
}
