import test from 'node:test';
import assert from 'node:assert/strict';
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

    // Cross-field query: filename + ticket + outcome term
    const hits1 = store.searchSessions('callback.ts PROJ-142');
    assert.equal(hits1.length, 1);
    assert.equal(hits1[0]?.conversationId, 'cid-1');

    // Short CJK (<3 chars) fallback
    const hits2 = store.searchSessions('幂等');
    assert.equal(hits2.length, 1);
    assert.equal(hits2[0]?.conversationId, 'cid-1');

    // FTS5 special-character safety (must not throw)
    const hits3 = store.searchSessions('src/refund/callback.ts "幂等" -oops');
    assert.ok(Array.isArray(hits3));

    // Archived exclusion vs inclusion
    assert.equal(store.searchSessions('styles.css').length, 0);
    assert.equal(store.searchSessions('styles.css', { includeArchived: true }).length, 1);
  } finally {
    store.close();
  }
});

test('AC-11: caps snapshot history at 15 batches and manages pending jobs', () => {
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
          createdAt: ts,
        },
      ]);
    }

    const batches = store.listSnapshots();
    assert.equal(batches.length, 15);
    assert.equal(batches[0]?.snapshotId, 'snap-18');
    assert.equal(batches[14]?.snapshotId, 'snap-04');

    store.enqueueJob('job-1', { kind: 'auto-rename', items: [] });
    assert.equal(store.listPendingJobs().length, 1);
    store.markJobStatus('job-1', 'done', { updated: 1 });
    assert.equal(store.listPendingJobs().length, 0);
    assert.equal(store.getJob('job-1')?.status, 'done');
  } finally {
    store.close();
  }
});
