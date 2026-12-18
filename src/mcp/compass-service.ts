import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refineSessionsBatch } from '../ai/agy-refiner.js';
import type { Stage2RefineInput } from '../ai/stage2-prompt.js';
import { bootstrapStoreIfEmpty } from '../extract/cold-bootstrap.js';
import { CompassStore, type SessionRecord, type SnapshotEntry } from '../index/store.js';
import { DEFAULT_RULES, importLegacyRules as importLegacyRulesFile, loadRulesFromFile, parseRulesJson, writeRulesAtomic } from '../rules/rules-loader.js';
import { cleanPromptText, isLowValuePrompt, synthesizeTitle } from '../rules/title-synthesizer.js';
import type { RenameRulesConfig, SynthesizeResult } from '../rules/types.js';
import { buildRollbackJob, type SyncJobItem, type SyncJobPayload } from '../sync/sync-executor.js';

export type SessionFilter = 'all' | 'active' | 'archived' | 'low_value' | 'locked' | 'unnamed';
export type CompassViewTarget = 'aux_pane' | 'global' | 'search' | 'batch' | 'rules' | 'snapshots';

export interface CompassServiceOptions { pluginRoot: string; dataDir: string; projectsDir?: string; brainDir?: string; legacyRulesPath?: string; }
export interface EnrichedSession extends SessionRecord { snippet: string; candidates: string[]; isLowValue: boolean; }
export interface ProjectSummary { id: string; name: string; count: number; }
export interface FailedJobSummary { jobId: string; kind: string; itemCount: number; createdAt: string; updatedAt: string; errorSummary: string; }
export interface AiPolishResultItem { conversationId: string; title: string; tags: string[]; outcomeSummary: string; source: 'ai' | 'fallback'; fallbackReason?: string; durationMs: number; }

export interface CompassState {
  ok: true;
  sessions: EnrichedSession[];
  projects: ProjectSummary[];
  rules: RenameRulesConfig;
  rulesWarning: string | null;
  pendingJobs: Array<{ jobId: string; kind: string; itemCount: number; createdAt: string }>;
  failedJobs: FailedJobSummary[];
  snapshots: Array<{ snapshotId: string; createdAt: string; entryCount: number; sourceKind: string | null; entries: SnapshotEntry[] }>;
  syncCommands: { drainCommand: string; refreshCommand: string };
  legacyRulesAvailable: boolean;
  legacyRulesAutoMigrated: boolean;
  legacyRulesPath: string;
  dataDir: string;
  initialView?: CompassViewTarget;
}

export interface QueueSyncItemInput {
  conversationId: string; title?: string; pinned?: boolean; starred?: boolean; archived?: boolean;
  tags?: string[]; locked?: boolean; outcomeSummary?: string; userNote?: string; forceUnlock?: boolean;
}

export interface SandboxPreviewRow {
  conversationId: string; projectName: string | null; gitBranch: string | null; currentTitle: string | null;
  suggestedTitle: string; candidates: string[]; matchedRuleId: string | null;
  preservedExisting: boolean; isLowValue: boolean; changed: boolean; locked: boolean;
}

function toPosixPath(targetPath: string): string { return path.resolve(targetPath).replace(/\\/g, '/'); }

function resolveSyncPaths(pluginRoot: string, dataDir: string): { scriptPosix: string; dataDirPosix: string } {
  const scriptPosix = toPosixPath(path.join(pluginRoot, 'scripts', 'apply-sync.mjs'));
  const dataDirPosix = toPosixPath(dataDir);
  if (scriptPosix.includes('"') || dataDirPosix.includes('"')) {
    throw new Error('Resolved paths for apply-sync commands must not contain double quotes.');
  }
  return { scriptPosix, dataDirPosix };
}

function buildSyncCommands(pluginRoot: string, dataDir: string): { drainCommand: string; refreshCommand: string } {
  const { scriptPosix, dataDirPosix } = resolveSyncPaths(pluginRoot, dataDir);
  return {
    drainCommand: `node "${scriptPosix}" --drain --data-dir "${dataDirPosix}"`,
    refreshCommand: `node "${scriptPosix}" --refresh-only --data-dir "${dataDirPosix}"`,
  };
}

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]+$/;

function buildJobSyncCommand(pluginRoot: string, dataDir: string, jobId: string): string {
  if (!SAFE_JOB_ID_RE.test(jobId)) throw new Error(`Invalid jobId "${jobId}" for apply-sync command.`);
  const { scriptPosix, dataDirPosix } = resolveSyncPaths(pluginRoot, dataDir);
  return `node "${scriptPosix}" --job ${jobId} --data-dir "${dataDirPosix}"`;
}

function computeEffectiveTurns(s: SessionRecord): number {
  return Math.max(s.userTurnCount || 0, s.touchedFiles.length > 0 || s.entities.length > 0 || s.stage >= 1 ? 2 : 1);
}

function synthesizeForSession(s: SessionRecord, rules: RenameRulesConfig, effectiveTurns = computeEffectiveTurns(s)): SynthesizeResult {
  return synthesizeTitle({
    conversationId: s.conversationId, projectName: s.projectName, gitBranchHint: s.gitBranch,
    currentTitle: s.liveTitle, firstPrompt: s.firstPrompt, userTurnCount: effectiveTurns,
    touchedFiles: s.touchedFiles, entities: s.entities,
  }, rules);
}

function enrichSession(s: SessionRecord, rules: RenameRulesConfig): EnrichedSession {
  const turns = computeEffectiveTurns(s);
  const synth = synthesizeForSession(s, rules, turns);
  const hasSignal = turns >= 2 || s.touchedFiles.length > 0 || s.entities.length > 0 || Boolean(s.outcomeSummary?.trim());
  const isLowValue = hasSignal ? false : isLowValuePrompt(cleanPromptText(s.firstPrompt), turns);
  return { ...s, snippet: s.outcomeSummary || s.userNote || s.firstPrompt || '', candidates: synth.candidates, isLowValue };
}

function matchesSessionFilter(session: EnrichedSession, filter: SessionFilter): boolean {
  if (filter === 'active') return !session.archived;
  if (filter === 'archived') return session.archived;
  if (filter === 'low_value') return session.isLowValue;
  if (filter === 'locked') return session.locked;
  if (filter === 'unnamed') return !(session.liveTitle ?? '').trim();
  return true;
}

function matchesProject(session: SessionRecord, projectId?: string): boolean {
  return !projectId || session.projectId === projectId || session.projectName === projectId;
}

function aggregateProjects(sessions: SessionRecord[]): ProjectSummary[] {
  const map = new Map<string, ProjectSummary>();
  for (const s of sessions) {
    const id = s.projectId || s.projectName || 'unassigned';
    const name = s.projectName || s.projectId || 'Unassigned';
    const existing = map.get(id);
    if (existing) existing.count += 1;
    else map.set(id, { id, name, count: 1 });
  }
  return Array.from(map.values()).sort((a, b) => b.count - a.count || a.name.localeCompare(b.name));
}

function extractJobMeta(payload: unknown): { kind: string; itemCount: number } {
  const rec = payload as { kind?: unknown; items?: unknown[] } | null;
  return {
    kind: typeof rec?.kind === 'string' ? rec.kind : 'unknown',
    itemCount: Array.isArray(rec?.items) ? rec.items.length : 0,
  };
}

function extractJobErrorSummary(summary: unknown): string {
  if (!summary || typeof summary !== 'object') return '同步失败';
  const rec = summary as { error?: unknown; outcomes?: unknown };
  if (typeof rec.error === 'string' && rec.error.trim()) return rec.error.trim();
  if (Array.isArray(rec.outcomes)) {
    const errOut = rec.outcomes.find(
      (o): o is { status?: unknown; error?: unknown } =>
        Boolean(o) && typeof o === 'object' && (o as { status?: unknown }).status === 'error'
    );
    if (errOut && typeof errOut.error === 'string' && errOut.error.trim()) return errOut.error.trim();
  }
  return '同步失败';
}

function pickDefined<T extends object>(obj: T): Partial<T> {
  const out: Partial<T> = {};
  for (const [key, value] of Object.entries(obj)) {
    if (value !== undefined) (out as Record<string, unknown>)[key] = value;
  }
  return out;
}

function mapQueueSyncItem(store: CompassStore, kind: 'manual-update' | 'batch-rename', item: QueueSyncItemInput): SyncJobItem {
  const cid = item.conversationId.trim();
  if (!cid) throw new Error('Each queueSync item requires a non-empty conversationId.');
  const annotations: SyncJobItem['annotations'] = pickDefined({
    title: item.title, pinned: item.pinned, starred: item.starred, archived: item.archived, tags: item.tags,
  });
  const localMeta = pickDefined({
    pinned: item.pinned, starred: item.starred, archived: item.archived, tags: item.tags,
    outcomeSummary: item.outcomeSummary, userNote: item.userNote,
  });
  if (kind === 'manual-update') {
    const nextLocked = item.locked !== undefined ? item.locked : (item.title !== undefined ? true : undefined);
    store.upsertSession({
      conversationId: cid, ...localMeta,
      ...(item.title !== undefined ? { liveTitle: item.title } : {}),
      ...(nextLocked !== undefined ? { locked: nextLocked } : {}),
      syncStatus: 'pending', syncError: null,
    }, { touchUpdatedAt: false });
  } else {
    const existing = store.getSession(cid);
    const lockedPatch = item.locked !== undefined ? { locked: item.locked } : {};
    if (!existing?.locked || Boolean(item.forceUnlock)) {
      store.upsertSession({
        conversationId: cid, ...localMeta, ...lockedPatch,
        ...(annotations.title !== undefined ? { liveTitle: annotations.title } : {}),
        syncStatus: 'pending', syncError: null,
      }, { touchUpdatedAt: false });
    } else if (Object.keys(localMeta).length > 0 || item.locked !== undefined) {
      store.upsertSession({ conversationId: cid, ...localMeta, ...lockedPatch }, { touchUpdatedAt: false });
    }
  }
  return {
    conversationId: cid, annotations,
    ...pickDefined({ outcomeSummary: item.outcomeSummary, userNote: item.userNote, forceUnlock: item.forceUnlock, locked: item.locked }),
  };
}

function coalescePendingManualUpdate(store: CompassStore, incoming: SyncJobItem): SyncJobItem {
  const incomingAnnKeys = new Set(Object.keys(incoming.annotations));
  let merged: SyncJobItem = { ...incoming, annotations: { ...incoming.annotations } };
  for (const job of store.listPendingJobs()) {
    const payload = job.payload as { kind?: unknown; items?: unknown } | null;
    if (!payload || payload.kind !== 'manual-update' || !Array.isArray(payload.items) || payload.items.length !== 1) {
      continue;
    }
    const oldItem = payload.items[0] as SyncJobItem | undefined;
    if (!oldItem || oldItem.conversationId !== incoming.conversationId) continue;
    const oldAnn = oldItem.annotations ?? {};
    const overlapsAnn = Object.keys(oldAnn).some((k) => incomingAnnKeys.has(k));
    const overlapsExtra =
      (incoming.locked !== undefined && oldItem.locked !== undefined) ||
      (incoming.outcomeSummary !== undefined && oldItem.outcomeSummary !== undefined) ||
      (incoming.userNote !== undefined && oldItem.userNote !== undefined);
    if (!overlapsAnn && !overlapsExtra) continue;
    merged = {
      ...oldItem,
      ...merged,
      annotations: { ...oldAnn, ...merged.annotations },
    };
    store.markJobStatus(job.jobId, 'cancelled', { superseded: true });
  }
  return merged;
}

function applyOptimisticRollback(store: CompassStore, snapshotId: string, items: SyncJobItem[]): void {
  const selectedIds = new Set(items.map((item) => item.conversationId));
  for (const entry of store.getSnapshotEntries(snapshotId)) {
    if (!selectedIds.has(entry.conversationId)) continue;
    const restoreLocked = entry.sourceKind === 'auto-rename' || entry.sourceKind === 'batch-rename'
      ? true : (entry.prevLocked ?? false);
    store.upsertSession({
      conversationId: entry.conversationId, liveTitle: entry.prevTitle ?? '', tags: entry.prevTags,
      locked: restoreLocked, stage: entry.prevStage ?? 0,
      lastAutoTitle: restoreLocked ? null : (entry.prevLastAutoTitle ?? null),
      syncStatus: 'pending', syncError: null,
    }, { touchUpdatedAt: false });
  }
}

function toRefineInput(conversationId: string, s: SessionRecord | null): Stage2RefineInput {
  return {
    conversationId, projectName: s?.projectName ?? null, gitBranch: s?.gitBranch ?? null,
    currentTitle: s?.liveTitle ?? null, firstPrompt: s?.firstPrompt ?? null,
    lastUserInput: s?.userNote ?? s?.outcomeSummary ?? null, userTurnCount: 2,
    touchedFiles: s?.touchedFiles ?? [], entities: s?.entities ?? [],
  };
}

export class CompassService {
  readonly pluginRoot: string;
  readonly dataDir: string;
  readonly projectsDir: string;
  readonly brainDir: string;
  readonly dbPath: string;
  readonly rulesPath: string;
  readonly legacyRulesPath: string;
  readonly syncCommands: { drainCommand: string; refreshCommand: string };

  constructor(options: CompassServiceOptions) {
    this.pluginRoot = path.resolve(options.pluginRoot);
    this.dataDir = path.resolve(options.dataDir);
    this.projectsDir = options.projectsDir?.trim()
      ? path.resolve(options.projectsDir) : path.join(os.homedir(), '.gemini', 'config', 'projects');
    this.brainDir = options.brainDir?.trim()
      ? path.resolve(options.brainDir) : path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
    this.dbPath = path.join(this.dataDir, 'index.db');
    this.rulesPath = path.join(this.dataDir, 'rename_rules.json');
    this.legacyRulesPath = options.legacyRulesPath?.trim()
      ? path.resolve(options.legacyRulesPath) : path.join(os.homedir(), '.gemini', 'companion-vault', 'rename_rules.json');
    this.syncCommands = buildSyncCommands(this.pluginRoot, this.dataDir);
  }

  private withStore<T>(fn: (store: CompassStore) => T): T {
    const store = new CompassStore(this.dbPath);
    try { return fn(store); } finally { store.close(); }
  }

  private ensureInitialized(store: CompassStore): void {
    bootstrapStoreIfEmpty(store, { projectsDir: this.projectsDir, brainDir: this.brainDir });
    if (!fs.existsSync(this.rulesPath) && fs.existsSync(this.legacyRulesPath) && !store.getSyncMeta('legacy_rules_migrated_at')) {
      try {
        importLegacyRulesFile(this.legacyRulesPath, this.rulesPath);
        store.setSyncMeta('legacy_rules_migrated_at', new Date().toISOString());
      } catch {
        // Ignore broken legacy rules files so cold-start initialization remains safe.
      }
    }
  }

  getState(input?: { query?: string; filter?: SessionFilter; projectId?: string; limit?: number }): CompassState {
    const filter: SessionFilter = input?.filter ?? 'all';
    const limit = Math.max(1, Math.min(input?.limit ?? 100, 500));

    return this.withStore((store) => {
      this.ensureInitialized(store);
      const { rules, warning: rulesWarning } = loadRulesFromFile(this.rulesPath);
      const allKnown = store.listSessions({ includeArchived: true, limit: 500 });
      const projects = aggregateProjects(allKnown);
      const includeArchived = filter === 'all' || filter === 'archived';
      const trimmedQuery = input?.query?.trim() ?? '';
      const baseRows = trimmedQuery
        ? store.searchSessions(trimmedQuery, { includeArchived, limit: Math.min(Math.max(limit * 3, 100), 200) })
        : allKnown;

      const sessions = baseRows
        .map((s) => enrichSession(s, rules))
        .filter((s) => matchesProject(s, input?.projectId) && matchesSessionFilter(s, filter))
        .slice(0, limit);

      const pendingJobs = store.listPendingJobs().map((j) => ({
        jobId: j.jobId, ...extractJobMeta(j.payload), createdAt: j.createdAt,
      }));
      const failedJobs: FailedJobSummary[] = store.listFailedJobs().map((j) => ({
        jobId: j.jobId, ...extractJobMeta(j.payload),
        createdAt: j.createdAt, updatedAt: j.updatedAt, errorSummary: extractJobErrorSummary(j.summary),
      }));
      const snapshots = store.listSnapshots().map((snap) => {
        const entries = store.getSnapshotEntries(snap.snapshotId);
        return {
          snapshotId: snap.snapshotId, createdAt: snap.createdAt, entryCount: snap.entryCount,
          sourceKind: snap.sourceKind ?? entries[0]?.sourceKind ?? null, entries,
        };
      });

      const legacyRulesAutoMigrated = Boolean(store.getSyncMeta('legacy_rules_migrated_at'));
      const legacyRulesAvailable =
        fs.existsSync(this.legacyRulesPath) && !fs.existsSync(this.rulesPath) && !legacyRulesAutoMigrated;

      return {
        ok: true, sessions, projects, rules, rulesWarning, pendingJobs, failedJobs, snapshots,
        syncCommands: this.syncCommands, legacyRulesAvailable, legacyRulesAutoMigrated,
        legacyRulesPath: this.legacyRulesPath, dataDir: this.dataDir,
      };
    });
  }

  searchSessions(input: {
    query?: string; filter?: SessionFilter; projectId?: string; includeArchived?: boolean; limit?: number;
  }): { ok: true; query: string; elapsedMs: number; sessions: EnrichedSession[] } {
    const started = performance.now();
    const query = input.query ?? '';
    const filter: SessionFilter = input.filter ?? 'all';
    const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
    const includeArchived = filter === 'archived' ? true : (input.includeArchived ?? (filter === 'all'));
    const sessions = this.withStore((store) => {
      this.ensureInitialized(store);
      const { rules } = loadRulesFromFile(this.rulesPath);
      return store
        .searchSessions(query, { includeArchived, limit: Math.min(Math.max(limit * 4, 100), 200) })
        .map((s) => enrichSession(s, rules))
        .filter((s) => matchesProject(s, input.projectId) && matchesSessionFilter(s, filter))
        .slice(0, limit);
    });
    return { ok: true, query, elapsedMs: Math.round((performance.now() - started) * 100) / 100, sessions };
  }

  saveLocalMeta(input: {
    conversationId: string; outcomeSummary?: string; userNote?: string; locked?: boolean; tags?: string[];
  }): { ok: true; session: EnrichedSession } {
    const conversationId = input.conversationId.trim();
    if (!conversationId) throw new Error('conversationId is required.');
    const { rules } = loadRulesFromFile(this.rulesPath);
    const saved = this.withStore((store) =>
      store.upsertSession({
        conversationId,
        ...pickDefined({ outcomeSummary: input.outcomeSummary, userNote: input.userNote, locked: input.locked, tags: input.tags }),
      }, { touchUpdatedAt: false })
    );
    return { ok: true, session: enrichSession(saved, rules) };
  }

  queueSync(input: {
    kind: 'manual-update' | 'batch-rename' | 'rollback';
    items?: QueueSyncItemInput[];
    snapshotId?: string;
    conversationIds?: string[];
  }): { ok: true; jobId: string; command: string; drainCommand: string; itemCount: number; pendingCount: number } {
    const jobId = `${input.kind}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;

    return this.withStore((store) => {
      let payload: SyncJobPayload;
      if (input.kind === 'rollback') {
        const snapshotId = input.snapshotId?.trim();
        if (!snapshotId) throw new Error('snapshotId is required for rollback jobs.');
        payload = buildRollbackJob(store, snapshotId, input.conversationIds);
        payload.jobId = jobId;
        applyOptimisticRollback(store, snapshotId, payload.items);
      } else {
        const rawItems = input.items ?? [];
        if (rawItems.length === 0) throw new Error(`items must be non-empty for "${input.kind}" jobs.`);
        let items = rawItems.map((item) => mapQueueSyncItem(store, input.kind as 'manual-update' | 'batch-rename', item));
        if (input.kind === 'manual-update' && items.length === 1 && items[0]) {
          items = [coalescePendingManualUpdate(store, items[0])];
        }
        payload = { jobId, kind: input.kind, items };
      }

      store.enqueueJob(jobId, payload);
      return {
        ok: true,
        jobId,
        command: buildJobSyncCommand(this.pluginRoot, this.dataDir, jobId),
        drainCommand: this.syncCommands.drainCommand,
        itemCount: payload.items.length,
        pendingCount: store.listPendingJobs().length,
      };
    });
  }

  manageJobs(input: { action: 'retry' | 'cancel' | 'retry_all' | 'dismiss_failed'; jobId?: string }): {
    ok: true; action: 'retry' | 'cancel' | 'retry_all' | 'dismiss_failed';
    affected: number; pendingCount: number; failedCount: number;
  } {
    return this.withStore((store) => {
      let affected = 0;
      if (input.action === 'retry' || input.action === 'cancel') {
        const jobId = input.jobId?.trim();
        if (!jobId) throw new Error(`jobId is required for manageJobs action "${input.action}".`);
        affected = (input.action === 'retry' ? store.retryJob(jobId) : store.cancelJob(jobId)) ? 1 : 0;
      } else {
        for (const job of store.listFailedJobs()) {
          if (input.action === 'retry_all' ? store.retryJob(job.jobId) : store.cancelJob(job.jobId)) affected += 1;
        }
      }
      return {
        ok: true, action: input.action, affected,
        pendingCount: store.listPendingJobs().length, failedCount: store.listFailedJobs().length,
      };
    });
  }

  saveRules(input: { rulesJson: string }): { ok: true; rules: RenameRulesConfig; savedAt: string } {
    const { rules } = parseRulesJson(input.rulesJson);
    writeRulesAtomic(this.rulesPath, rules);
    return { ok: true, rules, savedAt: new Date().toISOString() };
  }

  importLegacyRules(input: { sourcePath?: string }): { ok: true; rules: RenameRulesConfig; sourcePath: string } {
    const sourcePath = input.sourcePath?.trim() ? path.resolve(input.sourcePath.trim()) : this.legacyRulesPath;
    const rules = importLegacyRulesFile(sourcePath, this.rulesPath);
    this.withStore((store) => { store.setSyncMeta('legacy_rules_migrated_at', new Date().toISOString()); });
    return { ok: true, rules, sourcePath };
  }

  sandboxPreview(input: { rulesJson?: string; limit?: number }): {
    ok: true; total: number; changedCount: number; rows: SandboxPreviewRow[];
  } {
    const rules = input.rulesJson?.trim() ? parseRulesJson(input.rulesJson).rules : loadRulesFromFile(this.rulesPath).rules;
    const limit = Math.max(1, Math.min(input.limit ?? 20, 50));
    const sessions = this.withStore((store) => store.listSessions({ includeArchived: true, limit }));
    const rows: SandboxPreviewRow[] = sessions.map((s) => {
      const synth = synthesizeForSession(s, rules);
      const currentTitle = s.liveTitle ?? null;
      return {
        conversationId: s.conversationId, projectName: s.projectName, gitBranch: s.gitBranch, currentTitle,
        suggestedTitle: synth.title, candidates: synth.candidates, matchedRuleId: synth.matchedRuleId,
        preservedExisting: synth.preservedExisting, isLowValue: synth.isLowValue,
        changed: synth.title !== (currentTitle ?? ''), locked: s.locked,
      };
    });
    return { ok: true, total: rows.length, changedCount: rows.filter((r) => r.changed).length, rows };
  }

  async aiPolishBatch(input: {
    conversationIds: string[]; model?: string; timeoutMs?: number;
  }): Promise<{ ok: true; results: AiPolishResultItem[] }> {
    const ids = Array.from(new Set(input.conversationIds.map((id) => id.trim()).filter(Boolean))).slice(0, 20);
    if (ids.length === 0) return { ok: true, results: [] };
    const { rules } = loadRulesFromFile(this.rulesPath);
    const refineInputs = this.withStore((store) => ids.map((id) => toRefineInput(id, store.getSession(id))));
    const refined = await refineSessionsBatch(refineInputs, {
      rules: rules ?? DEFAULT_RULES, model: input.model, timeoutMs: input.timeoutMs,
    });
    return {
      ok: true,
      results: refined.map(({ conversationId, result }) => ({
        conversationId, title: result.title, tags: result.tags, outcomeSummary: result.outcomeSummary,
        source: result.source, ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        durationMs: result.durationMs,
      })),
    };
  }
}
