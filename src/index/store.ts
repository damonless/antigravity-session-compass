import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from './schema.js';
import type {
  JobStatus,
  PendingJobRecord,
  SessionRecord,
  SessionSearchResult,
  SnapshotBatchSummary,
  SnapshotEntry,
  SyncStatus,
} from './types.js';

export type {
  JobStatus,
  PendingJobRecord,
  SessionRecord,
  SessionSearchResult,
  SnapshotBatchSummary,
  SnapshotEntry,
  SyncStatus,
} from './types.js';

const MAX_SNAPSHOT_BATCHES = 15;
const SHORT_CJK_RE = /[\u4e00-\u9fff]/;

function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function parseSyncStatus(raw: unknown): SyncStatus {
  return raw === 'pending' || raw === 'failed' ? raw : 'synced';
}

function rowToSession(row: Record<string, unknown>): SessionRecord {
  return {
    conversationId: String(row.conversation_id),
    projectId: (row.project_id as string | null) ?? null,
    projectName: (row.project_name as string | null) ?? null,
    gitBranch: (row.git_branch as string | null) ?? null,
    liveTitle: (row.live_title as string | null) ?? null,
    lastAutoTitle: (row.last_auto_title as string | null) ?? null,
    locked: Number(row.locked ?? 0) === 1,
    stage: Number(row.stage ?? 0),
    pinned: Number(row.pinned ?? 0) === 1,
    starred: Number(row.starred ?? 0) === 1,
    archived: Number(row.archived ?? 0) === 1,
    tags: parseJsonArray(row.tags_json),
    groupId: (row.group_id as string | null) ?? null,
    firstPrompt: (row.first_prompt as string | null) ?? null,
    outcomeSummary: (row.outcome_summary as string | null) ?? null,
    userNote: (row.user_note as string | null) ?? null,
    touchedFiles: parseJsonArray(row.touched_files_json),
    entities: parseJsonArray(row.entities_json),
    syncStatus: parseSyncStatus(row.sync_status),
    syncError: (row.sync_error as string | null) ?? null,
    userTurnCount: Number(row.user_turn_count ?? 0),
    updatedAt: String(row.updated_at ?? ''),
  };
}

function rowToJob(row: Record<string, unknown>): PendingJobRecord {
  return {
    jobId: String(row.job_id),
    payload: JSON.parse(String(row.payload_json)),
    status: String(row.status),
    summary: row.summary_json ? JSON.parse(String(row.summary_json)) : null,
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

function extractJobTargets(payload: unknown): string[] {
  if (!payload || typeof payload !== 'object') return [];
  const items = (payload as { items?: unknown }).items;
  if (!Array.isArray(items)) return [];
  const ids = new Set<string>();
  for (const item of items) {
    if (item && typeof item === 'object' && typeof (item as { conversationId?: unknown }).conversationId === 'string') {
      const cid = (item as { conversationId: string }).conversationId.trim();
      if (cid) ids.add(cid);
    }
  }
  return Array.from(ids);
}

function escapeFtsToken(token: string): string {
  return `"${token.replace(/"/g, '""')}"`;
}

function hasShortCjkToken(tokens: string[]): boolean {
  return tokens.some((t) => SHORT_CJK_RE.test(t) && t.length < 3);
}

export class CompassStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    initializeSchema(this.db);
  }

  close(): void {
    this.db.close();
  }

  getSession(conversationId: string): SessionRecord | null {
    const row = this.db
      .prepare('SELECT * FROM sessions WHERE conversation_id = ?')
      .get(conversationId) as Record<string, unknown> | undefined;
    return row ? rowToSession(row) : null;
  }

  upsertSession(
    patch: Partial<SessionRecord> & { conversationId: string },
    options?: { touchUpdatedAt?: boolean }
  ): SessionRecord {
    const existing = this.getSession(patch.conversationId);
    const updatedAt =
      patch.updatedAt !== undefined
        ? patch.updatedAt
        : options?.touchUpdatedAt === false && existing?.updatedAt
          ? existing.updatedAt
          : new Date().toISOString();

    const merged: SessionRecord = {
      conversationId: patch.conversationId,
      projectId: patch.projectId !== undefined ? patch.projectId : (existing?.projectId ?? null),
      projectName: patch.projectName !== undefined ? patch.projectName : (existing?.projectName ?? null),
      gitBranch: patch.gitBranch !== undefined ? patch.gitBranch : (existing?.gitBranch ?? null),
      liveTitle: patch.liveTitle !== undefined ? patch.liveTitle : (existing?.liveTitle ?? null),
      lastAutoTitle: patch.lastAutoTitle !== undefined ? patch.lastAutoTitle : (existing?.lastAutoTitle ?? null),
      locked: patch.locked !== undefined ? patch.locked : (existing?.locked ?? false),
      stage: patch.stage !== undefined ? patch.stage : (existing?.stage ?? 0),
      pinned: patch.pinned !== undefined ? patch.pinned : (existing?.pinned ?? false),
      starred: patch.starred !== undefined ? patch.starred : (existing?.starred ?? false),
      archived: patch.archived !== undefined ? patch.archived : (existing?.archived ?? false),
      tags: patch.tags !== undefined ? patch.tags : (existing?.tags ?? []),
      groupId: patch.groupId !== undefined ? patch.groupId : (existing?.groupId ?? null),
      firstPrompt: patch.firstPrompt !== undefined ? patch.firstPrompt : (existing?.firstPrompt ?? null),
      outcomeSummary: patch.outcomeSummary !== undefined ? patch.outcomeSummary : (existing?.outcomeSummary ?? null),
      userNote: patch.userNote !== undefined ? patch.userNote : (existing?.userNote ?? null),
      touchedFiles: patch.touchedFiles !== undefined ? patch.touchedFiles : (existing?.touchedFiles ?? []),
      entities: patch.entities !== undefined ? patch.entities : (existing?.entities ?? []),
      syncStatus: patch.syncStatus !== undefined ? patch.syncStatus : (existing?.syncStatus ?? 'synced'),
      syncError: patch.syncError !== undefined ? patch.syncError : (existing?.syncError ?? null),
      userTurnCount: patch.userTurnCount !== undefined ? patch.userTurnCount : (existing?.userTurnCount ?? 0),
      updatedAt,
    };

    this.db.exec('BEGIN');
    try {
      this.db.prepare(`
        INSERT INTO sessions (
          conversation_id, project_id, project_name, git_branch, live_title, last_auto_title,
          locked, stage, pinned, starred, archived, tags_json, group_id,
          first_prompt, outcome_summary, user_note, touched_files_json, entities_json,
          sync_status, sync_error, user_turn_count, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          project_id = excluded.project_id, project_name = excluded.project_name,
          git_branch = excluded.git_branch, live_title = excluded.live_title,
          last_auto_title = excluded.last_auto_title, locked = excluded.locked,
          stage = excluded.stage, pinned = excluded.pinned, starred = excluded.starred,
          archived = excluded.archived, tags_json = excluded.tags_json, group_id = excluded.group_id,
          first_prompt = excluded.first_prompt, outcome_summary = excluded.outcome_summary,
          user_note = excluded.user_note, touched_files_json = excluded.touched_files_json,
          entities_json = excluded.entities_json, sync_status = excluded.sync_status,
          sync_error = excluded.sync_error, user_turn_count = excluded.user_turn_count,
          updated_at = excluded.updated_at
      `).run(
        merged.conversationId, merged.projectId, merged.projectName, merged.gitBranch,
        merged.liveTitle, merged.lastAutoTitle, merged.locked ? 1 : 0, merged.stage,
        merged.pinned ? 1 : 0, merged.starred ? 1 : 0, merged.archived ? 1 : 0,
        JSON.stringify(merged.tags), merged.groupId, merged.firstPrompt, merged.outcomeSummary,
        merged.userNote, JSON.stringify(merged.touchedFiles), JSON.stringify(merged.entities),
        merged.syncStatus, merged.syncError, merged.userTurnCount, merged.updatedAt
      );

      this.db.prepare('DELETE FROM sessions_fts WHERE conversation_id = ?').run(merged.conversationId);
      this.db.prepare(`
        INSERT INTO sessions_fts (
          conversation_id, project_name, git_branch, live_title, tags_text,
          outcome_summary, user_note, touched_files_text, entities_text, first_prompt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        merged.conversationId, merged.projectName ?? '', merged.gitBranch ?? '',
        merged.liveTitle ?? '', merged.tags.join(' '), merged.outcomeSummary ?? '',
        merged.userNote ?? '', merged.touchedFiles.join(' '), merged.entities.join(' '),
        merged.firstPrompt ?? ''
      );
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }

    return merged;
  }

  markLocked(conversationId: string, liveTitle: string): SessionRecord {
    return this.upsertSession(
      { conversationId, liveTitle, locked: true, syncStatus: 'synced', syncError: null },
      { touchUpdatedAt: false }
    );
  }

  listSessions(options: { includeArchived?: boolean; projectId?: string; limit?: number } = {}): SessionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (!options.includeArchived) clauses.push('archived = 0');
    if (options.projectId) {
      clauses.push('project_id = ?');
      params.push(options.projectId);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const limit = Math.max(1, Math.min(options.limit ?? 100, 500));
    params.push(limit);
    const rows = this.db
      .prepare(`SELECT * FROM sessions ${where} ORDER BY pinned DESC, updated_at DESC LIMIT ?`)
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map(rowToSession);
  }

  searchSessions(query: string, options: { includeArchived?: boolean; limit?: number } = {}): SessionSearchResult[] {
    const tokens = String(query ?? '').trim().split(/\s+/).filter(Boolean);
    const limit = Math.max(1, Math.min(options.limit ?? 50, 200));
    if (tokens.length === 0) {
      return this.listSessions({ includeArchived: options.includeArchived, limit }).map((s) => ({
        ...s,
        snippet: s.outcomeSummary || s.userNote || s.firstPrompt || '',
      }));
    }

    const archiveClause = options.includeArchived ? '' : 'AND s.archived = 0';
    if (!hasShortCjkToken(tokens)) {
      const ftsExpr = tokens.map(escapeFtsToken).join(' AND ');
      try {
        const ftsRows = this.db.prepare(`
          SELECT s.*, COALESCE(s.outcome_summary, s.user_note, s.first_prompt, '') AS hit_snippet
          FROM sessions_fts f
          JOIN sessions s ON s.conversation_id = f.conversation_id
          WHERE sessions_fts MATCH ? ${archiveClause}
          ORDER BY bm25(sessions_fts), s.updated_at DESC
          LIMIT ?
        `).all(ftsExpr, limit) as Array<Record<string, unknown>>;
        if (ftsRows.length > 0) {
          return ftsRows.map((r) => ({ ...rowToSession(r), snippet: String(r.hit_snippet ?? '') }));
        }
      } catch {
        // Fall through to parameterized LIKE fallback when FTS5 syntax rejects input.
      }
    }

    const combinedExpr = `COALESCE(project_name,'') || ' ' || COALESCE(git_branch,'') || ' ' || COALESCE(live_title,'') || ' ' || COALESCE(tags_json,'') || ' ' || COALESCE(outcome_summary,'') || ' ' || COALESCE(user_note,'') || ' ' || COALESCE(touched_files_json,'') || ' ' || COALESCE(entities_json,'') || ' ' || COALESCE(first_prompt,'')`;
    const likeClauses = tokens.map(() => `(${combinedExpr}) LIKE ? ESCAPE '\\'`);
    const likeParams = tokens.map((t) => `%${t.replace(/[\\%_]/g, '\\$&')}%`);
    const whereArchived = options.includeArchived ? '' : 'AND archived = 0';
    const rows = this.db.prepare(`
      SELECT *, COALESCE(outcome_summary, user_note, first_prompt, '') AS hit_snippet
      FROM sessions
      WHERE ${likeClauses.join(' AND ')} ${whereArchived}
      ORDER BY pinned DESC, updated_at DESC
      LIMIT ?
    `).all(...likeParams, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => ({ ...rowToSession(r), snippet: String(r.hit_snippet ?? '') }));
  }

  createSnapshot(snapshotId: string, entries: SnapshotEntry[]): void {
    if (entries.length === 0) return;
    const now = new Date().toISOString();
    this.db.exec('BEGIN');
    try {
      const insert = this.db.prepare(`
        INSERT OR REPLACE INTO snapshots (
          snapshot_id, conversation_id, prev_title, new_title, prev_tags_json,
          prev_locked, prev_stage, prev_last_auto_title, source_kind, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `);
      for (const e of entries) {
        insert.run(
          snapshotId, e.conversationId, e.prevTitle, e.newTitle, JSON.stringify(e.prevTags ?? []),
          e.prevLocked ? 1 : 0, e.prevStage ?? 0, e.prevLastAutoTitle ?? null,
          e.sourceKind ?? null, e.createdAt ?? now
        );
      }
      this.db.prepare(`
        DELETE FROM snapshots WHERE snapshot_id NOT IN (
          SELECT snapshot_id FROM (
            SELECT snapshot_id, MAX(created_at) AS latest_at FROM snapshots
            GROUP BY snapshot_id ORDER BY latest_at DESC LIMIT ?
          )
        )
      `).run(MAX_SNAPSHOT_BATCHES);
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  listSnapshots(limit = MAX_SNAPSHOT_BATCHES): SnapshotBatchSummary[] {
    const rows = this.db.prepare(`
      SELECT snapshot_id, MAX(created_at) AS created_at, COUNT(*) AS entry_count, MAX(source_kind) AS source_kind
      FROM snapshots GROUP BY snapshot_id ORDER BY created_at DESC LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      snapshotId: String(r.snapshot_id),
      createdAt: String(r.created_at),
      entryCount: Number(r.entry_count ?? 0),
      sourceKind: (r.source_kind as string | null) ?? null,
    }));
  }

  getSnapshotEntries(snapshotId: string): SnapshotEntry[] {
    const rows = this.db
      .prepare('SELECT * FROM snapshots WHERE snapshot_id = ? ORDER BY conversation_id')
      .all(snapshotId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      snapshotId: String(r.snapshot_id),
      conversationId: String(r.conversation_id),
      prevTitle: (r.prev_title as string | null) ?? null,
      newTitle: (r.new_title as string | null) ?? null,
      prevTags: parseJsonArray(r.prev_tags_json),
      prevLocked: Number(r.prev_locked ?? 0) === 1,
      prevStage: Number(r.prev_stage ?? 0),
      prevLastAutoTitle: (r.prev_last_auto_title as string | null) ?? null,
      sourceKind: (r.source_kind as string | null) ?? null,
      createdAt: String(r.created_at),
    }));
  }

  getSyncMeta(key: string): string | null {
    const row = this.db
      .prepare('SELECT value FROM sync_meta WHERE key = ?')
      .get(key) as { value?: unknown } | undefined;
    return typeof row?.value === 'string' ? row.value : null;
  }

  setSyncMeta(key: string, value: string): void {
    this.db.prepare(`
      INSERT INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(key, value, new Date().toISOString());
  }

  enqueueJob(jobId: string, payload: unknown): void {
    const now = new Date().toISOString();
    this.db.prepare(`
      INSERT OR REPLACE INTO pending_jobs (job_id, payload_json, status, summary_json, created_at, updated_at)
      VALUES (?, ?, 'pending', NULL, ?, ?)
    `).run(jobId, JSON.stringify(payload), now, now);
  }

  getJob(jobId: string): PendingJobRecord | null {
    const row = this.db
      .prepare('SELECT * FROM pending_jobs WHERE job_id = ?')
      .get(jobId) as Record<string, unknown> | undefined;
    return row ? rowToJob(row) : null;
  }

  listPendingJobs(): PendingJobRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM pending_jobs WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map(rowToJob);
  }

  listJobs(statuses?: JobStatus[]): PendingJobRecord[] {
    if (statuses !== undefined && statuses.length === 0) return [];
    const where = statuses ? `WHERE status IN (${statuses.map(() => '?').join(', ')})` : '';
    const rows = this.db
      .prepare(`SELECT * FROM pending_jobs ${where} ORDER BY updated_at DESC`)
      .all(...(statuses ?? [])) as Array<Record<string, unknown>>;
    return rows.map(rowToJob);
  }

  listFailedJobs(): PendingJobRecord[] {
    return this.listJobs(['failed']);
  }

  markJobStatus(jobId: string, status: JobStatus, summary?: unknown): void {
    const summaryJson = summary === undefined || summary === null ? null : JSON.stringify(summary);
    this.db.prepare(`
      UPDATE pending_jobs SET status = ?, summary_json = ?, updated_at = ? WHERE job_id = ?
    `).run(status, summaryJson, new Date().toISOString(), jobId);
  }

  supersedePendingJobsForConversation(conversationId: string, kinds?: string[]): number {
    let count = 0;
    for (const job of this.listPendingJobs()) {
      const payload = job.payload as { kind?: unknown; items?: unknown } | null;
      if (!payload || typeof payload !== 'object' || !Array.isArray(payload.items) || payload.items.length !== 1) {
        continue;
      }
      if (kinds !== undefined && !kinds.includes(String(payload.kind ?? ''))) continue;
      const onlyItem = payload.items[0] as { conversationId?: unknown } | null;
      if (onlyItem && typeof onlyItem === 'object' && onlyItem.conversationId === conversationId) {
        this.markJobStatus(job.jobId, 'cancelled', { superseded: true });
        count += 1;
      }
    }
    return count;
  }

  retryJob(jobId: string): boolean {
    const job = this.getJob(jobId);
    if (!job || job.status !== 'failed') return false;
    this.markJobStatus(jobId, 'pending', null);
    for (const cid of extractJobTargets(job.payload)) {
      this.upsertSession({ conversationId: cid, syncStatus: 'pending', syncError: null }, { touchUpdatedAt: false });
    }
    return true;
  }

  cancelJob(jobId: string): boolean {
    const job = this.getJob(jobId);
    if (!job || (job.status !== 'pending' && job.status !== 'failed')) return false;
    this.markJobStatus(jobId, 'cancelled', { cancelled: true });
    const affectedIds = extractJobTargets(job.payload);
    if (affectedIds.length === 0) return true;

    const activeJobs = this.listJobs(['pending', 'failed']);
    for (const cid of affectedIds) {
      const session = this.getSession(cid);
      if (!session) continue;
      let hasPending = false;
      let hasFailed = false;
      for (const active of activeJobs) {
        if (!extractJobTargets(active.payload).includes(cid)) continue;
        if (active.status === 'pending') hasPending = true;
        else if (active.status === 'failed') hasFailed = true;
      }
      if (hasPending) {
        this.upsertSession({ conversationId: cid, syncStatus: 'pending', syncError: null }, { touchUpdatedAt: false });
      } else if (!hasFailed) {
        this.upsertSession({ conversationId: cid, syncStatus: 'synced', syncError: null }, { touchUpdatedAt: false });
      } else if (session.syncStatus !== 'failed') {
        this.upsertSession({ conversationId: cid, syncStatus: 'failed' }, { touchUpdatedAt: false });
      }
    }
    return true;
  }
}
