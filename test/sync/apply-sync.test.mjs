import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
const execFileAsync = promisify(execFile);
import { CompassStore } from '../../dist/index/store.js';
import { ConversationClient } from '../../dist/sync/conversation-client.js';
import {
  buildRollbackJob,
  executeSyncJob,
  refreshConversationsCache,
} from '../../dist/sync/sync-executor.js';

function startMockLsServer(initialConvs, options = {}) {
  const convMap = new Map(initialConvs.map((c) => [c.id, structuredClone(c)]));
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      requests.push({ url: req.url, headers: req.headers, body });

      if (req.headers['connect-protocol-version'] !== '1' || req.headers['x-antigravity-csrf-token'] !== 'test-csrf-token') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const conv = convMap.get(body.conversationId);
        if (!conv) {
          res.writeHead(404);
          res.end('{}');
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const conv = convMap.get(body.conversationId);
        if (!conv) {
          res.writeHead(404);
          res.end('{}');
          return;
        }
        conv.annotations = { ...(conv.annotations ?? {}), ...(body.annotations ?? {}) };
        conv.state = { ...(conv.state ?? {}), updateTime: '2026-12-16T03:00:00Z' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/ListConversations') {
        if (options.failList) {
          res.writeHead(503, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ error: 'list_unavailable' }));
          return;
        }
        const all = Array.from(convMap.values());
        const pageSize = Math.max(1, Number(body.pageSize ?? 100));
        const offset = body.pageToken ? Number(body.pageToken) : 0;
        const slice = all.slice(offset, offset + pageSize);
        const nextOffset = offset + slice.length;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          conversations: slice,
          ...(nextOffset < all.length ? { nextPageToken: String(nextOffset) } : {}),
        }));
        return;
      }

      res.writeHead(404);
      res.end('{}');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        address: `127.0.0.1:${addr.port}`,
        convMap,
        requests,
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

test('AC-03 & AC-11: auto-rename, implicit human lock, and snapshot rollback', async () => {
  const mock = await startMockLsServer([
    {
      id: 'c-1',
      metadata: { projectId: 'p-1' },
      annotations: { title: 'Initial English Summary', tags: [] },
      state: { summary: 'Initial English Summary', updateTime: '2026-12-16T01:00:00Z' },
    },
  ]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');

    // Stage 1 auto-rename succeeds and records lastAutoTitle + snapshot
    const r1 = await executeSyncJob(
      {
        kind: 'auto-rename',
        items: [{ conversationId: 'c-1', annotations: { title: '【web-app】修复 登录校验', tags: ['auth'] }, stage: 1 }],
      },
      { client, store }
    );
    assert.equal(r1.updated, 1);
    assert.ok(r1.snapshotId);
    assert.equal(store.getSession('c-1')?.lastAutoTitle, '【web-app】修复 登录校验');

    // Simulate user manually editing title in sidebar
    mock.convMap.get('c-1').annotations.title = '【web-app】我手改的标题';

    // Stage 2 auto-rename detects human edit and locks permanently
    const r2 = await executeSyncJob(
      {
        kind: 'auto-rename',
        items: [{ conversationId: 'c-1', annotations: { title: '【web-app】AI覆盖尝试' }, stage: 2 }],
      },
      { client, store }
    );
    assert.equal(r2.skipped, 1);
    assert.equal(r2.outcomes[0]?.status, 'skipped_human_edited');
    assert.equal(store.getSession('c-1')?.locked, true);
    assert.equal(mock.convMap.get('c-1').annotations.title, '【web-app】我手改的标题');

    // Rollback restores original title from snapshot
    const rbJob = buildRollbackJob(store, r1.snapshotId);
    const r3 = await executeSyncJob(rbJob, { client, store });
    assert.equal(r3.updated, 1);
    assert.equal(mock.convMap.get('c-1').annotations.title, 'Initial English Summary');
  } finally {
    store.close();
    await mock.close();
  }
});

test('apply-sync.mjs CLI executes pending job over UTF-8 HTTP', async () => {
  const mock = await startMockLsServer([
    {
      id: 'c-cli',
      metadata: { projectId: 'p-1' },
      annotations: { title: 'Old Title', tags: [] },
      state: { summary: 'Old Title', updateTime: '2026-12-16T01:00:00Z' },
    },
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-cli-'));
  try {
    const dbPath = path.join(tmpDir, 'index.db');
    const store = new CompassStore(dbPath);
    store.enqueueJob('job-cli-1', {
      kind: 'auto-rename',
      items: [
        {
          conversationId: 'c-cli',
          annotations: { title: '【payments-api】修复 中文UTF8编码', tags: ['utf8'] },
          stage: 1,
        },
      ],
    });
    store.close();

    const { stdout: out } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--job', 'job-cli-1', '--data-dir', tmpDir],
      {
        cwd: path.resolve(process.cwd()),
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: mock.address,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
        },
        encoding: 'utf8',
      }
    );

    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.updated, 1);
    assert.equal(mock.convMap.get('c-cli').annotations.title, '【payments-api】修复 中文UTF8编码');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('P0-2/P0-3/P0-4/P1-1: stale stage, batch-rename locks, visual width cap, reverse rollback, and sync errors', async () => {
  const mock = await startMockLsServer([
    { id: 'c-stale', metadata: { projectId: 'p-1' }, annotations: { title: '【P】Stage2', tags: ['s2'] } },
    { id: 'c-b-ok', metadata: { projectId: 'p-1' }, annotations: { title: 'Raw English Chat', tags: [] } },
    { id: 'c-b-lock', metadata: { projectId: 'p-1' }, annotations: { title: 'Locked Title', tags: [] } },
    { id: 'c-b-edit', metadata: { projectId: 'p-1' }, annotations: { title: '【P】手改过的标题', tags: [] } },
    { id: 'c-b-custom', metadata: { projectId: 'p-1' }, annotations: { title: '【手工模块】保留前缀任务', tags: [] } },
  ]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');

    // P0-2: stale stage < local.stage
    store.upsertSession({ conversationId: 'c-stale', stage: 2, lastAutoTitle: '【P】Stage2' });
    const staleRes = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-stale', annotations: { title: '【P】Stage1迟到' }, stage: 1 }] },
      { client, store }
    );
    assert.equal(staleRes.skipped, 1);
    assert.equal(staleRes.outcomes[0]?.status, 'skipped_stale_stage');
    assert.equal(mock.convMap.get('c-stale').annotations.title, '【P】Stage2');

    // P0-3 & P1-1: batch-rename guards & title normalization
    store.upsertSession({ conversationId: 'c-b-lock', locked: true, syncStatus: 'pending' });
    store.upsertSession({ conversationId: 'c-b-edit', lastAutoTitle: '【P】旧自动标题' });
    const batchRes = await executeSyncJob(
      {
        kind: 'batch-rename',
        items: [
          { conversationId: 'c-b-ok', annotations: { title: '【PayAPI】超长批量精修标题用来验证四十八视觉宽度自动截断边界行为不乱码', tags: ['batch'] }, stage: 2 },
          { conversationId: 'c-b-lock', annotations: { title: '【P】Attempt1' }, stage: 2 },
          { conversationId: 'c-b-edit', annotations: { title: '【P】Attempt2' }, stage: 2 },
          { conversationId: 'c-b-custom', annotations: { title: '【P】Attempt3' }, stage: 2 },
          { conversationId: 'c-missing-404', annotations: { title: '【P】Missing' }, stage: 1 },
        ],
      },
      { client, store }
    );
    assert.equal(batchRes.updated, 1);
    assert.equal(batchRes.skipped, 3);
    assert.equal(batchRes.failed, 1);
    assert.deepEqual(
      batchRes.outcomes.map((o) => o.status),
      ['updated', 'skipped_locked', 'skipped_human_edited', 'skipped_existing_custom', 'error']
    );
    assert.equal(store.getSession('c-b-ok')?.lastAutoTitle, mock.convMap.get('c-b-ok').annotations.title);
    assert.ok(mock.convMap.get('c-b-ok').annotations.title.endsWith('…'));
    assert.equal(store.getSession('c-b-lock')?.syncStatus, 'synced');
    assert.equal(store.getSession('c-missing-404')?.syncStatus, 'failed');
    assert.ok(store.getSession('c-missing-404')?.syncError);

    // P0-4: rollback clears Stage 2 tags ([]), locks auto-rename rollback, records reverse snapshot
    const rbJob = buildRollbackJob(store, batchRes.snapshotId);
    const rbRes = await executeSyncJob(rbJob, { client, store });
    assert.equal(rbRes.updated, 1);
    assert.ok(rbRes.snapshotId, 'rollback must record reverse snapshot');
    assert.equal(mock.convMap.get('c-b-ok').annotations.title, 'Raw English Chat');
    assert.deepEqual(mock.convMap.get('c-b-ok').annotations.tags, []);
    assert.equal(store.getSession('c-b-ok')?.locked, true);
    assert.equal(store.getSession('c-b-ok')?.stage, 0);
    assert.equal(store.getSession('c-b-ok')?.lastAutoTitle, null);

    // Undo the rollback using the reverse snapshot
    const undoRbJob = buildRollbackJob(store, rbRes.snapshotId);
    const undoRes = await executeSyncJob(undoRbJob, { client, store });
    assert.equal(undoRes.updated, 1);
    assert.equal(store.getSession('c-b-ok')?.locked, false);
    assert.equal(store.getSession('c-b-ok')?.stage, 2);

    // P2: manual-update undo passing locked: false keeps session unlocked after remote sync
    const undoUnlockRes = await executeSyncJob(
      {
        kind: 'manual-update',
        items: [{ conversationId: 'c-b-ok', annotations: { title: 'Raw English Chat' }, locked: false, forceUnlock: true }],
      },
      { client, store }
    );
    assert.equal(undoUnlockRes.updated, 1);
    assert.equal(store.getSession('c-b-ok')?.locked, false);
  } finally {
    store.close();
    await mock.close();
  }
});

test('P0-1/P0-2/P0-8/P1-2: apply-sync idempotent --job, --drain, --refresh-once, --meta-b64/--meta-file, pagination', async () => {
  const mock = await startMockLsServer([
    { id: 'c-j1', metadata: { projectId: 'p-1' }, annotations: { title: 'Old 1', tags: [] } },
    { id: 'c-ui', metadata: { projectId: 'p-1' }, annotations: { title: 'Old UI', tags: [] } },
    { id: 'c-p3', metadata: { projectId: 'p-1' }, annotations: { title: 'Page 3', tags: [] } },
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-cli-p2-'));
  try {
    const dbPath = path.join(tmpDir, 'index.db');
    const store = new CompassStore(dbPath);
    store.enqueueJob('job-s2', {
      kind: 'auto-rename',
      items: [{ conversationId: 'c-j1', annotations: { title: '【Pay】Fallback' }, stage: 1 }],
    });
    store.enqueueJob('job-ui', {
      kind: 'manual-update',
      items: [{ conversationId: 'c-ui', annotations: { title: '【Pay】UI手改', pinned: true } }],
    });
    store.close();

    // P0-8: --meta-b64 preserves $ and quotes; empty --title "" doesn't overwrite or swallow --stage
    const metaPayload = {
      title: '【Pay】修复 "$PATH" 报价',
      tags: ['quote', '$PATH'],
      outcome: "处理 $HOME 与 '单引号' 边界",
    };
    const b64 = Buffer.from(JSON.stringify(metaPayload), 'utf8').toString('base64');
    const metaFilePath = path.join(tmpDir, 'meta.json');
    fs.writeFileSync(metaFilePath, JSON.stringify({ title: '【Pay】FromFile', stage: 2 }), 'utf8');

    const { stdout: run1Out } = await execFileAsync(
      'node',
      [
        'scripts/apply-sync.mjs',
        '--job', 'job-s2',
        '--meta-file', metaFilePath,
        '--meta-b64', b64,
        '--title', '',
        '--stage', '2',
        '--drain',
        '--refresh-once',
        '--data-dir', tmpDir,
      ],
      {
        cwd: process.cwd(),
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' },
        encoding: 'utf8',
      }
    );
    const r1 = JSON.parse(run1Out);
    assert.equal(r1.ok, true);
    assert.equal(r1.updated, 1);
    assert.equal(r1.drainedJobs.length, 1);
    assert.equal(r1.drainedJobs[0].jobId, 'job-ui');
    assert.equal(r1.refreshSynced, 3);
    assert.equal(mock.convMap.get('c-j1').annotations.title, '【Pay】修复 "$PATH" 报价');
    assert.equal(mock.convMap.get('c-ui').annotations.title, '【Pay】UI手改');

    // P0-2: idempotent second run of done --job does not call UpdateConversation again
    const updateCountBefore = mock.requests.filter((r) => r.url.endsWith('UpdateConversation')).length;
    const { stdout: idemOut } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--job', 'job-s2', '--data-dir', tmpDir],
      {
        cwd: process.cwd(),
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' },
        encoding: 'utf8',
      }
    );
    const idem = JSON.parse(idemOut);
    assert.equal(idem.ok, true);
    assert.equal(idem.idempotent, true);
    assert.equal(idem.status, 'done');
    assert.equal(mock.requests.filter((r) => r.url.endsWith('UpdateConversation')).length, updateCountBefore);

    // P0-8: missing value before --stage 2 does not swallow --stage
    const { stdout: missOut } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--cid', 'c-p3', '--title', '--stage', '2', '--outcome', '保留标签', '--data-dir', tmpDir],
      {
        cwd: process.cwd(),
        env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' },
        encoding: 'utf8',
      }
    );
    assert.equal(JSON.parse(missOut).ok, true);

    // P1-2: paginated refreshConversationsCache across pageSize=1
    const storeVerify = new CompassStore(dbPath);
    try {
      const client = new ConversationClient(mock.address, 'test-csrf-token');
      const total = await refreshConversationsCache(client, storeVerify, 1);
      assert.equal(total, 3);
      assert.equal(storeVerify.getSyncMeta('initial_refresh_done'), '1');
      assert.equal(storeVerify.getSyncMeta('needs_initial_refresh'), '0');
      assert.ok(storeVerify.getSyncMeta('last_refresh_at'));
      assert.equal(storeVerify.getSession('c-j1')?.outcomeSummary, "处理 $HOME 与 '单引号' 边界");
    } finally {
      storeVerify.close();
    }

    // P0-1: --refresh-once failure is best-effort and does not fail --job.
    const failMock = await startMockLsServer(
      [{ id: 'c-best', metadata: { projectId: 'p-1' }, annotations: { title: 'Old', tags: [] } }],
      { failList: true }
    );
    try {
      const storeFail = new CompassStore(dbPath);
      storeFail.enqueueJob('job-best-effort', {
        kind: 'auto-rename',
        items: [{ conversationId: 'c-best', annotations: { title: '【Pay】BestEffort' }, stage: 1 }],
      });
      storeFail.close();
      const { stdout: bestOut } = await execFileAsync(
        'node',
        ['scripts/apply-sync.mjs', '--job', 'job-best-effort', '--refresh-once', '--data-dir', tmpDir],
        {
          cwd: process.cwd(),
          env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: failMock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' },
          encoding: 'utf8',
        }
      );
      const bestParsed = JSON.parse(bestOut);
      assert.equal(bestParsed.ok, true);
      assert.equal(bestParsed.updated, 1);
      assert.equal(bestParsed.refreshSynced, null);
    } finally {
      await failMock.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});
