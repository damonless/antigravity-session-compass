import type { DatabaseSync } from 'node:sqlite';

const IDENT_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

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

    CREATE TABLE IF NOT EXISTS sessions (
      conversation_id    TEXT PRIMARY KEY,
      project_id         TEXT,
      project_name       TEXT,
      git_branch         TEXT,
      live_title         TEXT,
      last_auto_title    TEXT,
      locked             INTEGER NOT NULL DEFAULT 0,
      stage              INTEGER NOT NULL DEFAULT 0,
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

    CREATE VIRTUAL TABLE IF NOT EXISTS sessions_fts USING fts5(
      conversation_id UNINDEXED,
      project_name,
      git_branch,
      live_title,
      tags_text,
      outcome_summary,
      user_note,
      touched_files_text,
      entities_text,
      first_prompt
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
  ]);

  ensureColumns(db, 'snapshots', [
    ['prev_locked', 'INTEGER NOT NULL DEFAULT 0'],
    ['prev_stage', 'INTEGER NOT NULL DEFAULT 0'],
    ['prev_last_auto_title', 'TEXT'],
    ['source_kind', 'TEXT'],
  ]);
}
