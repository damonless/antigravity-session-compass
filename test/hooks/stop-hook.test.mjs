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
  handleStopEvent,
  resolveWorkspaceContext,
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

test('Group 1 (AC-04): four-gate anti-loop & subagent isolation', () => {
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

test('Group 2 (AC-01): Stage 1 <100ms synthesis, strict protojson, single enqueue, and idempotency', () => {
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

    const input = {
      conversationId: 'conv-stage1-001',
      rootConversationId: 'conv-stage1-001',
      transcriptPath,
      workspacePaths: [repoUri],
      executionNum: 1,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    };

    // Pre-initialize schema/WAL so timing measures Stage 1 synthesis + warm enqueue, not cold DDL.
    new CompassStore(path.join(dataDir, 'index.db')).close();

    const t0 = performance.now();
    const out1 = handleStopEvent(input, {
      pluginRoot: process.cwd(),
      dataDir,
      projectsDir,
      env: {},
      now: () => 1700000000000,
    });
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 100, `Expected Stage 1 < 100ms, got ${elapsedMs.toFixed(2)}ms`);
    assert.deepEqual(Object.keys(out1).sort(), ['decision', 'reason']);
    assert.equal(out1.decision, 'continue');
    assert.ok(out1.reason.includes('apply-sync.mjs'));
    assert.ok(out1.reason.includes('--job '));
    assert.ok(out1.reason.includes('--data-dir '));

    const store = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      const jobs = store.listPendingJobs();
      assert.equal(jobs.length, 1);
      const item = jobs[0].payload.items[0];
      assert.ok(item.annotations.title.startsWith('【payments-api · feat/auth-flow】'));
      assert.ok(item.annotations.title.includes('PROJ-142'));

      const session = store.getSession('conv-stage1-001');
      assert.equal(session?.stage, 1);
      assert.equal(session?.lastAutoTitle, null);
      assert.equal(session?.liveTitle, null);
    } finally {
      store.close();
    }

    // Second Stop call on stage >= 1 must return {} and enqueue no second job.
    const out2 = handleStopEvent(input, {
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

    const turn1 = handleStopEvent(
      {
        conversationId: 'conv-lowval-1',
        rootConversationId: 'conv-lowval-1',
        transcriptPath,
        cwd: repoDir,
        lastUserInput: '你好',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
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
    const turn2 = handleStopEvent(
      {
        conversationId: 'conv-lowval-1',
        rootConversationId: 'conv-lowval-1',
        transcriptPath,
        cwd: repoDir,
        lastUserInput: '排查结算队列死信积压问题',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
      },
      { pluginRoot: process.cwd(), dataDir, projectsDir, env: {}, now: () => 1700000002000 }
    );

    assert.equal(turn2.decision, 'continue');
    const store2 = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      const jobs = store2.listPendingJobs();
      assert.equal(jobs.length, 1);
      assert.ok(jobs[0].payload.items[0].annotations.title.includes('【billing-worker】'));
      assert.equal(store2.getSession('conv-lowval-1')?.stage, 1);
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

    // 4b. Valid Stop hook CLI invocation.
    const hookInput = JSON.stringify({
      conversationId: 'conv-e2e-1',
      rootConversationId: 'conv-e2e-1',
      transcriptPath,
      workspacePaths: [`file:///${repoDir.replace(/\\/g, '/')}`],
      executionNum: 1,
      terminationReason: 'NO_TOOL_CALL',
      fullyIdle: true,
      continuationActive: false,
    });
    const cliRes = await runCliWithStdin(stopScript, hookInput, {
      PLUGIN_ROOT: process.cwd(),
      PLUGIN_DATA: dataDir,
    });
    assert.equal(cliRes.code, 0);
    const parsedOut = JSON.parse(cliRes.stdout);
    assert.equal(parsedOut.decision, 'continue');

    const jobMatch = parsedOut.reason.match(/--job\s+([A-Za-z0-9_-]+)/);
    assert.ok(jobMatch?.[1], 'Expected --job <id> in Stop hook reason');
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
    assert.ok(appliedTitle.startsWith('【payments-api · feat/auth-flow】'));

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
