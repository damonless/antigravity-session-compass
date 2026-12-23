import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CompassStore } from '../../dist/index/store.js';

test('caps snapshot history at 15 batches and tracks pending jobs', () => {
  const store = new CompassStore(':memory:');
  try {
    for (let i = 1; i <= 18; i += 1) {
      const ts = new Date(Date.UTC(2026, 11, 16, 0, i, 0)).toISOString();
      store.createSnapshot(`snap-${String(i).padStart(2, '0')}`, [
        {
          conversationId: `cid-${i}`,
          prevTitle: `old-${i}`,
          newTitle: `new-${i}`,
          prevTags: ['t1'],
          prevLocked: i % 2 === 0,
          prevStage: i % 3,
          prevLastAutoTitle: `auto-${i}`,
          sourceKind: i === 18 ? 'legacy-repair' : 'auto-rename',
          createdAt: ts,
        },
      ]);
    }

    const batches = store.listSnapshots();
    assert.equal(batches.length, 15);
    assert.equal(batches[0]?.snapshotId, 'snap-18');
    assert.equal(batches[0]?.sourceKind, 'legacy-repair');
    assert.equal(batches[14]?.snapshotId, 'snap-04');

    store.enqueueJob('job-1', { kind: 'stop-fallback', items: [{ conversationId: 'cid-1' }] });
    store.enqueueJob('job-2', { kind: 'auto-rename', items: [{ conversationId: 'cid-1' }] });
    assert.equal(store.supersedePendingJobsForConversation('cid-1', ['stop-fallback']), 1);
    assert.equal(store.getJob('job-1')?.status, 'cancelled');
    assert.equal(store.getJob('job-2')?.status, 'pending');
  } finally {
    store.close();
  }
});

test('migrates v1.1.0 SQLite schema idempotently: drops sessions_fts, copies stage->rev, and harvests exemplars', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-v2-db-'));
  const dbPath = path.join(tmpDir, 'index.db');
  try {
    const legacyDb = new DatabaseSync(dbPath);
    legacyDb.exec(`
      CREATE TABLE sessions (
        conversation_id TEXT PRIMARY KEY,
        project_id TEXT,
        project_name TEXT,
        git_branch TEXT,
        live_title TEXT,
        last_auto_title TEXT,
        locked INTEGER NOT NULL DEFAULT 0,
        stage INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0,
        archived INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]',
        group_id TEXT,
        first_prompt TEXT,
        outcome_summary TEXT,
        user_note TEXT,
        touched_files_json TEXT NOT NULL DEFAULT '[]',
        entities_json TEXT NOT NULL DEFAULT '[]',
        sync_status TEXT NOT NULL DEFAULT 'synced',
        sync_error TEXT,
        user_turn_count INTEGER NOT NULL DEFAULT 0,
        updated_at TEXT NOT NULL
      );
      CREATE VIRTUAL TABLE sessions_fts USING fts5(conversation_id UNINDEXED, live_title);
      CREATE TABLE snapshots (
        snapshot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        prev_title TEXT,
        new_title TEXT,
        prev_tags_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, conversation_id)
      );
      INSERT INTO sessions (conversation_id, project_name, live_title, last_auto_title, locked, stage, first_prompt, updated_at) VALUES
        ('manual-1', 'Personal Cognitive OS', '【PCOS】推广计划', NULL, 1, 0, '我想发布到github', '2026-12-20T00:00:00Z'),
        ('manual-2', '3KU', '【3KU】Boost 充电电流振荡', '【3KU】Dev分支。充电问题…', 1, 1, 'PV给电池充电空载电流掉落', '2026-12-21T00:00:00Z'),
        ('auto-bad', '3KU', '【3KU】/ceo-team-orchestrator 请查看@你的会话了…', '【3KU】/ceo-team-orchestrator 请查看@你的会话了…', 0, 1, '/ceo-team-orchestrator 请查看', '2026-12-22T00:00:00Z'),
        ('auto-good', '3KU', '【3KU】回退节能模式改动并拆提交J版延时', '【3KU】回退节能模式改动并拆提交J版延时', 0, 2, 'commitDev工作区修改', '2026-12-22T01:00:00Z');
    `);
    legacyDb.close();

    const store = new CompassStore(dbPath);
    try {
      assert.equal(store.getSession('auto-bad')?.rev, 1);
      assert.equal(store.getSession('auto-good')?.rev, 2);
      assert.equal(store.getSession('manual-1')?.ephemeral, false);

      const exemplars = store.listExemplars();
      assert.equal(exemplars.length, 2);
      assert.ok(exemplars.some((e) => e.tag === 'PCOS' && e.body === '推广计划' && e.source === 'bootstrap'));
      assert.ok(exemplars.some((e) => e.tag === '3KU' && e.body === 'Boost 充电电流振荡'));
    } finally {
      store.close();
    }

    const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
    const tables = verifyDb.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name);
    verifyDb.close();
    assert.equal(tables.includes('sessions_fts'), false);
    assert.equal(tables.includes('learned_exemplars'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
