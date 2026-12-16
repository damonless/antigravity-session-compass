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
import { buildRollbackJob, executeSyncJob } from '../../dist/sync/sync-executor.js';

function startMockLsServer(initialConvs) {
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
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: Array.from(convMap.values()) }));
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
