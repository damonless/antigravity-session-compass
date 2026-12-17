import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { refineSessionsBatch } from '../ai/agy-refiner.js';
import type { Stage2RefineInput } from '../ai/stage2-prompt.js';
import { CompassStore, type SessionRecord, type SnapshotEntry } from '../index/store.js';
import { DEFAULT_RULES, importLegacyRules as importLegacyRulesFile, loadRulesFromFile, parseRulesJson, writeRulesAtomic } from '../rules/rules-loader.js';
import { cleanPromptText, isLowValuePrompt, synthesizeTitle } from '../rules/title-synthesizer.js';
import type { RenameRulesConfig, SynthesizeResult } from '../rules/types.js';
import { buildRollbackJob, type SyncJobItem, type SyncJobPayload } from '../sync/sync-executor.js';

export type SessionFilter = 'all' | 'active' | 'archived' | 'low_value' | 'locked' | 'unnamed';

export interface CompassServiceOptions { pluginRoot: string; dataDir: string; projectsDir?: string; legacyRulesPath?: string; }
export interface EnrichedSession extends SessionRecord { snippet: string; candidates: string[]; isLowValue: boolean; }
export interface ProjectSummary { id: string; name: string; count: number; }
export interface AiPolishResultItem { conversationId: string; title: string; tags: string[]; outcomeSummary: string; source: 'ai' | 'fallback'; fallbackReason?: string; durationMs: number; }

export interface CompassState {
  ok: true;
  sessions: EnrichedSession[];
  projects: ProjectSummary[];
  rules: RenameRulesConfig;
  rulesWarning: string | null;
  pendingJobs: Array<{ jobId: string; kind: string; itemCount: number; createdAt: string }>;
  snapshots: Array<{ snapshotId: string; createdAt: string; entryCount: number; entries: SnapshotEntry[] }>;
  syncCommands: { drainCommand: string; refreshCommand: string };
  legacyRulesAvailable: boolean;
  legacyRulesPath: string;
  dataDir: string;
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

function buildSyncCommands(pluginRoot: string, dataDir: string): { drainCommand: string; refreshCommand: string } {
  const scriptPosix = toPosixPath(path.join(pluginRoot, 'scripts', 'apply-sync.mjs'));
  const dataDirPosix = toPosixPath(dataDir);
  if (scriptPosix.includes('"') || dataDirPosix.includes('"')) {
    throw new Error('Resolved paths for apply-sync commands must not contain double quotes.');
  }
  return {
    drainCommand: `node "${scriptPosix}" --drain --data-dir "${dataDirPosix}"`,
    refreshCommand: `node "${scriptPosix}" --refresh-only --data-dir "${dataDirPosix}"`,
  };
}

const SAFE_JOB_ID_RE = /^[A-Za-z0-9_-]+$/;

function buildJobSyncCommand(pluginRoot: string, dataDir: string, jobId: string): string {
  if (!SAFE_JOB_ID_RE.test(jobId)) {
    throw new Error(`Invalid jobId "${jobId}" for apply-sync command.`);
  }
  const scriptPosix = toPosixPath(path.join(pluginRoot, 'scripts', 'apply-sync.mjs'));
  const dataDirPosix = toPosixPath(dataDir);
  if (scriptPosix.includes('"') || dataDirPosix.includes('"')) {
    throw new Error('Resolved paths for apply-sync command must not contain double quotes.');
  }
  return `node "${scriptPosix}" --job ${jobId} --data-dir "${dataDirPosix}"`;
}

function synthesizeForSession(session: SessionRecord, rules: RenameRulesConfig): SynthesizeResult {
  return synthesizeTitle(
    {
      conversationId: session.conversationId,
      projectName: session.projectName,
      gitBranchHint: session.gitBranch,
      currentTitle: session.liveTitle,
      firstPrompt: session.firstPrompt,
      userTurnCount: 1,
      touchedFiles: session.touchedFiles,
      entities: session.entities,
    },
    rules
  );
}

function enrichSession(session: SessionRecord, rules: RenameRulesConfig): EnrichedSession {
  const synth = synthesizeForSession(session, rules);
  return {
    ...session,
    snippet: session.outcomeSummary || session.userNote || session.firstPrompt || '',
    candidates: synth.candidates,
    isLowValue: isLowValuePrompt(cleanPromptText(session.firstPrompt), 1),
  };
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

function mapQueueSyncItem(store: CompassStore, item: QueueSyncItemInput): SyncJobItem {
  const cid = item.conversationId.trim();
  if (!cid) throw new Error('Each queueSync item requires a non-empty conversationId.');
  if (item.outcomeSummary !== undefined || item.userNote !== undefined || item.locked !== undefined) {
    store.upsertSession({
      conversationId: cid,
      ...(item.outcomeSummary !== undefined ? { outcomeSummary: item.outcomeSummary } : {}),
      ...(item.userNote !== undefined ? { userNote: item.userNote } : {}),
      ...(item.locked !== undefined ? { locked: item.locked } : {}),
    });
  }
  return {
    conversationId: cid,
    annotations: {
      ...(item.title !== undefined ? { title: item.title } : {}),
      ...(item.pinned !== undefined ? { pinned: item.pinned } : {}),
      ...(item.starred !== undefined ? { starred: item.starred } : {}),
      ...(item.archived !== undefined ? { archived: item.archived } : {}),
      ...(item.tags !== undefined ? { tags: item.tags } : {}),
    },
    ...(item.outcomeSummary !== undefined ? { outcomeSummary: item.outcomeSummary } : {}),
    ...(item.userNote !== undefined ? { userNote: item.userNote } : {}),
    ...(item.forceUnlock !== undefined ? { forceUnlock: item.forceUnlock } : {}),
  };
}

function toRefineInput(conversationId: string, session: SessionRecord | null): Stage2RefineInput {
  return {
    conversationId,
    projectName: session?.projectName ?? null,
    gitBranch: session?.gitBranch ?? null,
    currentTitle: session?.liveTitle ?? null,
    firstPrompt: session?.firstPrompt ?? null,
    lastUserInput: session?.userNote ?? session?.outcomeSummary ?? null,
    userTurnCount: 2,
    touchedFiles: session?.touchedFiles ?? [],
    entities: session?.entities ?? [],
  };
}

export class CompassService {
  readonly pluginRoot: string;
  readonly dataDir: string;
  readonly dbPath: string;
  readonly rulesPath: string;
  readonly legacyRulesPath: string;
  readonly syncCommands: { drainCommand: string; refreshCommand: string };

  constructor(options: CompassServiceOptions) {
    this.pluginRoot = path.resolve(options.pluginRoot);
    this.dataDir = path.resolve(options.dataDir);
    this.dbPath = path.join(this.dataDir, 'index.db');
    this.rulesPath = path.join(this.dataDir, 'rename_rules.json');
    this.legacyRulesPath = options.legacyRulesPath
      ? path.resolve(options.legacyRulesPath)
      : path.join(os.homedir(), '.gemini', 'companion-vault', 'rename_rules.json');
    this.syncCommands = buildSyncCommands(this.pluginRoot, this.dataDir);
  }

  private withStore<T>(fn: (store: CompassStore) => T): T {
    const store = new CompassStore(this.dbPath);
    try { return fn(store); } finally { store.close(); }
  }

  getState(input?: { query?: string; filter?: SessionFilter; projectId?: string; limit?: number }): CompassState {
    const filter: SessionFilter = input?.filter ?? 'all';
    const limit = Math.max(1, Math.min(input?.limit ?? 100, 500));
    const { rules, warning: rulesWarning } = loadRulesFromFile(this.rulesPath);

    return this.withStore((store) => {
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

      const pendingJobs = store.listPendingJobs().map((job) => {
        const payload = job.payload as { kind?: unknown; items?: unknown[] } | null;
        return {
          jobId: job.jobId,
          kind: typeof payload?.kind === 'string' ? payload.kind : 'unknown',
          itemCount: Array.isArray(payload?.items) ? payload.items.length : 0,
          createdAt: job.createdAt,
        };
      });

      const snapshots = store.listSnapshots().map((snap) => ({
        snapshotId: snap.snapshotId,
        createdAt: snap.createdAt,
        entryCount: snap.entryCount,
        entries: store.getSnapshotEntries(snap.snapshotId),
      }));

      return {
        ok: true,
        sessions,
        projects,
        rules,
        rulesWarning,
        pendingJobs,
        snapshots,
        syncCommands: this.syncCommands,
        legacyRulesAvailable: fs.existsSync(this.legacyRulesPath),
        legacyRulesPath: this.legacyRulesPath,
        dataDir: this.dataDir,
      };
    });
  }

  searchSessions(input: {
    query?: string;
    filter?: SessionFilter;
    projectId?: string;
    includeArchived?: boolean;
    limit?: number;
  }): { ok: true; query: string; elapsedMs: number; sessions: EnrichedSession[] } {
    const started = performance.now();
    const query = input.query ?? '';
    const filter: SessionFilter = input.filter ?? 'all';
    const limit = Math.max(1, Math.min(input.limit ?? 50, 200));
    const includeArchived = filter === 'archived' ? true : (input.includeArchived ?? input.filter === 'all');
    const { rules } = loadRulesFromFile(this.rulesPath);

    const sessions = this.withStore((store) =>
      store
        .searchSessions(query, { includeArchived, limit: Math.min(Math.max(limit * 4, 100), 200) })
        .map((s) => enrichSession(s, rules))
        .filter((s) => matchesProject(s, input.projectId) && matchesSessionFilter(s, filter))
        .slice(0, limit)
    );

    const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
    return { ok: true, query, elapsedMs, sessions };
  }

  saveLocalMeta(input: {
    conversationId: string;
    outcomeSummary?: string;
    userNote?: string;
    locked?: boolean;
    tags?: string[];
  }): { ok: true; session: EnrichedSession } {
    const conversationId = input.conversationId.trim();
    if (!conversationId) throw new Error('conversationId is required.');
    const { rules } = loadRulesFromFile(this.rulesPath);
    const saved = this.withStore((store) =>
      store.upsertSession({
        conversationId,
        ...(input.outcomeSummary !== undefined ? { outcomeSummary: input.outcomeSummary } : {}),
        ...(input.userNote !== undefined ? { userNote: input.userNote } : {}),
        ...(input.locked !== undefined ? { locked: input.locked } : {}),
        ...(input.tags !== undefined ? { tags: input.tags } : {}),
      })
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
      } else {
        const rawItems = input.items ?? [];
        if (rawItems.length === 0) throw new Error(`items must be non-empty for "${input.kind}" jobs.`);
        const items = rawItems.map((item) => mapQueueSyncItem(store, item));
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

  saveRules(input: { rulesJson: string }): { ok: true; rules: RenameRulesConfig; savedAt: string } {
    const { rules } = parseRulesJson(input.rulesJson);
    writeRulesAtomic(this.rulesPath, rules);
    return { ok: true, rules, savedAt: new Date().toISOString() };
  }

  importLegacyRules(input: { sourcePath?: string }): { ok: true; rules: RenameRulesConfig; sourcePath: string } {
    const sourcePath = input.sourcePath?.trim() ? path.resolve(input.sourcePath.trim()) : this.legacyRulesPath;
    const rules = importLegacyRulesFile(sourcePath, this.rulesPath);
    return { ok: true, rules, sourcePath };
  }

  sandboxPreview(input: { rulesJson?: string; limit?: number }): {
    ok: true;
    total: number;
    changedCount: number;
    rows: SandboxPreviewRow[];
  } {
    const rules = input.rulesJson !== undefined && input.rulesJson.trim() !== ''
      ? parseRulesJson(input.rulesJson).rules
      : loadRulesFromFile(this.rulesPath).rules;
    const limit = Math.max(1, Math.min(input.limit ?? 20, 50));

    const sessions = this.withStore((store) => store.listSessions({ includeArchived: true, limit }));
    const rows: SandboxPreviewRow[] = sessions.map((s) => {
      const synth = synthesizeForSession(s, rules);
      const currentTitle = s.liveTitle ?? null;
      return {
        conversationId: s.conversationId,
        projectName: s.projectName,
        gitBranch: s.gitBranch,
        currentTitle,
        suggestedTitle: synth.title,
        candidates: synth.candidates,
        matchedRuleId: synth.matchedRuleId,
        preservedExisting: synth.preservedExisting,
        isLowValue: synth.isLowValue,
        changed: synth.title !== (currentTitle ?? ''),
        locked: s.locked,
      };
    });
    return { ok: true, total: rows.length, changedCount: rows.filter((r) => r.changed).length, rows };
  }

  async aiPolishBatch(input: {
    conversationIds: string[];
    model?: string;
    timeoutMs?: number;
  }): Promise<{ ok: true; results: AiPolishResultItem[] }> {
    const ids = Array.from(new Set(input.conversationIds.map((id) => id.trim()).filter(Boolean))).slice(0, 20);
    if (ids.length === 0) return { ok: true, results: [] };

    const { rules } = loadRulesFromFile(this.rulesPath);
    const refineInputs = this.withStore((store) => ids.map((id) => toRefineInput(id, store.getSession(id))));
    const refined = await refineSessionsBatch(refineInputs, {
      rules: rules ?? DEFAULT_RULES,
      model: input.model,
      timeoutMs: input.timeoutMs,
    });

    return {
      ok: true,
      results: refined.map(({ conversationId, result }) => ({
        conversationId,
        title: result.title,
        tags: result.tags,
        outcomeSummary: result.outcomeSummary,
        source: result.source,
        ...(result.fallbackReason ? { fallbackReason: result.fallbackReason } : {}),
        durationMs: result.durationMs,
      })),
    };
  }
}
