import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { CompassStore } from '../../dist/index/store.js';
import {
  buildApplySyncCommand,
  handlePreInvocationEvent,
  handleStopEvent,
  resolveWorkspaceContext,
  shouldHandlePreInvocationEvent,
  shouldHandleStopEvent,
} from '../../dist/hooks/stop-handler.js';

const execFileAsync = promisify(execFile);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCliWithStdin(scriptPath, stdinText, env = {}, cwd = process.cwd()) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [scriptPath], {
      cwd,
      env: { ...process.env, ...env },
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const stdoutChunks = [];
    const stderrChunks = [];
    child.stdout.on('data', (chunk) => stdoutChunks.push(chunk));
    child.stderr.on('data', (chunk) => stderrChunks.push(chunk));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({
        code,
        stdout: Buffer.concat(stdoutChunks).toString('utf8'),
        stderr: Buffer.concat(stderrChunks).toString('utf8'),
      });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function startMockLsServer(initialConvs) {
  const convMap = new Map(initialConvs.map((c) => [c.id, structuredClone(c)]));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (
        req.headers['connect-protocol-version'] !== '1' ||
        req.headers['x-antigravity-csrf-token'] !== 'test-csrf-token'
      ) {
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
        conv.state = { ...(conv.state ?? {}), updateTime: '2026-12-16T07:30:00Z' };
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
        close: () => new Promise((r) => server.close(() => r())),
      });
    });
  });
}

function writeTranscript(filePath, entries) {
  fs.writeFileSync(
    filePath,
    entries.map((entry) => JSON.stringify(entry)).join('\n') + '\n',
    'utf8'
  );
}

test('Group 1 (AC-04): Stop & PreInvocation gate anti-loop & subagent isolation', () => {
  const tmpDir = makeTempDir('compass-stop-g1-');
  try {
    const dataDir = path.join(tmpDir, 'data');
    const projectsDir = path.join(tmpDir, 'projects');
    const baseValid = {
      conversationId: 'conv-root-1',
      rootConversationId: 'conv-root-1',
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
      executionNum: 1,
      lastUserInput: '修复支付网关超时问题',
    };

    assert.equal(shouldHandleStopEvent(baseValid), true);
    assert.equal(shouldHandlePreInvocationEvent({
      invocationNum: 0,
      conversationId: 'conv-root-1',
      rootConversationId: 'conv-root-1',
      lastUserInput: '修复支付网关超时问题',
    }), true);

    assert.equal(shouldHandlePreInvocationEvent({
      invocationNum: 0,
      conversationId: 'conv-root-1',
      lastUserInput: '修复支付网关超时问题',
    }), false);
    assert.equal(shouldHandlePreInvocationEvent({
      invocationNum: 1,
      conversationId: 'conv-root-1',
      rootConversationId: 'conv-root-1',
      lastUserInput: '修复支付网关超时问题',
    }), false);
    assert.equal(shouldHandlePreInvocationEvent({
      invocationNum: 0,
      conversationId: 'conv-sub-2',
      rootConversationId: 'conv-root-1',
      lastUserInput: '修复支付网关超时问题',
    }), false);
    assert.equal(shouldHandlePreInvocationEvent({
      invocationNum: 0,
      conversationId: 'conv-root-1',
    }), false);

    const rejectedCases = [
      { ...baseValid, conversationId: 'conv-subagent-2' },
      { ...baseValid, rootConversationId: undefined },
      { ...baseValid, terminationReason: 'ERROR' },
      { ...baseValid, terminationReason: 'USER_CANCELED' },
      { ...baseValid, terminationReason: 'MAX_INVOCATIONS' },
      { ...baseValid, error: 'tool crashed' },
      { ...baseValid, fullyIdle: false },
      { ...baseValid, continuationActive: true },
    ];

    for (const badCase of rejectedCases) {
      assert.equal(shouldHandleStopEvent(badCase), false);
      const out = handleStopEvent(badCase, {
        pluginRoot: process.cwd(),
        dataDir,
        projectsDir,
        env: {},
      });
      assert.deepEqual(out, {});
    }

    // Rejected Stop events must not even touch SQLite.
    assert.equal(fs.existsSync(path.join(dataDir, 'index.db')), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Group 2 (AC-01): PreInvocation Stage 1 <100ms synthesis, strict protojson, single enqueue, and passive Stop', () => {
  const tmpDir = makeTempDir('compass-stop-g2-');
  try {
    const dataDir = path.join(tmpDir, 'data');
    const projectsDir = path.join(tmpDir, 'projects');
    const repoDir = path.join(tmpDir, 'repos', 'payments-api');
    const subDir = path.join(repoDir, 'packages', 'gateway');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.mkdirSync(subDir, { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/auth-flow\n', 'utf8');

    const repoUri = `file:///${repoDir.replace(/\\/g, '/')}`;
    const subUri = `file:///${subDir.replace(/\\/g, '/')}`;
    fs.writeFileSync(
      path.join(projectsDir, 'proj-pay.json'),
      JSON.stringify({
        id: 'proj-pay',
        name: 'payments-api',
        projectResources: {
          resources: [{ gitFolder: { folderUri: repoUri, defaultBranch: 'main' } }],
        },
      }),
      'utf8'
    );

    // Also verify longest ancestor prefix match vs shorter parent match.
    fs.writeFileSync(
      path.join(projectsDir, 'proj-parent.json'),
      JSON.stringify({
        id: 'proj-parent',
        name: 'all-repos',
        folderUri: `file:///${path.join(tmpDir, 'repos').replace(/\\/g, '/')}`,
      }),
      'utf8'
    );
    const wsCtx = resolveWorkspaceContext([subUri], undefined, projectsDir);
    assert.equal(wsCtx.projectId, 'proj-pay');
    assert.equal(wsCtx.projectName, 'payments-api');

    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\n修复登录回调验签失败 PROJ-142\n</USER_REQUEST>',
      },
      {
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: 'Updated src/auth/callback.ts for PROJ-142.',
      },
    ]);

    const preInput = {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-stage1-001',
      rootConversationId: 'conv-stage1-001',
      transcriptPath,
      workspacePaths: [repoUri],
      lastUserInput: '修复登录回调验签失败 PROJ-142',
    };

    // Pre-initialize schema/WAL so timing measures Stage 1 synthesis + warm enqueue, not cold DDL.
    new CompassStore(path.join(dataDir, 'index.db')).close();

    const t0 = performance.now();
    const out1 = handlePreInvocationEvent(preInput, {
      pluginRoot: process.cwd(),
      dataDir,
      projectsDir,
      env: {},
      now: () => 1700000000000,
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 100, `Expected Stage 1 < 100ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.deepEqual(Object.keys(out1), ['injectSteps']);
    const msg = out1.injectSteps[0].systemMessage.systemMessage;
    assert.ok(msg.includes('apply-sync.mjs'));
    assert.ok(msg.includes('--job '));
    assert.ok(msg.includes('--data-dir '));

    const store = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      const jobs = store.listPendingJobs();
      assert.equal(jobs.length, 1);
      const item = jobs[0].payload.items[0];
      assert.equal(item.stage, 1);
      assert.ok(item.annotations.title.startsWith('【payments-api】'));
      assert.ok(item.annotations.title.includes('PROJ-142'));

      const session = store.getSession('conv-stage1-001');
      assert.equal(session?.stage, 0);
      assert.equal(session?.gitBranch, 'feat/auth-flow');
      assert.equal(session?.lastAutoTitle, null);
      assert.equal(session?.liveTitle, null);
      assert.equal(session?.userTurnCount, 1);
    } finally {
      store.close();
    }

    // Passive Stop always returns {} and preserves stage=0 while indexing signals.
    const stopOut = handleStopEvent({
      conversationId: 'conv-stage1-001',
      rootConversationId: 'conv-stage1-001',
      transcriptPath,
      workspacePaths: [repoUri],
      executionNum: 1,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    }, {
      pluginRoot: process.cwd(),
      dataDir,
      projectsDir,
      env: {},
    });
    assert.deepEqual(stopOut, {});

    // Second PreInvocation on a stage-1 session without files/entities returns {} and enqueues no second job.
    const storeIdem = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      storeIdem.upsertSession({ conversationId: 'conv-stage1-idem', stage: 1, projectName: 'payments-api' });
    } finally {
      storeIdem.close();
    }
    const out2 = handlePreInvocationEvent({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-stage1-idem',
      rootConversationId: 'conv-stage1-idem',
      workspacePaths: [repoUri],
      lastUserInput: '继续',
    }, {
      pluginRoot: process.cwd(),
      dataDir,
      projectsDir,
      env: {},
      now: () => 1700000001000,
    });
    assert.deepEqual(out2, {});

    const storeAfter = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(storeAfter.listPendingJobs().length, 1);
    } finally {
      storeAfter.close();
    }

    assert.throws(() => buildApplySyncCommand(process.cwd(), dataDir, 'bad job id; rm'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Group 3 (AC-06): low-value turn stays stage 0, Turn 2 meaningful prompt triggers Stage 1', () => {
  const tmpDir = makeTempDir('compass-stop-g3-');
  try {
    const dataDir = path.join(tmpDir, 'data');
    const projectsDir = path.join(tmpDir, 'projects');
    const repoDir = path.join(tmpDir, 'billing-worker');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(repoDir, { recursive: true });

    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '你好' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: '你好！有什么可以帮你？' },
    ]);

    const turn1 = handlePreInvocationEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: 'conv-lowval-1',
        rootConversationId: 'conv-lowval-1',
        transcriptPath,
        cwd: repoDir,
        lastUserInput: '你好',
      },
      { pluginRoot: process.cwd(), dataDir, projectsDir, env: {} }
    );
    assert.deepEqual(turn1, {});

    const store1 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(store1.getSession('conv-lowval-1')?.stage, 0);
      assert.equal(store1.listPendingJobs().length, 0);
    } finally {
      store1.close();
    }

    // Turn 2 brings a meaningful lastUserInput while Turn 1 in transcript was "你好".
    const turn2 = handlePreInvocationEvent(
      {
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: 'conv-lowval-1',
        rootConversationId: 'conv-lowval-1',
        transcriptPath,
        cwd: repoDir,
        lastUserInput: '排查结算队列死信积压问题',
      },
      { pluginRoot: process.cwd(), dataDir, projectsDir, env: {}, now: () => 1700000002000 }
    );

    assert.ok(turn2.injectSteps?.[0]?.systemMessage?.systemMessage?.includes('apply-sync.mjs'));
    const store2 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      const jobs = store2.listPendingJobs();
      assert.equal(jobs.length, 1);
      assert.equal(jobs[0].payload.items[0].stage, 1);
      assert.ok(jobs[0].payload.items[0].annotations.title.includes('【BW】'));
      assert.equal(store2.getSession('conv-lowval-1')?.stage, 0);
    } finally {
      store2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Group 4 (E2E Case B + AC-03 + fail-open): CLI Stop -> apply-sync -> human lock & malformed stdin', async () => {
  const tmpDir = makeTempDir('compass-stop-g4-');
  const mock = await startMockLsServer([
    {
      id: 'conv-e2e-1',
      metadata: { projectId: 'proj-e2e' },
      annotations: { title: 'New Conversation', tags: [] },
      state: { summary: 'New Conversation', updateTime: '2026-12-16T06:00:00Z' },
    },
  ]);

  try {
    const dataDir = path.join(tmpDir, 'data');
    const repoDir = path.join(tmpDir, 'payments-api');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/auth-flow\n', 'utf8');

    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    writeTranscript(transcriptPath, [
      {
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '实现 OAuth2 令牌轮换校验 PROJ-142',
      },
    ]);

    const stopScript = path.resolve(process.cwd(), 'dist', 'hooks', 'stop-handler.js');

    // 4a. Fail-open on malformed and empty stdin.
    const badRes = await runCliWithStdin(stopScript, '{bad', { PLUGIN_DATA: dataDir });
    assert.equal(badRes.code, 0);
    assert.equal(badRes.stdout, '{}\n');

    const emptyRes = await runCliWithStdin(stopScript, '   ', { PLUGIN_DATA: dataDir });
    assert.equal(emptyRes.code, 0);
    assert.equal(emptyRes.stdout, '{}\n');

    // 4b. Valid PreInvocation hook CLI invocation.
    const hookInput = JSON.stringify({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-e2e-1',
      rootConversationId: 'conv-e2e-1',
      transcriptPath,
      workspacePaths: [`file:///${repoDir.replace(/\\/g, '/')}`],
      lastUserInput: '实现 OAuth2 令牌轮换校验 PROJ-142',
    });
    const cliRes = await runCliWithStdin(stopScript, hookInput, {
      PLUGIN_ROOT: process.cwd(),
      PLUGIN_DATA: dataDir,
    });
    assert.equal(cliRes.code, 0);
    const parsedOut = JSON.parse(cliRes.stdout);
    const injectMsg = parsedOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(injectMsg.includes('apply-sync.mjs'));

    const jobMatch = injectMsg.match(/--job\s+([A-Za-z0-9_-]+)/);
    assert.ok(jobMatch?.[1], 'Expected --job <id> in PreInvocation hook injectSteps');
    const jobId = jobMatch[1];

    // 4c. Execute apply-sync.mjs against mock LS server.
    const { stdout: syncOut } = await execFileAsync(
      'node',
      ['scripts/apply-sync.mjs', '--job', jobId, '--data-dir', dataDir],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: mock.address,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
        },
        encoding: 'utf8',
      }
    );
    const syncParsed = JSON.parse(syncOut);
    assert.equal(syncParsed.ok, true);
    assert.equal(syncParsed.updated, 1);

    const appliedTitle = mock.convMap.get('conv-e2e-1').annotations.title;
    assert.ok(appliedTitle.startsWith('【payments-api】'));

    const store1 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(store1.getSession('conv-e2e-1')?.lastAutoTitle, appliedTitle);
      assert.equal(store1.getJob(jobId)?.status, 'done');
    } finally {
      store1.close();
    }

    // 4d. AC-03: Simulate manual title edit in sidebar, then verify auto-rename locks & skips.
    mock.convMap.get('conv-e2e-1').annotations.title = '【payments-api】人工精修标题';
    const { stdout: lockOut } = await execFileAsync(
      'node',
      [
        'scripts/apply-sync.mjs',
        '--cid',
        'conv-e2e-1',
        '--title',
        '【payments-api】禁止覆盖',
        '--data-dir',
        dataDir,
      ],
      {
        cwd: process.cwd(),
        env: {
          ...process.env,
          ANTIGRAVITY_LS_ADDRESS: mock.address,
          ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token',
        },
        encoding: 'utf8',
      }
    );
    const lockParsed = JSON.parse(lockOut);
    assert.equal(lockParsed.ok, true);
    assert.equal(lockParsed.skipped, 1);
    assert.equal(lockParsed.outcomes[0]?.status, 'skipped_human_edited');
    assert.equal(mock.convMap.get('conv-e2e-1').annotations.title, '【payments-api】人工精修标题');

    const store2 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(store2.getSession('conv-e2e-1')?.locked, true);
    } finally {
      store2.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('Group 5 (AC-02): Stage 2A refinement, anti-recursion, once-per-session, and E2E sync', async () => {
  const tmpDir = makeTempDir('compass-stop-g5-');
  const mock = await startMockLsServer([{
    id: 'conv-s2-e2e',
    metadata: { projectId: 'proj-s2' },
    annotations: { title: 'New Conversation', tags: [] },
    state: { summary: 'New Conversation', updateTime: '2026-12-16T06:00:00Z' },
  }]);

  try {
    const dataDir = path.join(tmpDir, 'data');
    const projectsDir = path.join(tmpDir, 'projects');
    const repoDir = path.join(tmpDir, 'payments-api');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, '.git', 'HEAD'), 'ref: refs/heads/feat/auth\n', 'utf8');
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    const baseOpts = { pluginRoot: process.cwd(), dataDir, projectsDir, env: {} };
    const runSync = (extraArgs) => execFileAsync('node', ['scripts/apply-sync.mjs', '--data-dir', dataDir, ...extraArgs], {
      cwd: process.cwd(),
      env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' },
      encoding: 'utf8',
    });
    const basePreInput = {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-s2-e2e',
      rootConversationId: 'conv-s2-e2e',
      transcriptPath,
      workspacePaths: [`file:///${repoDir.replace(/\\/g, '/')}`],
      lastUserInput: '修复登录令牌校验',
    };
    const baseStopInput = {
      conversationId: 'conv-s2-e2e',
      rootConversationId: 'conv-s2-e2e',
      transcriptPath,
      workspacePaths: [`file:///${repoDir.replace(/\\/g, '/')}`],
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    };

    // 5.1 Anti-recursion: COMPASS_INTERNAL_REFINE=1 returns {} without touching DB.
    assert.equal(shouldHandleStopEvent(baseStopInput, { COMPASS_INTERNAL_REFINE: '1' }), false);
    assert.equal(shouldHandlePreInvocationEvent(basePreInput, { COMPASS_INTERNAL_REFINE: '1' }), false);
    assert.deepEqual(handlePreInvocationEvent(basePreInput, { ...baseOpts, env: { COMPASS_INTERNAL_REFINE: '1' } }), {});
    assert.equal(fs.existsSync(path.join(dataDir, 'index.db')), false);

    // Pre-init DB & execute Turn 1 Stage 1 + apply-sync so liveTitle === lastAutoTitle.
    new CompassStore(path.join(dataDir, 'index.db')).close();
    writeTranscript(transcriptPath, [{ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复登录令牌校验' }]);
    const s1Out = handlePreInvocationEvent(basePreInput, { ...baseOpts, now: () => 1700000010000 });
    const s1Msg = s1Out.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(s1Msg.includes('apply-sync.mjs'));
    await runSync(['--job', s1Msg.match(/--job\s+([A-Za-z0-9_-]+)/)[1]]);
    const stage1Title = mock.convMap.get('conv-s2-e2e').annotations.title;

    // 5.2 Turn 2 on Stage 1 with no files/entities returns {} and keeps stage === 1.
    writeTranscript(transcriptPath, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复登录令牌校验' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Checked logic.' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '继续' },
    ]);
    assert.deepEqual(handleStopEvent({ ...baseStopInput, lastUserInput: '继续' }, baseOpts), {});
    assert.deepEqual(handlePreInvocationEvent({ ...basePreInput, lastUserInput: '继续' }, baseOpts), {});
    const store1 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(store1.getSession('conv-s2-e2e')?.stage, 1);
      assert.equal(store1.listPendingJobs().length, 0);
    } finally { store1.close(); }

    // 5.3 Passive Stop indexes touched files & entities, then Turn 2 PreInvocation triggers Stage 2A (<100ms).
    writeTranscript(transcriptPath, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '修复登录令牌校验' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: 'Updated src/auth/token.ts for PROJ-204.' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '确认完成 PROJ-204' },
    ]);
    assert.deepEqual(handleStopEvent({ ...baseStopInput, lastUserInput: '继续' }, baseOpts), {});
    const t0 = performance.now();
    const s2Out = handlePreInvocationEvent({ ...basePreInput, lastUserInput: '确认完成 PROJ-204' }, { ...baseOpts, now: () => 1700000020000 });
    const elapsedMs = performance.now() - t0;
    assert.ok(elapsedMs < 100, `Expected Stage 2A < 100ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.deepEqual(Object.keys(s2Out), ['injectSteps']);
    const s2Msg = s2Out.injectSteps[0].systemMessage.systemMessage;
    for (const flag of ['--stage 2', '--title', '--tags', '--outcome']) {
      assert.ok(s2Msg.includes(flag), `Missing ${flag} in Stage 2A message`);
    }
    const s2JobId = s2Msg.match(/--job\s+(stage2-[A-Za-z0-9_-]+)/)?.[1];
    assert.ok(s2JobId);

    // 5.4 P0-2: Before apply-sync runs, stage stays 1 and a new PreInvocation supersedes the older pending Stage 2 job.
    const s2RetryOut = handlePreInvocationEvent(
      { ...basePreInput, lastUserInput: '再补充 PROJ-204' },
      { ...baseOpts, now: () => 1700000025000 }
    );
    const s2RetryMsg = s2RetryOut.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    const activeS2JobId = s2RetryMsg.match(/--job\s+(stage2-[A-Za-z0-9_-]+)/)?.[1];
    assert.ok(activeS2JobId && activeS2JobId !== s2JobId);
    const store2 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(store2.getSession('conv-s2-e2e')?.stage, 1);
      assert.equal(store2.getSession('conv-s2-e2e')?.lastAutoTitle, stage1Title);
      assert.equal(store2.listPendingJobs().length, 1);
      assert.equal(store2.getJob(s2JobId)?.status, 'cancelled');
    } finally { store2.close(); }

    // 5.5 E2E apply-sync --stage 2 updates remote title+tags, FTS5 outcome, and Turn 3 on stage === 2 returns {}.
    const refinedTitle = '【payments-api】修复 令牌刷新校验 PROJ-204';
    const { stdout: syncOut } = await runSync([
      '--job', activeS2JobId, '--stage', '2', '--title', refinedTitle, '--tags', 'oauth2,PROJ-204', '--outcome', '完成令牌刷新校验与防重放加固',
    ]);
    assert.equal(JSON.parse(syncOut).updated, 1);
    assert.equal(mock.convMap.get('conv-s2-e2e').annotations.title, refinedTitle);
    assert.deepEqual(mock.convMap.get('conv-s2-e2e').annotations.tags, ['oauth2', 'PROJ-204']);

    assert.deepEqual(handlePreInvocationEvent({ ...basePreInput, lastUserInput: '再来一轮' }, baseOpts), {});

    const store3 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(store3.getSession('conv-s2-e2e')?.stage, 2);
      assert.equal(store3.searchSessions('防重放加固')[0]?.conversationId, 'conv-s2-e2e');
      store3.upsertSession({ conversationId: 'conv-s2-locked', stage: 1, locked: true, liveTitle: '【custom】人工锁定' });
    } finally { store3.close(); }
    assert.deepEqual(handlePreInvocationEvent({ ...basePreInput, conversationId: 'conv-s2-locked', rootConversationId: 'conv-s2-locked', lastUserInput: 'PROJ-204' }, baseOpts), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    await mock.close();
  }
});

test('Group 6 (P0-1/P0-7/P0-8/P1-2): UI drain on locked/stage2/idle, bootstrap refresh once, and userTurnCount', () => {
  const tmpDir = makeTempDir('compass-stop-g6-');
  try {
    const dataDir = path.join(tmpDir, 'data');
    const projectsDir = path.join(tmpDir, 'projects');
    fs.mkdirSync(projectsDir, { recursive: true });
    const baseOpts = { pluginRoot: process.cwd(), dataDir, projectsDir, env: {} };

    const store = new CompassStore(path.join(dataDir, 'index.db'));
    store.upsertSession({ conversationId: 'conv-locked', stage: 2, locked: true, liveTitle: '【P】Locked' });
    store.setSyncMeta('needs_initial_refresh', '1');
    store.enqueueJob('ui-job-1', {
      kind: 'manual-update',
      items: [{ conversationId: 'conv-locked', annotations: { pinned: true } }],
    });
    store.close();

    // Locked/Stage2 session injects silent --drain --refresh-once once, and marks initial_refresh_attempted=1.
    const out1 = handlePreInvocationEvent({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-locked',
      rootConversationId: 'conv-locked',
      lastUserInput: '继续优化',
    }, baseOpts);
    const msg1 = out1.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg1.includes('apply-sync.mjs'));
    assert.ok(msg1.includes('--drain'));
    assert.ok(msg1.includes('--refresh-once'));

    // After ui-job-1 finishes, subsequent turns do NOT spam --refresh-once even if initial_refresh_done is not set.
    const storeMid = new CompassStore(path.join(dataDir, 'index.db'));
    assert.equal(storeMid.getSyncMeta('initial_refresh_attempted'), '1');
    storeMid.markJobStatus('ui-job-1', 'done', { updated: 1 });
    storeMid.close();

    const out2 = handlePreInvocationEvent({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-locked',
      rootConversationId: 'conv-locked',
      lastUserInput: '再来一次',
    }, baseOpts);
    assert.deepEqual(out2, {});

    // needs_initial_refresh without UI jobs injects --refresh-only once on low-value prompt.
    const dataDir2 = path.join(tmpDir, 'data2');
    const store2 = new CompassStore(path.join(dataDir2, 'index.db'));
    store2.setSyncMeta('needs_initial_refresh', '1');
    store2.close();

    const outRefresh = handlePreInvocationEvent({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-lv',
      rootConversationId: 'conv-lv',
      lastUserInput: '你好',
    }, { pluginRoot: process.cwd(), dataDir: dataDir2, projectsDir, env: {} });
    const msgRefresh = outRefresh.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msgRefresh.includes('--refresh-only'));

    const outRefreshAgain = handlePreInvocationEvent({
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-lv',
      rootConversationId: 'conv-lv',
      lastUserInput: '你好',
    }, { pluginRoot: process.cwd(), dataDir: dataDir2, projectsDir, env: {} });
    assert.deepEqual(outRefreshAgain, {});

    // Passive Stop persists userTurnCount from transcript.
    const transcriptPath = path.join(tmpDir, 't6.jsonl');
    writeTranscript(transcriptPath, [
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '第一轮需求' },
      { type: 'PLANNER_RESPONSE', source: 'MODEL', content: '收到' },
      { type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '第二轮补充' },
    ]);
    handleStopEvent({
      conversationId: 'conv-turns',
      rootConversationId: 'conv-turns',
      transcriptPath,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    }, baseOpts);
    const storeCheck = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(storeCheck.getSession('conv-turns')?.userTurnCount, 2);
    } finally {
      storeCheck.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
