import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { extractCueTokens, validateExemplar } from '../rules/preference-learner.js';
import type { ExemplarSource, LearnedExemplar } from '../rules/types.js';
import { initializeSchema } from './schema.js';
import type {
  JobStatus,
  PendingJobRecord,
  SessionRecord,
  SnapshotBatchSummary,
  SnapshotEntry,
  SyncStatus,
} from './types.js';

export type {
  JobStatus,
  PendingJobRecord,
  SessionRecord,
  SnapshotBatchSummary,
  SnapshotEntry,
  SyncStatus,
} from './types.js';

const MAX_SNAPSHOT_BATCHES = 15;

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
    pendingAutoTitle: (row.pending_auto_title as string | null) ?? null,
    remoteSummary: (row.remote_summary as string | null) ?? null,
    locked: Number(row.locked ?? 0) === 1,
    ephemeral: Number(row.ephemeral ?? 0) === 1,
    stage: Number(row.stage ?? 0),
    rev: Number(row.rev ?? 0),
    lastRenamedTurn: Number(row.last_renamed_turn ?? 0),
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

function rowToExemplar(row: Record<string, unknown>): LearnedExemplar {
  return {
    conversationId: String(row.conversation_id),
    projectName: (row.project_name as string | null) ?? null,
    gitBranch: (row.git_branch as string | null) ?? null,
    tag: String(row.tag),
    body: String(row.body),
    oldAutoTitle: (row.old_auto_title as string | null) ?? null,
    cueTokens: parseJsonArray(row.cue_tokens_json),
    source: row.source === 'bootstrap' ? 'bootstrap' : 'human_edit',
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

export class CompassStore {
  private readonly db: DatabaseSync;

  constructor(dbPath: string) {
    if (dbPath !== ':memory:') {
      fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    }
    this.db = new DatabaseSync(dbPath);
    initializeSchema(this.db);
    this.runV2MigrationIfNeeded();
  }

  close(): void {
    this.db.close();
  }

  private runV2MigrationIfNeeded(): void {
    if (this.getSyncMeta('v2_migrated_at') !== null) return;
    this.db.exec('BEGIN');
    try {
      this.db.exec('UPDATE sessions SET rev = stage WHERE rev = 0 AND stage > 0');
      const rows = this.db.prepare(`
        SELECT conversation_id, project_name, git_branch, live_title, last_auto_title,
               first_prompt, entities_json, updated_at
        FROM sessions
        WHERE live_title LIKE '【%】%'
          AND (locked = 1 OR last_auto_title IS NULL OR live_title != last_auto_title)
      `).all() as Array<Record<string, unknown>>;

      for (const r of rows) {
        const liveTitle = String(r.live_title ?? '');
        const firstPrompt = (r.first_prompt as string | null) ?? null;
        const validated = validateExemplar(liveTitle, firstPrompt);
        if (!validated) continue;
        const entities = parseJsonArray(r.entities_json);
        const cueTokens = extractCueTokens(
          `${(r.git_branch as string | null) ?? ''} ${validated.body} ${firstPrompt ?? ''} ${entities.join(' ')}`
        );
        this.upsertExemplarRaw({
          conversationId: String(r.conversation_id),
          projectName: (r.project_name as string | null) ?? null,
          gitBranch: (r.git_branch as string | null) ?? null,
          tag: validated.tag,
          body: validated.body,
          oldAutoTitle: (r.last_auto_title as string | null) ?? null,
          cueTokens,
          source: 'bootstrap',
          updatedAt: String(r.updated_at ?? new Date().toISOString()),
        });
      }
      this.setSyncMeta('v2_migrated_at', new Date().toISOString());
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw err;
    }
  }

  private upsertExemplarRaw(ex: LearnedExemplar): void {
    this.db.prepare(`
      INSERT INTO learned_exemplars (
        conversation_id, project_name, git_branch, tag, body, old_auto_title,
        cue_tokens_json, source, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        project_name = excluded.project_name,
        git_branch = excluded.git_branch,
        tag = excluded.tag,
        body = excluded.body,
        old_auto_title = excluded.old_auto_title,
        cue_tokens_json = excluded.cue_tokens_json,
        source = excluded.source,
        updated_at = excluded.updated_at
    `).run(
      ex.conversationId,
      ex.projectName,
      ex.gitBranch,
      ex.tag,
      ex.body,
      ex.oldAutoTitle,
      JSON.stringify(ex.cueTokens),
      ex.source,
      ex.updatedAt
    );
  }

  upsertExemplar(input: {
    conversationId: string;
    projectName?: string | null;
    gitBranch?: string | null;
    title: string;
    oldAutoTitle?: string | null;
    firstPrompt?: string | null;
    entities?: string[];
    source?: ExemplarSource;
    updatedAt?: string;
  }): LearnedExemplar | null {
    const validated = validateExemplar(input.title, input.firstPrompt);
    if (!validated) return null;
    const cueTokens = extractCueTokens(
      `${input.gitBranch ?? ''} ${validated.body} ${input.firstPrompt ?? ''} ${(input.entities ?? []).join(' ')}`
    );
    const exemplar: LearnedExemplar = {
      conversationId: input.conversationId,
      projectName: input.projectName ?? null,
      gitBranch: input.gitBranch ?? null,
      tag: validated.tag,
      body: validated.body,
      oldAutoTitle: input.oldAutoTitle ?? null,
      cueTokens,
      source: input.source ?? 'human_edit',
      updatedAt: input.updatedAt ?? new Date().toISOString(),
    };
    this.upsertExemplarRaw(exemplar);
    return exemplar;
  }

  listExemplars(limit = 200): LearnedExemplar[] {
    const rows = this.db
      .prepare('SELECT * FROM learned_exemplars ORDER BY updated_at DESC LIMIT ?')
      .all(Math.max(1, Math.min(limit, 500))) as Array<Record<string, unknown>>;
    return rows.map(rowToExemplar);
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
      pendingAutoTitle: patch.pendingAutoTitle !== undefined ? patch.pendingAutoTitle : (existing?.pendingAutoTitle ?? null),
      remoteSummary: patch.remoteSummary !== undefined ? patch.remoteSummary : (existing?.remoteSummary ?? null),
      locked: patch.locked !== undefined ? patch.locked : (existing?.locked ?? false),
      ephemeral: patch.ephemeral !== undefined ? patch.ephemeral : (existing?.ephemeral ?? false),
      stage: patch.stage !== undefined ? patch.stage : (existing?.stage ?? 0),
      rev: patch.rev !== undefined ? patch.rev : (existing?.rev ?? 0),
      lastRenamedTurn: patch.lastRenamedTurn !== undefined ? patch.lastRenamedTurn : (existing?.lastRenamedTurn ?? 0),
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

    this.db.prepare(`
      INSERT INTO sessions (
        conversation_id, project_id, project_name, git_branch, live_title, last_auto_title,
        pending_auto_title, remote_summary, locked, ephemeral, stage, rev, last_renamed_turn,
        pinned, starred, archived, tags_json, group_id, first_prompt, outcome_summary,
        user_note, touched_files_json, entities_json, sync_status, sync_error, user_turn_count, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        project_id = excluded.project_id, project_name = excluded.project_name,
        git_branch = excluded.git_branch, live_title = excluded.live_title,
        last_auto_title = excluded.last_auto_title, pending_auto_title = excluded.pending_auto_title,
        remote_summary = excluded.remote_summary, locked = excluded.locked,
        ephemeral = excluded.ephemeral, stage = excluded.stage, rev = excluded.rev,
        last_renamed_turn = excluded.last_renamed_turn, pinned = excluded.pinned,
        starred = excluded.starred, archived = excluded.archived, tags_json = excluded.tags_json,
        group_id = excluded.group_id, first_prompt = excluded.first_prompt,
        outcome_summary = excluded.outcome_summary, user_note = excluded.user_note,
        touched_files_json = excluded.touched_files_json, entities_json = excluded.entities_json,
        sync_status = excluded.sync_status, sync_error = excluded.sync_error,
        user_turn_count = excluded.user_turn_count, updated_at = excluded.updated_at
    `).run(
      merged.conversationId, merged.projectId, merged.projectName, merged.gitBranch,
      merged.liveTitle, merged.lastAutoTitle, merged.pendingAutoTitle, merged.remoteSummary,
      merged.locked ? 1 : 0, merged.ephemeral ? 1 : 0, merged.stage, merged.rev,
      merged.lastRenamedTurn, merged.pinned ? 1 : 0, merged.starred ? 1 : 0,
      merged.archived ? 1 : 0, JSON.stringify(merged.tags), merged.groupId, merged.firstPrompt,
      merged.outcomeSummary, merged.userNote, JSON.stringify(merged.touchedFiles),
      JSON.stringify(merged.entities), merged.syncStatus, merged.syncError,
      merged.userTurnCount, merged.updatedAt
    );

    return merged;
  }

  markLocked(conversationId: string, liveTitle: string): SessionRecord {
    return this.upsertSession(
      { conversationId, liveTitle, locked: true, pendingAutoTitle: null, syncStatus: 'synced', syncError: null },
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
}
