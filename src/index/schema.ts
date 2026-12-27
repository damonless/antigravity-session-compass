import type { DatabaseSync } from 'node:sqlite';
import { extractCueTokens, validateExemplar } from '../rules/preference-learner.js';
import type { LearnedExemplar } from '../rules/types.js';

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export function parseJsonArray(raw: unknown): string[] {
  if (typeof raw !== 'string' || !raw) return [];
  try {
    const arr = JSON.parse(raw);
    return Array.isArray(arr) ? arr.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function getSyncMetaRaw(db: DatabaseSync, key: string): string | null {
  const row = db.prepare('SELECT value FROM sync_meta WHERE key = ?').get(key) as { value?: unknown } | undefined;
  return typeof row?.value === 'string' ? row.value : null;
}

export function setSyncMetaRaw(db: DatabaseSync, key: string, value: string): void {
  db.prepare(`
    INSERT INTO sync_meta (key, value, updated_at) VALUES (?, ?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
  `).run(key, value, new Date().toISOString());
}

export function upsertExemplarRow(db: DatabaseSync, ex: LearnedExemplar): void {
  db.prepare(`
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
    ex.conversationId, ex.projectName, ex.gitBranch, ex.tag, ex.body,
    ex.oldAutoTitle, JSON.stringify(ex.cueTokens), ex.source, ex.updatedAt
  );
}

export function ensureColumns(
  db: DatabaseSync,
  table: string,
  specs: ReadonlyArray<readonly [column: string, definition: string]>
): void {
  if (!IDENT_RE.test(table)) {
    throw new Error(`Invalid SQL identifier: ${table}`);
  }
  const existing = new Set(
    (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name?: unknown }>)
      .map((c) => String(c.name ?? ''))
  );
  for (const [column, definition] of specs) {
    if (!IDENT_RE.test(column)) {
      throw new Error(`Invalid SQL identifier: ${table}.${column}`);
    }
    if (!existing.has(column)) {
      db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
  }
}

export function initializeSchema(db: DatabaseSync): void {
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA busy_timeout = 3000;
    PRAGMA foreign_keys = ON;

    DROP TABLE IF EXISTS sessions_fts;

    CREATE TABLE IF NOT EXISTS sessions (
      conversation_id    TEXT PRIMARY KEY,
      project_id         TEXT,
      project_name       TEXT,
      git_branch         TEXT,
      live_title         TEXT,
      last_auto_title    TEXT,
      pending_auto_title TEXT,
      remote_summary     TEXT,
      locked             INTEGER NOT NULL DEFAULT 0,
      ephemeral          INTEGER NOT NULL DEFAULT 0,
      stage              INTEGER NOT NULL DEFAULT 0,
      rev                INTEGER NOT NULL DEFAULT 0,
      last_renamed_turn  INTEGER NOT NULL DEFAULT 0,
      last_prompted_turn INTEGER NOT NULL DEFAULT 0,
      pinned             INTEGER NOT NULL DEFAULT 0,
      starred            INTEGER NOT NULL DEFAULT 0,
      archived           INTEGER NOT NULL DEFAULT 0,
      tags_json          TEXT NOT NULL DEFAULT '[]',
      group_id           TEXT,
      first_prompt       TEXT,
      outcome_summary    TEXT,
      user_note          TEXT,
      touched_files_json TEXT NOT NULL DEFAULT '[]',
      entities_json      TEXT NOT NULL DEFAULT '[]',
      sync_status        TEXT NOT NULL DEFAULT 'synced',
      sync_error         TEXT,
      user_turn_count    INTEGER NOT NULL DEFAULT 0,
      updated_at         TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS learned_exemplars (
      conversation_id TEXT PRIMARY KEY,
      project_name    TEXT,
      git_branch      TEXT,
      tag             TEXT NOT NULL,
      body            TEXT NOT NULL,
      old_auto_title  TEXT,
      cue_tokens_json TEXT NOT NULL DEFAULT '[]',
      source          TEXT NOT NULL DEFAULT 'human_edit',
      updated_at      TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS snapshots (
      snapshot_id          TEXT NOT NULL,
      conversation_id      TEXT NOT NULL,
      prev_title           TEXT,
      new_title            TEXT,
      prev_tags_json       TEXT,
      prev_locked          INTEGER NOT NULL DEFAULT 0,
      prev_stage           INTEGER NOT NULL DEFAULT 0,
      prev_last_auto_title TEXT,
      source_kind          TEXT,
      created_at           TEXT NOT NULL,
      PRIMARY KEY (snapshot_id, conversation_id)
    );

    CREATE TABLE IF NOT EXISTS pending_jobs (
      job_id       TEXT PRIMARY KEY,
      payload_json TEXT NOT NULL,
      status       TEXT NOT NULL DEFAULT 'pending',
      summary_json TEXT,
      created_at   TEXT NOT NULL,
      updated_at   TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sync_meta (
      key        TEXT PRIMARY KEY,
      value      TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
  `);

  ensureColumns(db, 'sessions', [
    ['sync_status', "TEXT NOT NULL DEFAULT 'synced'"],
    ['sync_error', 'TEXT'],
    ['user_turn_count', 'INTEGER NOT NULL DEFAULT 0'],
    ['rev', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_renamed_turn', 'INTEGER NOT NULL DEFAULT 0'],
    ['last_prompted_turn', 'INTEGER NOT NULL DEFAULT 0'],
    ['pending_auto_title', 'TEXT'],
    ['remote_summary', 'TEXT'],
    ['ephemeral', 'INTEGER NOT NULL DEFAULT 0'],
  ]);

  ensureColumns(db, 'snapshots', [
    ['prev_locked', 'INTEGER NOT NULL DEFAULT 0'],
    ['prev_stage', 'INTEGER NOT NULL DEFAULT 0'],
    ['prev_last_auto_title', 'TEXT'],
    ['source_kind', 'TEXT'],
  ]);
}

export function runV2MigrationIfNeeded(db: DatabaseSync): void {
  if (getSyncMetaRaw(db, 'v2_migrated_at') !== null) return;
  db.exec('BEGIN');
  try {
    db.exec('UPDATE sessions SET rev = stage WHERE rev = 0 AND stage > 0');
    const rows = db.prepare(`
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
        `${firstPrompt ?? ''} ${entities.join(' ')} ${(r.git_branch as string | null) ?? ''}`,
        { boostText: validated.body }
      );
      upsertExemplarRow(db, {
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
    setSyncMetaRaw(db, 'v2_migrated_at', new Date().toISOString());
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}

export function runV2_1HygieneMigrationIfNeeded(db: DatabaseSync): void {
  if (getSyncMetaRaw(db, 'v2_1_exemplar_hygiene_done') !== null) return;
  const nowIso = new Date().toISOString();
  db.exec('BEGIN');
  try {
    const rows = db.prepare(`
      SELECT e.conversation_id, e.tag, e.body, e.git_branch, s.first_prompt, s.entities_json
      FROM learned_exemplars e
      LEFT JOIN sessions s ON s.conversation_id = e.conversation_id
    `).all() as Array<Record<string, unknown>>;

    const deleteStmt = db.prepare('DELETE FROM learned_exemplars WHERE conversation_id = ?');
    const updateCueStmt = db.prepare('UPDATE learned_exemplars SET cue_tokens_json = ? WHERE conversation_id = ?');
    for (const r of rows) {
      const conversationId = String(r.conversation_id);
      const tag = String(r.tag ?? '');
      const body = String(r.body ?? '');
      const firstPrompt = (r.first_prompt as string | null) ?? null;
      const validated = validateExemplar(`【${tag}】${body}`, firstPrompt);
      if (!validated) {
        deleteStmt.run(conversationId);
        continue;
      }
      const entities = parseJsonArray(r.entities_json);
      const cueTokens = extractCueTokens(
        `${firstPrompt ?? ''} ${entities.join(' ')} ${(r.git_branch as string | null) ?? ''}`,
        { boostText: validated.body }
      );
      updateCueStmt.run(JSON.stringify(cueTokens), conversationId);
    }

    db.exec('UPDATE sessions SET locked = 0 WHERE ephemeral = 1 AND locked = 1 AND last_auto_title IS NULL');

    const pendingJobs = db.prepare(
      "SELECT job_id, payload_json FROM pending_jobs WHERE status = 'pending'"
    ).all() as Array<{ job_id?: unknown; payload_json?: unknown }>;
    const cancelJobStmt = db.prepare(
      "UPDATE pending_jobs SET status = 'cancelled', summary_json = ?, updated_at = ? WHERE job_id = ?"
    );
    const summaryJson = JSON.stringify({ migrated: 'v2_1' });
    for (const job of pendingJobs) {
      try {
        const payload = JSON.parse(String(job.payload_json ?? '')) as { kind?: unknown } | null;
        if (payload?.kind === 'stop-fallback') {
          cancelJobStmt.run(summaryJson, nowIso, String(job.job_id));
        }
      } catch {
        // Leave malformed historical job untouched.
      }
    }

    setSyncMetaRaw(db, 'v2_1_exemplar_hygiene_done', nowIso);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
}
