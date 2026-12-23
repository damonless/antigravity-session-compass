import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { CompassStore } from '../../dist/index/store.js';
import {
  handlePreInvocationEvent,
  handleStopEvent,
  shouldHandlePreInvocationEvent,
  shouldHandleStopEvent,
} from '../../dist/hooks/stop-handler.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function runHookCli(stdinText, env) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(REPO_ROOT, 'dist', 'hooks', 'stop-handler.js')], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
    });
    const out = [];
    child.stdout.on('data', (d) => out.push(d));
    child.on('error', reject);
    child.on('close', (code) => resolve({ code, stdout: Buffer.concat(out).toString('utf8') }));
    child.stdin.end(stdinText, 'utf8');
  });
}

test('gate isolation blocks subagents, recursion, non-zero invocationNum, and errors', () => {
  assert.equal(
    shouldHandlePreInvocationEvent({ invocationNum: 0, conversationId: 'sub', rootConversationId: 'root', lastUserInput: 'hi' }),
    false
  );
  assert.equal(
    shouldHandlePreInvocationEvent({ invocationNum: 1, conversationId: 'root', rootConversationId: 'root', lastUserInput: 'hi' }),
    false
  );
  assert.equal(
    shouldHandlePreInvocationEvent({ invocationNum: 0, conversationId: 'root', rootConversationId: 'root', lastUserInput: 'hi' }, { COMPASS_INTERNAL_REFINE: '1' }),
    false
  );
  assert.equal(
    shouldHandlePreInvocationEvent({ invocationNum: 0, conversationId: 'root', rootConversationId: 'root', lastUserInput: '排查超时' }),
    true
  );

  // Stop hook accepts Plan Mode TERMINAL_STEP_TYPE while still rejecting ERROR / USER_CANCELED / subagents.
  assert.equal(
    shouldHandleStopEvent({ conversationId: 'root', rootConversationId: 'root', terminationReason: 'TERMINAL_STEP_TYPE', fullyIdle: true, continuationActive: false }),
    true
  );
  assert.equal(
    shouldHandleStopEvent({ conversationId: 'root', rootConversationId: 'root', terminationReason: 'USER_CANCELED', fullyIdle: true }),
    false
  );
  assert.equal(
    shouldHandleStopEvent({ conversationId: 'root', rootConversationId: 'root', terminationReason: 'NO_TOOL_CALL', fullyIdle: true, continuationActive: true }),
    false
  );
  assert.equal(
    shouldHandleStopEvent({ conversationId: 'sub', rootConversationId: 'root', terminationReason: 'NO_TOOL_CALL', fullyIdle: true }),
    false
  );
});

test('PreInvocation [TitleSync] handles Turn 1 mandatory, Turn 2 zero-cooldown, rev>=2 cooldown, and pivot override', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-preinv-'));
  const projectsDir = path.join(tmpDir, 'projects');
  const dataDir = path.join(tmpDir, 'data');
  const wsDir = path.join(tmpDir, 'Personal Cognitive OS');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(
    path.join(projectsDir, 'pcos.json'),
    JSON.stringify({ id: 'p-pcos', name: 'Personal Cognitive OS', folderUris: [`file:///${wsDir.replace(/\\/g, '/')}`] }),
    'utf8'
  );

  try {
    const store = new CompassStore(path.join(dataDir, 'index.db'));
    store.upsertExemplar({ conversationId: 'e1', projectName: 'Personal Cognitive OS', title: '【PCOS】推广计划', source: 'bootstrap' });
    store.close();

    // Turn 1 (rev 0): injects mandatory --rev 1 contract with locked 【PCOS】 prefix.
    const t1 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], lastUserInput: '查看当前项目状态' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    const msg1 = t1.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg1.includes('--cid c-flow'));
    assert.ok(msg1.includes('--rev 1'));
    assert.ok(msg1.includes('固定【PCOS】'));
    assert.ok(msg1.includes('【PCOS】推广计划'));

    // Simulate Turn 1 inline sync finished (rev=1, lastRenamedTurn=1).
    const s1 = new CompassStore(path.join(dataDir, 'index.db'));
    s1.upsertSession({ conversationId: 'c-flow', rev: 1, lastAutoTitle: '【PCOS】项目进度', lastRenamedTurn: 1, userTurnCount: 1 });
    s1.close();

    // Turn 2 (rev 1): zero-cooldown golden pivot window injects negative-default --rev 2 contract.
    const t2 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], lastUserInput: '命名效果很差' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    const msg2 = t2.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg2.includes('默认勿调用'));
    assert.ok(msg2.includes('--rev 2'));

    // Simulate Turn 2 updated title (rev=2, lastRenamedTurn=2).
    const s2 = new CompassStore(path.join(dataDir, 'index.db'));
    s2.upsertSession({ conversationId: 'c-flow', rev: 2, lastAutoTitle: '【PCOS】命名劣化排查', lastRenamedTurn: 2, userTurnCount: 2 });
    s2.close();

    // Turn 3 (rev 2, Δturn = 1, no pivot cue): silent {} due to cooldown.
    const t3 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], lastUserInput: '再详细说说原因' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.deepEqual(t3, {});

    // Turn 3 with explicit pivot cue overrides cooldown!
    const t3Pivot = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], lastUserInput: '换个问题看下数据库锁' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(t3Pivot.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--rev 3'));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('passive Stop returns {} on Plan Mode TERMINAL_STEP_TYPE, enqueues stop-fallback, and next session drains it', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-stop-fb-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectsDir = path.join(tmpDir, 'projects');
  const artDir = path.join(tmpDir, 'artifacts');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(artDir, { recursive: true });
  fs.writeFileSync(path.join(artDir, 'implementation_plan.md'), '# Implementation Plan: 去UI极简重构\n', 'utf8');

  try {
    const stopOut = handleStopEvent(
      {
        conversationId: 'c-plan',
        rootConversationId: 'c-plan',
        terminationReason: 'TERMINAL_STEP_TYPE',
        artifactDirectoryPath: artDir,
        lastUserInput: '/plan 砍掉UI并优化自动命名',
        fullyIdle: true,
        continuationActive: false,
      },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir, now: () => 1700000000000 }
    );
    assert.deepEqual(stopOut, {});

    const store = new CompassStore(path.join(dataDir, 'index.db'));
    const jobs = store.listPendingJobs();
    assert.equal(jobs.length, 1);
    assert.equal(jobs[0].payload.kind, 'stop-fallback');
    assert.equal(jobs[0].payload.items[0].planHeading, '去UI极简重构');
    store.close();

    // Locked second session still triggers silent --drain maintenance command so c-plan heals automatically.
    const store2 = new CompassStore(path.join(dataDir, 'index.db'));
    store2.upsertSession({ conversationId: 'c-locked', locked: true });
    store2.close();

    const drainOut = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-locked', rootConversationId: 'c-locked', lastUserInput: '你好' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(drainOut.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--drain'));

    // Malformed CLI stdin fails open with {}.
    const cliRes = await runHookCli('{broken-json', { ...process.env, PLUGIN_DATA: dataDir });
    assert.equal(cliRes.code, 0);
    assert.deepEqual(JSON.parse(cliRes.stdout), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
