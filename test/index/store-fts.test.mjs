import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CompassStore } from '../../dist/index/store.js';
import { makeStableTagWeightKey } from '../../dist/rules/preference-learner.js';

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
      assert.equal(store.getSession('auto-good')?.lastPromptedTurn, 0);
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

test('v2_1 hygiene migration cleans scratch exemplars, strips line-number cues, frees 404 fake locks, and cancels stop-fallback jobs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-v21-db-'));
  const dbPath = path.join(tmpDir, 'index.db');
  try {
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE sessions (
        conversation_id TEXT PRIMARY KEY, project_id TEXT, project_name TEXT, git_branch TEXT,
        live_title TEXT, last_auto_title TEXT, pending_auto_title TEXT, remote_summary TEXT,
        locked INTEGER NOT NULL DEFAULT 0, ephemeral INTEGER NOT NULL DEFAULT 0,
        stage INTEGER NOT NULL DEFAULT 0, rev INTEGER NOT NULL DEFAULT 0,
        last_renamed_turn INTEGER NOT NULL DEFAULT 0, pinned INTEGER NOT NULL DEFAULT 0,
        starred INTEGER NOT NULL DEFAULT 0, archived INTEGER NOT NULL DEFAULT 0,
        tags_json TEXT NOT NULL DEFAULT '[]', group_id TEXT, first_prompt TEXT,
        outcome_summary TEXT, user_note TEXT, touched_files_json TEXT NOT NULL DEFAULT '[]',
        entities_json TEXT NOT NULL DEFAULT '[]', sync_status TEXT NOT NULL DEFAULT 'synced',
        sync_error TEXT, user_turn_count INTEGER NOT NULL DEFAULT 0, updated_at TEXT NOT NULL
      );
      CREATE TABLE learned_exemplars (
        conversation_id TEXT PRIMARY KEY, project_name TEXT, git_branch TEXT, tag TEXT NOT NULL,
        body TEXT NOT NULL, old_auto_title TEXT, cue_tokens_json TEXT NOT NULL DEFAULT '[]',
        source TEXT NOT NULL DEFAULT 'human_edit', updated_at TEXT NOT NULL
      );
      CREATE TABLE pending_jobs (
        job_id TEXT PRIMARY KEY, payload_json TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending',
        summary_json TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL
      );
      CREATE TABLE sync_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL, updated_at TEXT NOT NULL);
      INSERT INTO sync_meta VALUES ('v2_migrated_at', '2026-12-23T00:00:00Z', '2026-12-23T00:00:00Z');
      INSERT INTO sessions (conversation_id, project_name, live_title, last_auto_title, locked, ephemeral, first_prompt, entities_json, updated_at) VALUES
        ('ex-dirty', 'scratch', '【scratch】排查 上下文问题', NULL, 1, 0, '上下文问题', '[]', '2026-12-24T00:00:00Z'),
        ('ex-valid', '1-3k-ups-hv', '【UPS 1-3K】母线过压保护', NULL, 1, 0, '参考文件 L518 和 L3444 位置', '["PROJ-644"]', '2026-12-24T01:00:00Z'),
        ('fake-404', NULL, NULL, NULL, 1, 1, NULL, '[]', '2026-12-24T02:00:00Z'),
        ('real-lock', NULL, '【ASC】手动锁定', '【ASC】旧自动', 1, 1, NULL, '[]', '2026-12-24T02:00:00Z');
      INSERT INTO learned_exemplars VALUES
        ('ex-dirty', 'scratch', NULL, 'scratch', '排查 上下文问题', NULL, '["scratch"]', 'human_edit', '2026-12-24T00:00:00Z'),
        ('ex-valid', '1-3k-ups-hv', NULL, 'UPS 1-3K', '母线过压保护', NULL, '["L518","L3444"]', 'human_edit', '2026-12-24T01:00:00Z');
      INSERT INTO pending_jobs VALUES
        ('fb-1', '{"kind":"stop-fallback","items":[{"conversationId":"c1"}]}', 'pending', NULL, '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z'),
        ('ar-1', '{"kind":"auto-rename","items":[{"conversationId":"c2"}]}', 'pending', NULL, '2026-12-24T00:00:00Z', '2026-12-24T00:00:00Z');
    `);
    db.close();

    const store = new CompassStore(dbPath);
    try {
      const exemplars = store.listExemplars();
      assert.equal(exemplars.length, 1);
      assert.equal(exemplars[0]?.conversationId, 'ex-valid');
      assert.equal(exemplars[0]?.cueTokens.includes('L518'), false);
      assert.equal(exemplars[0]?.cueTokens.includes('L3444'), false);
      assert.ok(exemplars[0]?.cueTokens.some((t) => t.toLowerCase() === 'proj'));

      assert.equal(store.getSession('fake-404')?.locked, false);
      assert.equal(store.getSession('fake-404')?.ephemeral, true);
      assert.equal(store.getSession('real-lock')?.locked, true);
      assert.equal(store.getJob('fb-1')?.status, 'cancelled');
      assert.equal(store.getJob('ar-1')?.status, 'pending');
      assert.ok(store.getSyncMeta('v2_1_exemplar_hygiene_done'));
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('listStableAutoTagCounts filters by age/turns/locks and applyPolledRemoteSessions uses narrow upsert', () => {
  const store = new CompassStore(':memory:');
  try {
    const nowMs = Date.parse('2026-12-27T12:00:00Z');
    store.upsertSession({
      conversationId: 's-stable',
      projectName: '1-3k-ups-hv',
      lastAutoTitle: '【UPS 1-3K】母线过压',
      userTurnCount: 4,
      lastPromptedTurn: 2,
      rev: 2,
      lastRenamedTurn: 2,
      pendingAutoTitle: '【UPS 1-3K】候选',
      firstPrompt: '初始提问',
      touchedFiles: ['src/main.c'],
      entities: ['PROJ-644'],
      locked: false,
      updatedAt: '2026-12-25T00:00:00Z',
    });
    store.upsertSession({
      conversationId: 's-young',
      projectName: '1-3k-ups-hv',
      lastAutoTitle: '【UPS 1-3K】新会话',
      userTurnCount: 5,
      updatedAt: '2026-12-27T08:00:00Z',
    });
    store.upsertSession({
      conversationId: 's-locked',
      projectName: '1-3k-ups-hv',
      lastAutoTitle: '【UPS 1-3K】已锁',
      userTurnCount: 5,
      locked: true,
      updatedAt: '2026-12-20T00:00:00Z',
    });

    const weights = store.listStableAutoTagCounts({ nowMs });
    assert.equal(weights.get(makeStableTagWeightKey('1-3k-ups-hv', 'UPS 1-3K')), 1);

    // Narrow upsert must never downgrade locked=1 or overwrite local counters/prompt/entities.
    store.applyPolledRemoteSessions([
      {
        conversationId: 's-stable',
        projectId: 'p-1',
        liveTitle: '【UPS 1-3K】远端新标题',
        remoteSummary: '远端摘要',
        locked: false,
        pinned: true,
        tags: ['ups'],
        updatedAt: '2026-12-27T12:00:00Z',
      },
      {
        conversationId: 's-locked',
        liveTitle: '【UPS 1-3K】远端覆盖尝试',
        remoteSummary: '摘要',
        locked: false,
        updatedAt: '2026-12-27T12:00:00Z',
      },
    ]);

    const after = store.getSession('s-stable');
    assert.equal(after?.liveTitle, '【UPS 1-3K】远端新标题');
    assert.equal(after?.projectId, 'p-1');
    assert.equal(after?.pinned, true);
    assert.deepEqual(after?.tags, ['ups']);
    assert.equal(after?.userTurnCount, 4);
    assert.equal(after?.lastPromptedTurn, 2);
    assert.equal(after?.rev, 2);
    assert.equal(after?.lastRenamedTurn, 2);
    assert.equal(after?.pendingAutoTitle, '【UPS 1-3K】候选');
    assert.equal(after?.lastAutoTitle, '【UPS 1-3K】母线过压');
    assert.equal(after?.firstPrompt, '初始提问');
    assert.deepEqual(after?.touchedFiles, ['src/main.c']);
    assert.deepEqual(after?.entities, ['PROJ-644']);
    assert.equal(store.getSession('s-locked')?.locked, true);
  } finally {
    store.close();
  }
});
