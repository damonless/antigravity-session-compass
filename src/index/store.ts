import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { initializeSchema } from './schema.js';

export interface SessionRecord {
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
}

export interface SessionSearchResult extends SessionRecord {
  snippet: string;
}

export interface SnapshotEntry {
  snapshotId?: string;
  conversationId: string;
  prevTitle: string | null;
  newTitle: string | null;
  prevTags: string[];
  createdAt?: string;
}

export interface SnapshotBatchSummary {
  snapshotId: string;
  createdAt: string;
  entryCount: number;
}

export interface PendingJobRecord {
  jobId: string;
  payload: unknown;
  status: string;
  summary: unknown;
  createdAt: string;
  updatedAt: string;
}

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
    updatedAt: String(row.updated_at ?? ''),
  };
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

  upsertSession(patch: Partial<SessionRecord> & { conversationId: string }): SessionRecord {
    const existing = this.getSession(patch.conversationId);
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
      updatedAt: patch.updatedAt ?? new Date().toISOString(),
    };

    this.db.exec('BEGIN');
    try {
      this.db.prepare(`
        INSERT INTO sessions (
          conversation_id, project_id, project_name, git_branch, live_title, last_auto_title,
          locked, stage, pinned, starred, archived, tags_json, group_id,
          first_prompt, outcome_summary, user_note, touched_files_json, entities_json, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(conversation_id) DO UPDATE SET
          project_id = excluded.project_id,
          project_name = excluded.project_name,
          git_branch = excluded.git_branch,
          live_title = excluded.live_title,
          last_auto_title = excluded.last_auto_title,
          locked = excluded.locked,
          stage = excluded.stage,
          pinned = excluded.pinned,
          starred = excluded.starred,
          archived = excluded.archived,
          tags_json = excluded.tags_json,
          group_id = excluded.group_id,
          first_prompt = excluded.first_prompt,
          outcome_summary = excluded.outcome_summary,
          user_note = excluded.user_note,
          touched_files_json = excluded.touched_files_json,
          entities_json = excluded.entities_json,
          updated_at = excluded.updated_at
      `).run(
        merged.conversationId,
        merged.projectId,
        merged.projectName,
        merged.gitBranch,
        merged.liveTitle,
        merged.lastAutoTitle,
        merged.locked ? 1 : 0,
        merged.stage,
        merged.pinned ? 1 : 0,
        merged.starred ? 1 : 0,
        merged.archived ? 1 : 0,
        JSON.stringify(merged.tags),
        merged.groupId,
        merged.firstPrompt,
        merged.outcomeSummary,
        merged.userNote,
        JSON.stringify(merged.touchedFiles),
        JSON.stringify(merged.entities),
        merged.updatedAt
      );

      this.db.prepare('DELETE FROM sessions_fts WHERE conversation_id = ?').run(merged.conversationId);
      this.db.prepare(`
        INSERT INTO sessions_fts (
          conversation_id, project_name, git_branch, live_title, tags_text,
          outcome_summary, user_note, touched_files_text, entities_text, first_prompt
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `).run(
        merged.conversationId,
        merged.projectName ?? '',
        merged.gitBranch ?? '',
        merged.liveTitle ?? '',
        merged.tags.join(' '),
        merged.outcomeSummary ?? '',
        merged.userNote ?? '',
        merged.touchedFiles.join(' '),
        merged.entities.join(' '),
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
    return this.upsertSession({ conversationId, liveTitle, locked: true });
  }

  listSessions(options: { includeArchived?: boolean; projectId?: string; limit?: number } = {}): SessionRecord[] {
    const clauses: string[] = [];
    const params: Array<string | number> = [];
    if (!options.includeArchived) {
      clauses.push('archived = 0');
    }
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

  searchSessions(
    query: string,
    options: { includeArchived?: boolean; limit?: number } = {}
  ): SessionSearchResult[] {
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
          snapshot_id, conversation_id, prev_title, new_title, prev_tags_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?)
      `);
      for (const entry of entries) {
        insert.run(
          snapshotId,
          entry.conversationId,
          entry.prevTitle,
          entry.newTitle,
          JSON.stringify(entry.prevTags ?? []),
          entry.createdAt ?? now
        );
      }
      // Keep only the newest 15 snapshot batches.
      this.db.prepare(`
        DELETE FROM snapshots
        WHERE snapshot_id NOT IN (
          SELECT snapshot_id FROM (
            SELECT snapshot_id, MAX(created_at) AS latest_at
            FROM snapshots
            GROUP BY snapshot_id
            ORDER BY latest_at DESC
            LIMIT ?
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
      SELECT snapshot_id, MAX(created_at) AS created_at, COUNT(*) AS entry_count
      FROM snapshots
      GROUP BY snapshot_id
      ORDER BY created_at DESC
      LIMIT ?
    `).all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      snapshotId: String(r.snapshot_id),
      createdAt: String(r.created_at),
      entryCount: Number(r.entry_count ?? 0),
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
      createdAt: String(r.created_at),
    }));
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
    if (!row) return null;
    return {
      jobId: String(row.job_id),
      payload: JSON.parse(String(row.payload_json)),
      status: String(row.status),
      summary: row.summary_json ? JSON.parse(String(row.summary_json)) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    };
  }

  listPendingJobs(): PendingJobRecord[] {
    const rows = this.db
      .prepare("SELECT * FROM pending_jobs WHERE status = 'pending' ORDER BY created_at ASC")
      .all() as Array<Record<string, unknown>>;
    return rows.map((row) => ({
      jobId: String(row.job_id),
      payload: JSON.parse(String(row.payload_json)),
      status: String(row.status),
      summary: row.summary_json ? JSON.parse(String(row.summary_json)) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at),
    }));
  }

  markJobStatus(jobId: string, status: 'done' | 'failed', summary?: unknown): void {
    this.db.prepare(`
      UPDATE pending_jobs
      SET status = ?, summary_json = ?, updated_at = ?
      WHERE job_id = ?
    `).run(status, summary !== undefined ? JSON.stringify(summary) : null, new Date().toISOString(), jobId);
  }
}
