import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { CompassStore } from '../../dist/index/store.js';
import { ConversationClient } from '../../dist/sync/conversation-client.js';
import {
  buildRollbackJob,
  executeSyncJob,
} from '../../dist/sync/sync-executor.js';

const execFileAsync = promisify(execFile);

function startMockLsServer(initialConvs) {
  const convMap = new Map(initialConvs.map((c) => [c.id, structuredClone(c)]));
  const requests = [];

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      requests.push({ url: req.url, body });

      if (req.headers['connect-protocol-version'] !== '1' || req.headers['x-antigravity-csrf-token'] !== 'test-csrf-token') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const conv = convMap.get(body.conversationId);
        if (!conv) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found', message: `trajectory ${body.conversationId} has type CORTEX_TRAJECTORY_TYPE_SIDE_QUESTION` }));
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }

      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const conv = convMap.get(body.conversationId);
        if (!conv) {
          res.writeHead(404, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ code: 'not_found' }));
          return;
        }
        conv.annotations = { ...(conv.annotations ?? {}), ...(body.annotations ?? {}) };
        conv.state = { ...(conv.state ?? {}), updateTime: '2026-12-23T08:00:00Z' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: conv }));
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

test('separates annotations.title from state.summary, harvests human edits, and guards anti-flicker similarity', async () => {
  const mock = await startMockLsServer([
    {
      id: 'c-1',
      metadata: { projectId: 'p-1' },
      annotations: { tags: [] },
      state: { summary: 'Boost 充电电流振荡', updateTime: '2026-12-23T01:00:00Z' },
    },
  ]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');

    // First auto-rename succeeds even when state.summary is already populated (annotations.title empty).
    const r1 = await executeSyncJob(
      {
        kind: 'auto-rename',
        items: [{ conversationId: 'c-1', projectName: '3KU', annotations: { title: '【3KU】Boost 充电电流振荡' }, rev: 1 }],
      },
      { client, store }
    );
    assert.equal(r1.updated, 1);
    assert.equal(store.getSession('c-1')?.rev, 1);
    assert.equal(store.getSession('c-1')?.remoteSummary, 'Boost 充电电流振荡');

    // Anti-flicker: identical title and >0.75 Bigram similar tweak both skip without calling UpdateConversation.
    const updatesBefore = mock.requests.filter((r) => r.url.endsWith('UpdateConversation')).length;
    const rIdent = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', annotations: { title: '【3KU】Boost 充电电流振荡' }, rev: 2 }] },
      { client, store }
    );
    assert.equal(rIdent.outcomes[0]?.status, 'skipped_identical');

    const rSim = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', annotations: { title: '【3KU】Boost充电电流振荡分析' }, rev: 2 }] },
      { client, store }
    );
    assert.equal(rSim.outcomes[0]?.status, 'skipped_similar');
    assert.equal(mock.requests.filter((r) => r.url.endsWith('UpdateConversation')).length, updatesBefore);

    // Substantive topic shift updates cleanly to rev 2.
    const rShift = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', annotations: { title: '【3KU】软起动占空比饱和定位' }, rev: 2 }] },
      { client, store }
    );
    assert.equal(rShift.updated, 1);
    assert.equal(store.getSession('c-1')?.rev, 2);

    // Simulate user manual edit in sidebar -> locks AND learns exemplar!
    mock.convMap.get('c-1').annotations.title = '【3KU】Boost振荡与软起根因';
    const rLock = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', projectName: '3KU', annotations: { title: '【3KU】AI覆盖尝试' }, rev: 3 }] },
      { client, store }
    );
    assert.equal(rLock.outcomes[0]?.status, 'skipped_human_edited');
    assert.equal(store.getSession('c-1')?.locked, true);
    const learned = store.listExemplars().find((e) => e.conversationId === 'c-1');
    assert.ok(learned);
    assert.equal(learned.tag, '3KU');
    assert.equal(learned.body, 'Boost振荡与软起根因');
    assert.equal(learned.oldAutoTitle, '【3KU】软起动占空比饱和定位');
    assert.equal(learned.source, 'human_edit');

    // Rollback from snapshot locks auto-rename rollback and writes reverse snapshot.
    const rbRes = await executeSyncJob(buildRollbackJob(store, rShift.snapshotId), { client, store });
    assert.equal(rbRes.updated, 1);
    assert.ok(rbRes.snapshotId);
    assert.equal(store.getSession('c-1')?.locked, true);
    assert.equal(mock.convMap.get('c-1').annotations.title, '【3KU】Boost 充电电流振荡');
  } finally {
    store.close();
    await mock.close();
  }
});

test('SIDE_QUESTION HTTP 404 permanently circuit-breaks as ephemeral with failed=0', async () => {
  const mock = await startMockLsServer([]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');
    const res = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'side-404', annotations: { title: '【3KU】追问' }, rev: 1 }] },
      { client, store }
    );
    assert.equal(res.failed, 0);
    assert.equal(res.skipped, 1);
    assert.equal(res.outcomes[0]?.status, 'skipped_ephemeral');
    assert.equal(store.getSession('side-404')?.ephemeral, true);
    assert.equal(store.getSession('side-404')?.locked, true);
    assert.equal(store.getSession('side-404')?.syncStatus, 'synced');
  } finally {
    store.close();
    await mock.close();
  }
});

test('stop-fallback uses 3-tier waterfall: remoteSummary > planHeading > firstPrompt', async () => {
  const mock = await startMockLsServer([
    { id: 'fb-1', annotations: {}, state: { summary: '母线过压逻辑解析' } },
    { id: 'fb-2', annotations: {}, state: { summary: '' } },
    { id: 'fb-3', annotations: {}, state: { summary: '' } },
  ]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');
    store.upsertExemplar({ conversationId: 'ex-pcos', projectName: 'Personal Cognitive OS', title: '【PCOS】推广计划', source: 'bootstrap' });

    const res = await executeSyncJob(
      {
        kind: 'stop-fallback',
        items: [
          { conversationId: 'fb-1', projectName: '3KU', annotations: {}, planHeading: 'Plan H1', firstPrompt: 'Dev_zy分支。母线过压' },
          { conversationId: 'fb-2', projectName: 'Personal Cognitive OS', annotations: {}, planHeading: '记忆门禁加固计划', firstPrompt: '长篇原始提示' },
          { conversationId: 'fb-3', projectName: 'antigravity-session-compass', annotations: {}, firstPrompt: '/plan 优化标题清洗逻辑' },
        ],
      },
      { client, store }
    );
    assert.equal(res.updated, 3);
    assert.equal(mock.convMap.get('fb-1').annotations.title, '【3KU】母线过压逻辑解析');
    assert.equal(mock.convMap.get('fb-2').annotations.title, '【PCOS】记忆门禁加固计划');
    assert.equal(mock.convMap.get('fb-3').annotations.title, '【ASC】优化标题清洗逻辑');
  } finally {
    store.close();
    await mock.close();
  }
});

test('CLI supports --cid + --drain co-execution, --status, --set-alias, --rollback last, and safe --repair-legacy', async () => {
  const mock = await startMockLsServer([
    {
      id: '16ddc743',
      annotations: { title: '【3KU】/ceo-team-orchestrator 请查看@你的会话了…', tags: [] },
      state: { summary: '3KU板卡K版本检索配置' },
    },
    {
      id: 'human-1',
      annotations: { title: '【3KU】我手改的标题', tags: [] },
      state: { summary: '原生摘要' },
    },
    {
      id: 'other-fb',
      annotations: {},
      state: { summary: '飞书自动总结流程' },
    },
    {
      id: 'cur-conv',
      annotations: {},
      state: { summary: '开发进度' },
    },
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-v2-cli-'));
  try {
    const dbPath = path.join(tmpDir, 'index.db');
    fs.writeFileSync(path.join(tmpDir, 'rename_rules.json'), JSON.stringify({ version: 2, includeGitBranch: true }), 'utf8');

    const store = new CompassStore(dbPath);
    store.upsertSession({
      conversationId: '16ddc743',
      projectName: '3KU',
      liveTitle: '【3KU】/ceo-team-orchestrator 请查看@你的会话了…',
      lastAutoTitle: '【3KU】/ceo-team-orchestrator 请查看@你的会话了…',
      stage: 1,
      rev: 1,
      locked: false,
      firstPrompt: '/ceo-team-orchestrator 请查看@你的会话了解背景',
    });
    store.upsertSession({
      conversationId: 'human-1',
      projectName: '3KU',
      liveTitle: '【3KU】旧自动标题',
      lastAutoTitle: '【3KU】旧自动标题',
      stage: 1,
      rev: 1,
      locked: false,
    });
    store.upsertExemplar({ conversationId: 'ex-feishu', projectName: 'feishu-agy-copilot', title: '【feishu】工作流拓展方向', source: 'bootstrap' });
    store.enqueueJob('fb-other', {
      kind: 'stop-fallback',
      items: [{ conversationId: 'other-fb', projectName: 'feishu-agy-copilot', annotations: {}, firstPrompt: '整理飞书技能' }],
    });
    store.close();

    const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' };

    // --status and --set-alias work without LS creds.
    const { stdout: aliasOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--set-alias', 'demo-repo=DM'], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(JSON.parse(aliasOut).tag, 'DM');

    const { stdout: statusOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--status'], { cwd: process.cwd(), encoding: 'utf8' });
    const status = JSON.parse(statusOut);
    assert.equal(status.ok, true);
    assert.equal(status.staticWorkspaceTags['demo-repo'], 'DM');
    assert.equal(status.totals.pendingJobs, 1);

    // --repair-legacy --dry-run touches only 16ddc743 (never human-1) and performs no writes.
    const { stdout: dryOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--repair-legacy', '--dry-run'], { cwd: process.cwd(), env, encoding: 'utf8' });
    const dry = JSON.parse(dryOut);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.count, 1);
    assert.equal(dry.planned[0].conversationId, '16ddc743');
    assert.equal(dry.planned[0].newTitle, '【3KU】板卡K版本检索配置');
    assert.equal(mock.convMap.get('16ddc743').annotations.title, '【3KU】/ceo-team-orchestrator 请查看@你的会话了…');

    // Execute --repair-legacy: repairs 16ddc743, locks+learns human-1, fixes includeGitBranch=false, creates snapshot.
    const { stdout: repOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--repair-legacy'], { cwd: process.cwd(), env, encoding: 'utf8' });
    const rep = JSON.parse(repOut);
    assert.equal(rep.ok, true);
    assert.equal(rep.updated, 1);
    assert.equal(rep.rulesUpdated, true);
    assert.equal(mock.convMap.get('16ddc743').annotations.title, '【3KU】板卡K版本检索配置');
    assert.equal(mock.convMap.get('human-1').annotations.title, '【3KU】我手改的标题');
    assert.equal(JSON.parse(fs.readFileSync(path.join(tmpDir, 'rename_rules.json'), 'utf8')).includeGitBranch, false);

    // --rollback last restores 16ddc743 to pre-repair title and locks it against future bounce.
    const { stdout: rbOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--rollback', 'last'], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.equal(JSON.parse(rbOut).updated, 1);
    assert.equal(mock.convMap.get('16ddc743').annotations.title, '【3KU】/ceo-team-orchestrator 请查看@你的会话了…');

    // --cid + --drain co-executes inline rename AND drains pending stop-fallback job for other-fb.
    const { stdout: coOut } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--cid', 'cur-conv', '--data-dir', tmpDir, '--rev', '1', '--drain', '--title', '【ASC】开发进度'],
      { cwd: process.cwd(), env, encoding: 'utf8' }
    );
    const co = JSON.parse(coOut);
    assert.equal(co.ok, true);
    assert.equal(co.updated, 1);
    assert.equal(co.drainedJobs.length, 1);
    assert.equal(mock.convMap.get('cur-conv').annotations.title, '【ASC】开发进度');
    assert.equal(mock.convMap.get('other-fb').annotations.title, '【feishu】飞书自动总结流程');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});
