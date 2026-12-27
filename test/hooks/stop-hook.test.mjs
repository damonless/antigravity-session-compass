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

test('PreInvocation enforces Reactive Wakeup idempotency, 30-turn silence, blind upgrade, and Gate 3 hard pivots', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-preinv-'));
  const projectsDir = path.join(tmpDir, 'projects');
  const dataDir = path.join(tmpDir, 'data');
  const wsDir = path.join(tmpDir, 'Personal Cognitive OS');
  const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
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
    store.upsertSession({ conversationId: 'prev-ups', projectName: '1-3k-ups-hv', liveTitle: '【UPS 1-3K】温升降额BCF问题' });
    store.close();

    // Turn 1 transcript with 1 user turn.
    fs.writeFileSync(
      transcriptPath,
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>查看当前项目状态</USER_REQUEST>' }) + '\n',
      'utf8'
    );

    const t1First = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], transcriptPath, lastUserInput: '查看当前项目状态' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    const msg1 = t1First.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg1.includes('--quiet --cid c-flow'));
    assert.ok(msg1.includes('--rev 1'));
    assert.ok(msg1.includes('固定【PCOS】'));

    // Multi-subagent Reactive Wakeup on same Turn 1 must return {} 100% of the time.
    for (let i = 0; i < 4; i += 1) {
      const wake = handlePreInvocationEvent(
        { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], transcriptPath, lastUserInput: '查看当前项目状态' },
        { pluginRoot: REPO_ROOT, dataDir, projectsDir }
      );
      assert.deepEqual(wake, {});
    }

    // Simulate Turn 1 inline sync finished with a concrete business title.
    const s1 = new CompassStore(path.join(dataDir, 'index.db'));
    s1.upsertSession({ conversationId: 'c-flow', rev: 1, lastAutoTitle: '【PCOS】温升降额BCF问题', lastRenamedTurn: 1, userTurnCount: 1, lastPromptedTurn: 1 });
    s1.close();

    // Turns 2..30 without pivot cues stay completely silent (1 total injection across 30 turns).
    let injectedCount = 1;
    const lines = [JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>查看当前项目状态</USER_REQUEST>' })];
    for (let turn = 2; turn <= 30; turn += 1) {
      const prompt = `补充第${turn}项普通细节`;
      lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>${prompt}</USER_REQUEST>` }));
      fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
      const out = handlePreInvocationEvent(
        { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], transcriptPath, lastUserInput: prompt },
        { pluginRoot: REPO_ROOT, dataDir, projectsDir }
      );
      if (out.injectSteps) injectedCount += 1;
      assert.deepEqual(out, {}, `Expected silent turn ${turn}`);
    }
    assert.equal(injectedCount, 1);

    // Turn 31 introduces brand-new Jira ticket PROJ-644 (already flushed in transcript) -> triggers Gate 3!
    const t31Prompt = '顺便核查 PROJ-644 回归问题';
    lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>${t31Prompt}</USER_REQUEST>` }));
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
    const t31 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], transcriptPath, lastUserInput: t31Prompt },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(t31.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--rev 2'));

    // Turn 32 introduces PLAN-0009 -> triggers Gate 3!
    const t32Prompt = '对照 PLAN-0009 审视方案';
    lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: `<USER_REQUEST>${t32Prompt}</USER_REQUEST>` }));
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
    const t32 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], transcriptPath, lastUserInput: t32Prompt },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(t32.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--rev 2'));

    // Turn 33 mentions another product conversation by ID -> Gate 3 + temporary cross-product choose mode!
    const t33Prompt = '<USER_REQUEST>参考 @[conversation:prev-ups] 排查</USER_REQUEST><ADDITIONAL_METADATA>prev-ups is a [Conversation]: Conversation ID: prev-ups</ADDITIONAL_METADATA>';
    const sMention = new CompassStore(path.join(dataDir, 'index.db'));
    sMention.upsertSession({ conversationId: '00000000-0000-0000-0000-000000000001', projectName: '1-3k-ups-hv', liveTitle: '【UPS 1-3K】温升降额BCF问题' });
    sMention.close();
    const mentionPrompt = '<USER_REQUEST>参考 @[conversation:00000000-0000-0000-0000-000000000001] 排查</USER_REQUEST><ADDITIONAL_METADATA>x is a [Conversation]: Conversation ID: 00000000-0000-0000-0000-000000000001</ADDITIONAL_METADATA>';
    lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: mentionPrompt }));
    fs.writeFileSync(transcriptPath, lines.join('\n') + '\n', 'utf8');
    const t33 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-flow', rootConversationId: 'c-flow', workspacePaths: [wsDir], transcriptPath, lastUserInput: mentionPrompt },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    const msg33 = t33.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(msg33.includes('择一【UPS 1-3K】【PCOS】'), `Expected cross-product choose, got: ${msg33}`);
    assert.ok(t31Prompt.length > 0 && t33Prompt.length > 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('blind opening upgrades once at Turn 2 and handoff goal enriches short first prompt', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-blind-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectsDir = path.join(tmpDir, 'projects');
  const wsDir = path.join(tmpDir, 'demo-ws');
  const blindTranscript = path.join(tmpDir, 'blind.jsonl');
  fs.mkdirSync(projectsDir, { recursive: true });
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'PROJECT_STATE.md'), '# State\n- 核心目标：优化母线过压保护逻辑\n', 'utf8');

  try {
    const store = new CompassStore(path.join(dataDir, 'index.db'));
    store.upsertSession({
      conversationId: 'c-blind',
      rev: 1,
      lastAutoTitle: '【ASC】需求查看',
      firstPrompt: '先调查一下飞书需求背景',
      userTurnCount: 1,
      lastPromptedTurn: 1,
    });
    store.close();

    const t2Lines = [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>先调查一下飞书需求背景</USER_REQUEST>' }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>继续</USER_REQUEST>' }),
    ];
    fs.writeFileSync(blindTranscript, t2Lines.join('\n') + '\n', 'utf8');
    const t2 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-blind', rootConversationId: 'c-blind', workspacePaths: [wsDir], transcriptPath: blindTranscript, lastUserInput: '继续' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(t2.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--rev 2'));

    t2Lines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>再看看</USER_REQUEST>' }));
    fs.writeFileSync(blindTranscript, t2Lines.join('\n') + '\n', 'utf8');
    const t3 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-blind', rootConversationId: 'c-blind', workspacePaths: [wsDir], transcriptPath: blindTranscript, lastUserInput: '再看看' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.deepEqual(t3, {});

    // Handoff enriches short and standard "读 PROJECT_STATE 继续上次" prompts from PROJECT_STATE.md.
    const ho = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-ho', rootConversationId: 'c-ho', workspacePaths: [wsDir], lastUserInput: '读 PROJECT_STATE 继续上次' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(ho.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--rev 1'));
    const verify = new CompassStore(path.join(dataDir, 'index.db'));
    assert.equal(verify.getSession('c-ho')?.firstPrompt, '优化母线过压保护逻辑');
    verify.close();

    // PLAN-0009 fires Gate 3 once, gets stored in entities, and does NOT re-trigger on next turn;
    // pure <SYSTEM_MESSAGE> reactive wakeup payloads never inflate userTurnCount or trigger Gate 3.
    const planTranscript = path.join(tmpDir, 'plan-repeat.jsonl');
    const planLines = [
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>初始化</USER_REQUEST>' }),
      JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>推进 PLAN-0009 实施</USER_REQUEST>' }),
    ];
    fs.writeFileSync(planTranscript, planLines.join('\n') + '\n', 'utf8');
    const s2 = new CompassStore(path.join(dataDir, 'index.db'));
    s2.upsertSession({ conversationId: 'c-plan-once', rev: 1, lastAutoTitle: '【ASC】初始化配置', firstPrompt: '初始化', userTurnCount: 1, lastPromptedTurn: 1 });
    s2.close();

    const pTurn2 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-plan-once', rootConversationId: 'c-plan-once', workspacePaths: [wsDir], transcriptPath: planTranscript, lastUserInput: '推进 PLAN-0009 实施' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.ok(pTurn2.injectSteps?.[0]?.systemMessage?.systemMessage.includes('--rev 2'));

    const sysWakeup = handlePreInvocationEvent(
      {
        invocationNum: 0,
        conversationId: 'c-plan-once',
        rootConversationId: 'c-plan-once',
        workspacePaths: [wsDir],
        transcriptPath: planTranscript,
        lastUserInput: 'The following is a <SYSTEM_MESSAGE> not actually sent by the user.\n<SYSTEM_MESSAGE>换个话题 PLAN-9999 PROJ-777</SYSTEM_MESSAGE>',
      },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.deepEqual(sysWakeup, {});

    planLines.push(JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: '<USER_REQUEST>继续看 PLAN-0009 细节</USER_REQUEST>' }));
    fs.writeFileSync(planTranscript, planLines.join('\n') + '\n', 'utf8');
    const pTurn3 = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-plan-once', rootConversationId: 'c-plan-once', workspacePaths: [wsDir], transcriptPath: planTranscript, lastUserInput: '继续看 PLAN-0009 细节' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.deepEqual(pTurn3, {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('passive Stop persists signals only: never enqueues stop-fallback and locked sessions never emit --drain', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-stop-clean-'));
  const dataDir = path.join(tmpDir, 'data');
  const projectsDir = path.join(tmpDir, 'projects');
  fs.mkdirSync(projectsDir, { recursive: true });

  try {
    const stopOut = handleStopEvent(
      {
        conversationId: 'c-plan',
        rootConversationId: 'c-plan',
        terminationReason: 'TERMINAL_STEP_TYPE',
        lastUserInput: '/plan 砍掉UI并优化自动命名',
        fullyIdle: true,
        continuationActive: false,
      },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir, now: () => 1700000000000 }
    );
    assert.deepEqual(stopOut, {});

    const store = new CompassStore(path.join(dataDir, 'index.db'));
    assert.equal(store.listPendingJobs().length, 0);
    assert.equal(store.getSession('c-plan')?.firstPrompt, '砍掉UI并优化自动命名');
    store.upsertSession({ conversationId: 'c-locked', locked: true });
    store.enqueueJob('legacy-j', { kind: 'auto-rename', items: [{ conversationId: 'c-plan' }] });
    store.close();

    const lockedOut = handlePreInvocationEvent(
      { invocationNum: 0, conversationId: 'c-locked', rootConversationId: 'c-locked', lastUserInput: '你好' },
      { pluginRoot: REPO_ROOT, dataDir, projectsDir }
    );
    assert.deepEqual(lockedOut, {});

    const cliRes = await runHookCli('{broken-json', { ...process.env, PLUGIN_DATA: dataDir });
    assert.equal(cliRes.code, 0);
    assert.deepEqual(JSON.parse(cliRes.stdout), {});
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
