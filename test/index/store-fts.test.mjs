import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { CompassStore } from '../../dist/index/store.js';

test('AC-12: searches across files, branch, ticket, outcome, and short CJK tokens', () => {
  const store = new CompassStore(':memory:');
  try {
    store.upsertSession({
      conversationId: 'cid-1',
      projectId: 'p1',
      projectName: 'payments-api',
      gitBranch: 'feat/refund-idempotency',
      liveTitle: '【payments-api · feat/refund-idempotency】修复 回调超时',
      tags: ['refund', 'timeout'],
      touchedFiles: ['src/refund/callback.ts', 'test/refund.test.mjs'],
      entities: ['PROJ-142'],
      outcomeSummary: '增加幂等键校验并缩短锁超时至 3 秒',
      firstPrompt: '帮我看下退款回调超时',
      updatedAt: '2026-12-16T01:00:00Z',
    });
    store.upsertSession({
      conversationId: 'cid-2',
      projectId: 'p2',
      projectName: 'web-app',
      gitBranch: 'fix/css-grid',
      liveTitle: '【web-app】修复 侧栏宽度抖动',
      archived: true,
      touchedFiles: ['ui/styles.css'],
      outcomeSummary: '固定网格最小宽度',
      updatedAt: '2026-12-16T02:00:00Z',
    });

    const hits1 = store.searchSessions('callback.ts PROJ-142');
    assert.equal(hits1.length, 1);
    assert.equal(hits1[0]?.conversationId, 'cid-1');

    const hits2 = store.searchSessions('幂等');
    assert.equal(hits2.length, 1);
    assert.equal(hits2[0]?.conversationId, 'cid-1');

    const hits3 = store.searchSessions('src/refund/callback.ts "幂等" -oops');
    assert.ok(Array.isArray(hits3));

    assert.equal(store.searchSessions('styles.css').length, 0);
    assert.equal(store.searchSessions('styles.css', { includeArchived: true }).length, 1);
  } finally {
    store.close();
  }
});

test('AC-11: caps snapshot history at 15 batches and preserves extended snapshot fields', () => {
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
          sourceKind: i === 18 ? 'batch-rename' : 'auto-rename',
          createdAt: ts,
        },
      ]);
    }

    const batches = store.listSnapshots();
    assert.equal(batches.length, 15);
    assert.equal(batches[0]?.snapshotId, 'snap-18');
    assert.equal(batches[0]?.sourceKind, 'batch-rename');
    assert.equal(batches[14]?.snapshotId, 'snap-04');

    const entries = store.getSnapshotEntries('snap-18');
    assert.equal(entries.length, 1);
    assert.equal(entries[0]?.prevLocked, true);
    assert.equal(entries[0]?.prevStage, 0);
    assert.equal(entries[0]?.prevLastAutoTitle, 'auto-18');
    assert.equal(entries[0]?.sourceKind, 'batch-rename');

    store.enqueueJob('job-1', { kind: 'auto-rename', items: [] });
    assert.equal(store.listPendingJobs().length, 1);
    store.markJobStatus('job-1', 'done', { updated: 1 });
    assert.equal(store.listPendingJobs().length, 0);
    assert.equal(store.getJob('job-1')?.status, 'done');
  } finally {
    store.close();
  }
});

test('migrates legacy pre-Wave1 SQLite schema without losing existing rows', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-legacy-db-'));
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
        updated_at TEXT NOT NULL
      );
      CREATE TABLE snapshots (
        snapshot_id TEXT NOT NULL,
        conversation_id TEXT NOT NULL,
        prev_title TEXT,
        new_title TEXT,
        prev_tags_json TEXT,
        created_at TEXT NOT NULL,
        PRIMARY KEY (snapshot_id, conversation_id)
      );
      INSERT INTO sessions (conversation_id, live_title, updated_at)
      VALUES ('legacy-1', '【Old】旧会话', '2026-12-01T00:00:00Z');
      INSERT INTO snapshots (snapshot_id, conversation_id, prev_title, new_title, prev_tags_json, created_at)
      VALUES ('snap-legacy', 'legacy-1', 'Old', '【Old】旧会话', '[]', '2026-12-01T00:00:00Z');
    `);
    legacyDb.close();

    const store = new CompassStore(dbPath);
    try {
      const legacy = store.getSession('legacy-1');
      assert.ok(legacy);
      assert.equal(legacy.liveTitle, '【Old】旧会话');
      assert.equal(legacy.syncStatus, 'synced');
      assert.equal(legacy.syncError, null);
      assert.equal(legacy.userTurnCount, 0);

      const updated = store.upsertSession(
        { conversationId: 'legacy-1', syncStatus: 'failed', syncError: 'timeout', userTurnCount: 4 },
        { touchUpdatedAt: false }
      );
      assert.equal(updated.updatedAt, '2026-12-01T00:00:00Z');
      assert.equal(updated.syncStatus, 'failed');
      assert.equal(updated.syncError, 'timeout');
      assert.equal(updated.userTurnCount, 4);

      const snapEntries = store.getSnapshotEntries('snap-legacy');
      assert.equal(snapEntries[0]?.prevLocked, false);
      assert.equal(snapEntries[0]?.prevStage, 0);
      assert.equal(snapEntries[0]?.prevLastAutoTitle, null);
      assert.equal(snapEntries[0]?.sourceKind, null);
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('supports sync_meta, touchUpdatedAt:false, supersede, retryJob, and cancelJob transitions', () => {
  const store = new CompassStore(':memory:');
  try {
    assert.equal(store.getSyncMeta('bootstrapped_at'), null);
    store.setSyncMeta('bootstrapped_at', '2026-12-18T00:00:00Z');
    assert.equal(store.getSyncMeta('bootstrapped_at'), '2026-12-18T00:00:00Z');
    store.setSyncMeta('bootstrapped_at', '2026-12-18T01:00:00Z');
    assert.equal(store.getSyncMeta('bootstrapped_at'), '2026-12-18T01:00:00Z');

    store.upsertSession({
      conversationId: 'cid-a',
      liveTitle: 'Initial',
      syncStatus: 'pending',
      updatedAt: '2026-12-10T10:00:00Z',
    });
    const untouched = store.upsertSession(
      { conversationId: 'cid-a', syncStatus: 'failed', syncError: 'HTTP 503' },
      { touchUpdatedAt: false }
    );
    assert.equal(untouched.updatedAt, '2026-12-10T10:00:00Z');

    // Supersede single-item pending jobs by conversationId and kinds
    store.enqueueJob('j-auto', { kind: 'auto-rename', items: [{ conversationId: 'cid-a' }] });
    store.enqueueJob('j-manual', { kind: 'manual-update', items: [{ conversationId: 'cid-a' }] });
    store.enqueueJob('j-batch', { kind: 'auto-rename', items: [{ conversationId: 'cid-a' }, { conversationId: 'cid-b' }] });

    const superseded = store.supersedePendingJobsForConversation('cid-a', ['auto-rename']);
    assert.equal(superseded, 1);
    assert.equal(store.getJob('j-auto')?.status, 'cancelled');
    assert.deepEqual(store.getJob('j-auto')?.summary, { superseded: true });
    assert.equal(store.getJob('j-manual')?.status, 'pending');
    assert.equal(store.getJob('j-batch')?.status, 'pending');

    // Fail and retry job
    store.markJobStatus('j-manual', 'failed', { error: 'RPC down' });
    assert.equal(store.listFailedJobs().length, 1);
    assert.equal(store.retryJob('j-auto'), false);
    assert.equal(store.retryJob('j-manual'), true);
    assert.equal(store.getJob('j-manual')?.status, 'pending');
    assert.equal(store.getJob('j-manual')?.summary, null);
    assert.equal(store.getSession('cid-a')?.syncStatus, 'pending');
    assert.equal(store.getSession('cid-a')?.syncError, null);
    assert.equal(store.getSession('cid-a')?.updatedAt, '2026-12-10T10:00:00Z');

    // Cancel j-manual while j-batch (pending) still targets cid-a -> remains pending
    assert.equal(store.cancelJob('j-manual'), true);
    assert.equal(store.getJob('j-manual')?.status, 'cancelled');
    assert.equal(store.getSession('cid-a')?.syncStatus, 'pending');

    // Cancel j-batch -> no remaining active jobs for cid-a -> becomes synced; cid-b did not exist -> not created
    assert.equal(store.cancelJob('j-batch'), true);
    assert.equal(store.getSession('cid-a')?.syncStatus, 'synced');
    assert.equal(store.getSession('cid-a')?.syncError, null);
    assert.equal(store.getSession('cid-a')?.updatedAt, '2026-12-10T10:00:00Z');
    assert.equal(store.getSession('cid-b'), null);
    assert.equal(store.cancelJob('j-batch'), false);
  } finally {
    store.close();
  }
});
