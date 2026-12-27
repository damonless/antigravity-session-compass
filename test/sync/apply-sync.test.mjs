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
import { pollRemoteConversations } from '../../dist/sync/remote-poller.js';
import { buildRollbackJob, executeSyncJob } from '../../dist/sync/sync-executor.js';

const execFileAsync = promisify(execFile);

function startMockLsServer(initialConvs, options = {}) {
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

      if (req.url === '/product.v1.ConversationService/ListConversations') {
        if (options.listHandler) {
          options.listHandler(convMap, res);
          return;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversations: Array.from(convMap.values()) }));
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
        close: () => new Promise((r) => {
          server.closeAllConnections?.();
          server.close(() => r());
        }),
      });
    });
  });
}

test('separates annotations.title from state.summary, protects tag-only prefixes, and guards anti-flicker similarity', async () => {
  const mock = await startMockLsServer([
    { id: 'c-1', metadata: { projectId: 'p-1' }, annotations: { tags: [] }, state: { summary: 'Boost 充电电流振荡', updateTime: '2026-12-23T01:00:00Z' } },
    { id: 'c-tag', metadata: { projectId: 'p-1' }, annotations: { title: '【编译环境】', tags: [] }, state: { summary: '配置工具链', updateTime: '2026-12-23T01:00:00Z' } },
  ]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');

    // Tag-only human title "【编译环境】" must lock and skip overwrite without polluting exemplars.
    const rTag = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-tag', annotations: { title: '【UPS 1-3K】覆盖尝试' }, rev: 1 }] },
      { client, store }
    );
    assert.equal(rTag.outcomes[0]?.status, 'skipped_existing_custom');
    assert.equal(store.getSession('c-tag')?.locked, true);
    assert.equal(store.listExemplars().some((e) => e.conversationId === 'c-tag'), false);

    // First auto-rename succeeds even when state.summary is already populated.
    const r1 = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', projectName: '3KU', annotations: { title: '【3KU】Boost 充电电流振荡' }, rev: 1 }] },
      { client, store }
    );
    assert.equal(r1.updated, 1);
    assert.equal(store.getSession('c-1')?.rev, 1);
    assert.equal(store.getSession('c-1')?.remoteSummary, 'Boost 充电电流振荡');

    // Anti-flicker: identical & >0.75 Bigram similar tweaks skip UpdateConversation.
    const updatesBefore = mock.requests.filter((r) => r.url.endsWith('UpdateConversation')).length;
    assert.equal((await executeSyncJob({ kind: 'auto-rename', items: [{ conversationId: 'c-1', annotations: { title: '【3KU】Boost 充电电流振荡' }, rev: 2 }] }, { client, store })).outcomes[0]?.status, 'skipped_identical');
    assert.equal((await executeSyncJob({ kind: 'auto-rename', items: [{ conversationId: 'c-1', annotations: { title: '【3KU】Boost充电电流振荡分析' }, rev: 2 }] }, { client, store })).outcomes[0]?.status, 'skipped_similar');
    assert.equal(mock.requests.filter((r) => r.url.endsWith('UpdateConversation')).length, updatesBefore);

    // Substantive topic shift updates cleanly to rev 2.
    const rShift = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', annotations: { title: '【3KU】软起动占空比饱和定位' }, rev: 2 }] },
      { client, store }
    );
    assert.equal(rShift.updated, 1);

    // Manual edit locks and learns exemplar; subsequent edit on locked session refreshes exemplar.
    mock.convMap.get('c-1').annotations.title = '【3KU】Boost振荡与软起根因';
    const rLock = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', projectName: '3KU', annotations: { title: '【3KU】AI覆盖尝试' }, rev: 3 }] },
      { client, store }
    );
    assert.equal(rLock.outcomes[0]?.status, 'skipped_human_edited');
    assert.equal(store.getSession('c-1')?.locked, true);

    mock.convMap.get('c-1').annotations.title = '【3KU】二次精修根因';
    const rReLock = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'c-1', projectName: '3KU', annotations: { title: '【3KU】AI覆盖尝试2' }, rev: 3 }] },
      { client, store }
    );
    assert.equal(rReLock.outcomes[0]?.status, 'skipped_locked');
    assert.equal(store.listExemplars().find((e) => e.conversationId === 'c-1')?.body, '二次精修根因');

    // Rollback from snapshot restores pre-shift title and locks.
    const rbRes = await executeSyncJob(buildRollbackJob(store, rShift.snapshotId), { client, store });
    assert.equal(rbRes.updated, 1);
    assert.equal(store.getSession('c-1')?.locked, true);
    assert.equal(mock.convMap.get('c-1').annotations.title, '【3KU】Boost 充电电流振荡');
  } finally {
    store.close();
    await mock.close();
  }
});

test('SIDE_QUESTION HTTP 404 marks ephemeral=true and keeps locked=false', async () => {
  const mock = await startMockLsServer([]);
  const store = new CompassStore(':memory:');
  try {
    const client = new ConversationClient(mock.address, 'test-csrf-token');
    const res = await executeSyncJob(
      { kind: 'auto-rename', items: [{ conversationId: 'side-404', annotations: { title: '【3KU】追问' }, rev: 1 }] },
      { client, store }
    );
    assert.equal(res.failed, 0);
    assert.equal(res.outcomes[0]?.status, 'skipped_ephemeral');
    assert.equal(store.getSession('side-404')?.ephemeral, true);
    assert.equal(store.getSession('side-404')?.locked, false);
    assert.equal(store.getSession('side-404')?.syncStatus, 'synced');
  } finally {
    store.close();
    await mock.close();
  }
});

test('pollRemoteConversations harvests post-close edits, secondary refinements, protects tag-only titles, skips current/running, and preserves local counters', async () => {
  const mock = await startMockLsServer([
    { id: 'closed-edit', annotations: { title: '【UPS 1-3K】母线过压真根因' }, state: { summary: '母线过压', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-27T10:00:00Z' } },
    { id: 'locked-refine', annotations: { title: '【ASC】二次精修标题' }, state: { summary: '会话整理', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-27T10:01:00Z' } },
    { id: 'tag-only', annotations: { title: '【编译环境】' }, state: { summary: '环境配置', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-27T10:02:00Z' } },
    { id: 'current-cid', annotations: { title: '【ASC】进行中' }, state: { summary: '当前', runState: 'RUN_STATE_IDLE', updateTime: '2026-12-27T10:03:00Z' } },
    { id: 'running-cid', annotations: { title: '【ASC】运行中' }, state: { summary: '运行', runState: 'RUN_STATE_RUNNING', updateTime: '2026-12-27T10:04:00Z' } },
  ]);
  const store = new CompassStore(':memory:');
  try {
    store.upsertSession({
      conversationId: 'closed-edit',
      projectName: '1-3k-ups-hv',
      liveTitle: '【UPS 1-3K】母线过压初步',
      lastAutoTitle: '【UPS 1-3K】母线过压初步',
      userTurnCount: 7,
      lastPromptedTurn: 5,
      rev: 2,
    });
    store.upsertSession({
      conversationId: 'locked-refine',
      projectName: 'antigravity-session-compass',
      liveTitle: '【ASC】初版手改',
      locked: true,
      userTurnCount: 3,
      lastPromptedTurn: 1,
    });
    store.upsertExemplar({ conversationId: 'locked-refine', projectName: 'antigravity-session-compass', title: '【ASC】初版手改', source: 'human_edit' });

    const client = new ConversationClient(mock.address, 'test-csrf-token');
    const t0 = Date.parse('2026-12-27T11:00:00Z');
    const p1 = await pollRemoteConversations(client, store, { currentCid: 'current-cid', nowMs: t0 });
    assert.deepEqual(p1, { polled: true, scanned: 3, learned: 2, locked: 2 });

    assert.equal(store.getSession('closed-edit')?.locked, true);
    assert.equal(store.getSession('closed-edit')?.userTurnCount, 7);
    assert.equal(store.getSession('closed-edit')?.lastPromptedTurn, 5);
    assert.equal(store.getSession('closed-edit')?.rev, 2);
    assert.equal(store.listExemplars().find((e) => e.conversationId === 'closed-edit')?.body, '母线过压真根因');
    assert.equal(store.listExemplars().find((e) => e.conversationId === 'locked-refine')?.body, '二次精修标题');
    assert.equal(store.getSession('tag-only')?.locked, true);
    assert.equal(store.listExemplars().some((e) => e.conversationId === 'tag-only'), false);
    assert.equal(store.getSession('current-cid'), null);
    assert.equal(store.getSession('running-cid'), null);

    // Throttled within 10 minutes.
    const p2 = await pollRemoteConversations(client, store, { currentCid: 'current-cid', nowMs: t0 + 60_000 });
    assert.deepEqual(p2, { polled: false, scanned: 0, learned: 0, locked: 0 });

    // Force poll runs even inside interval; timeout silently returns polled=false.
    const slowMock = await startMockLsServer([], { listHandler: () => { /* intentionally hang */ } });
    try {
      const slowClient = new ConversationClient(slowMock.address, 'test-csrf-token');
      const pSlow = await pollRemoteConversations(slowClient, store, { force: true, timeoutMs: 50, nowMs: t0 + 120_000 });
      assert.deepEqual(pSlow, { polled: false, scanned: 0, learned: 0, locked: 0 });
    } finally {
      await slowMock.close();
    }
  } finally {
    store.close();
    await mock.close();
  }
});

test('stop-fallback executor still resolves remoteSummary > planHeading > firstPrompt waterfall', async () => {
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

test('CLI supports --quiet, --cid + --drain, --status, --set-alias, --rollback last, and prefix-preserving --repair-legacy', async () => {
  const mock = await startMockLsServer([
    { id: '16ddc743', annotations: { title: '【3KU】/ceo-team-orchestrator 请查看@你的会话了…', tags: [] }, state: { summary: '3KU板卡K版本检索配置' } },
    { id: 'bad-prefix', annotations: { title: '【13UH】温升采样异常', tags: [] }, state: { summary: '泛化摘要' } },
    { id: 'human-1', annotations: { title: '【3KU】我手改的标题', tags: [] }, state: { summary: '原生摘要' } },
    { id: 'other-fb', annotations: {}, state: { summary: '飞书自动总结流程' } },
    { id: 'cur-conv', annotations: {}, state: { summary: '开发进度' } },
    { id: 'quiet-conv', annotations: {}, state: { summary: '安静输出' } },
  ]);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-v2-cli-'));
  try {
    const dbPath = path.join(tmpDir, 'index.db');
    fs.writeFileSync(path.join(tmpDir, 'rename_rules.json'), JSON.stringify({ version: 2, includeGitBranch: true }), 'utf8');

    const store = new CompassStore(dbPath);
    store.upsertSession({
      conversationId: '16ddc743', projectName: '3KU',
      liveTitle: '【3KU】/ceo-team-orchestrator 请查看@你的会话了…',
      lastAutoTitle: '【3KU】/ceo-team-orchestrator 请查看@你的会话了…',
      stage: 1, rev: 1, locked: false, firstPrompt: '/ceo-team-orchestrator 请查看@你的会话了解背景',
    });
    store.upsertSession({
      conversationId: 'bad-prefix', projectName: '1-3k-ups-hv',
      liveTitle: '【13UH】温升采样异常', lastAutoTitle: '【13UH】温升采样异常',
      stage: 2, rev: 2, locked: false,
    });
    store.upsertSession({
      conversationId: 'human-1', projectName: '3KU',
      liveTitle: '【3KU】旧自动标题', lastAutoTitle: '【3KU】旧自动标题',
      stage: 1, rev: 1, locked: false,
    });
    store.upsertExemplar({ conversationId: 'ex-ups', projectName: '1-3k-ups-hv', title: '【UPS 1-3K】母线过压', source: 'bootstrap' });
    store.upsertExemplar({ conversationId: 'ex-feishu', projectName: 'feishu-agy-copilot', title: '【feishu】工作流拓展方向', source: 'bootstrap' });
    store.enqueueJob('fb-other', { kind: 'stop-fallback', items: [{ conversationId: 'other-fb', projectName: 'feishu-agy-copilot', annotations: {}, firstPrompt: '整理飞书技能' }] });
    store.close();

    const env = { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' };

    const { stdout: aliasOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--set-alias', 'demo-repo=DM'], { cwd: process.cwd(), encoding: 'utf8' });
    assert.equal(JSON.parse(aliasOut).tag, 'DM');

    const { stdout: statusOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--status'], { cwd: process.cwd(), encoding: 'utf8' });
    const status = JSON.parse(statusOut);
    assert.equal(status.ok, true);
    assert.equal(status.staticWorkspaceTags['demo-repo'], 'DM');

    const { stdout: dryOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--repair-legacy', '--dry-run'], { cwd: process.cwd(), env, encoding: 'utf8' });
    const dry = JSON.parse(dryOut);
    assert.equal(dry.dryRun, true);
    assert.equal(dry.count, 2);
    assert.equal(dry.planned.find((p) => p.conversationId === 'bad-prefix')?.newTitle, '【UPS 1-3K】温升采样异常');

    const { stdout: repOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--repair-legacy'], { cwd: process.cwd(), env, encoding: 'utf8' });
    const rep = JSON.parse(repOut);
    assert.equal(rep.ok, true);
    assert.equal(rep.updated, 2);
    assert.equal(rep.rulesUpdated, true);
    assert.equal(mock.convMap.get('16ddc743').annotations.title, '【3KU】板卡K版本检索配置');
    assert.equal(mock.convMap.get('bad-prefix').annotations.title, '【UPS 1-3K】温升采样异常');
    assert.equal(mock.convMap.get('human-1').annotations.title, '【3KU】我手改的标题');

    const { stdout: rbOut } = await execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', tmpDir, '--rollback', 'last'], { cwd: process.cwd(), env, encoding: 'utf8' });
    assert.equal(JSON.parse(rbOut).updated, 2);
    assert.equal(mock.convMap.get('16ddc743').annotations.title, '【3KU】/ceo-team-orchestrator 请查看@你的会话了…');

    const { stdout: coOut } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--cid', 'cur-conv', '--data-dir', tmpDir, '--rev', '1', '--drain', '--title', '【ASC】开发进度'],
      { cwd: process.cwd(), env, encoding: 'utf8' }
    );
    const co = JSON.parse(coOut);
    assert.equal(co.ok, true);
    assert.equal(co.updated, 1);
    assert.equal(co.drainedJobs.length, 1);
    assert.equal(mock.convMap.get('other-fb').annotations.title, '【feishu】飞书自动总结流程');

    const { stdout: quietOut } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--quiet', '--cid', 'quiet-conv', '--data-dir', tmpDir, '--rev', '1', '--title', '【ASC】安静输出'],
      { cwd: process.cwd(), env, encoding: 'utf8' }
    );
    assert.equal(quietOut, 'ok\n');
    assert.equal(mock.convMap.get('quiet-conv').annotations.title, '【ASC】安静输出');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});
