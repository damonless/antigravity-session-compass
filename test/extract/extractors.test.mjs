import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { CompassStore } from '../../dist/index/store.js';
import { decodeFileUriToPath, loadProjectRegistry } from '../../dist/extract/project-registry.js';
import {
  extractConversationMentions,
  extractHandoffGoalFromFile,
  extractLatestPlanHeading,
  extractTranscriptSignals,
  readGitHeadBranch,
} from '../../dist/extract/transcript-extractor.js';
import { bootstrapStoreIfEmpty, resolveDefaultDataDir } from '../../dist/extract/cold-bootstrap.js';

test('decodes Windows and POSIX file URIs accurately', () => {
  assert.equal(decodeFileUriToPath('file:///c%3A/Users/dev/payments-api'), 'c:/Users/dev/payments-api');
  assert.equal(decodeFileUriToPath('file:///D:/Repos/web-app'), 'D:/Repos/web-app');
  assert.equal(decodeFileUriToPath('file:///home/dev/app'), '/home/dev/app');
});

test('loadProjectRegistry reads gitFolder and folderUris arrays', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-proj-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'proj-1.json'),
      JSON.stringify({
        id: 'proj-1',
        name: 'payments-api',
        projectResources: {
          resources: [
            { gitFolder: { folderUri: 'file:///C:/repos/payments-api', defaultBranch: 'main' } },
          ],
        },
      }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'proj-2.json'),
      JSON.stringify({
        id: 'proj-2',
        name: 'monorepo',
        folderUris: ['file:///C:/repos/app-a', 'file:///C:/repos/app-b'],
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(tmpDir, 'broken.json'), '{bad json', 'utf8');

    const reg = loadProjectRegistry(tmpDir);
    assert.equal(reg.size, 2);
    assert.deepEqual(reg.get('proj-1')?.folderPaths, ['C:/repos/payments-api']);
    assert.equal(reg.get('proj-1')?.defaultBranch, 'main');
    assert.deepEqual(reg.get('proj-2')?.folderPaths, ['C:/repos/app-a', 'C:/repos/app-b']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('readGitHeadBranch reads .git/HEAD without spawning git', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-git-'));
  try {
    const gitDir = path.join(tmpDir, '.git');
    fs.mkdirSync(gitDir, { recursive: true });
    fs.writeFileSync(path.join(gitDir, 'HEAD'), 'ref: refs/heads/feat/v2-naming\n', 'utf8');
    assert.equal(readGitHeadBranch(tmpDir), 'feat/v2-naming');

    fs.writeFileSync(path.join(gitDir, 'HEAD'), '0123456789abcdef0123456789abcdef01234567\n', 'utf8');
    assert.equal(readGitHeadBranch(tmpDir), null);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractTranscriptSignals captures recentUserPrompts and filters non-tickets and hex colors', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-tr-'));
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nFix PROJ-204 and PLAT002-123 in src/sync/executor.ts\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: 'Checked UTF-8, PH-20261217, L783-853, TO-247, ADR-0001, #333, color: #444, #333333; updated test/sync/apply-sync.test.mjs for #42.',
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nSecond turn check\n</USER_REQUEST>',
      }),
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nThird turn pivot\n</USER_REQUEST>',
      }),
      '{corrupt json line',
    ];
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    const sig = extractTranscriptSignals(trPath);
    assert.equal(sig.firstUserPrompt, 'Fix PROJ-204 and PLAT002-123 in src/sync/executor.ts');
    assert.deepEqual(sig.recentUserPrompts, ['Second turn check', 'Third turn pivot']);
    assert.equal(sig.userTurnCount, 3);
    assert.equal(sig.modelTurnCount, 1);
    assert.ok(sig.touchedFiles.includes('src/sync/executor.ts'));
    assert.ok(sig.entities.includes('PROJ-204'));
    assert.ok(sig.entities.includes('PLAT002-123'));
    assert.ok(sig.entities.includes('#42'));
    assert.equal(sig.entities.includes('L783-853'), false);
    assert.equal(sig.entities.includes('TO-247'), false);
    assert.equal(sig.entities.includes('ADR-0001'), false);
    assert.equal(sig.entities.includes('#333'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractLatestPlanHeading reads H1 from plan markdown artifacts', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-plan-'));
  try {
    fs.writeFileSync(path.join(tmpDir, 'notes.md'), '# General Notes\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'implementation_plan.md'), '# Implementation Plan: Boost 充电电流振荡修复\n', 'utf8');
    assert.equal(extractLatestPlanHeading(tmpDir), 'Boost 充电电流振荡修复');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractTranscriptSignals performs head+tail dual read when transcript exceeds maxBytes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-tr-dual-'));
  try {
    const trPath = path.join(tmpDir, 'transcript.jsonl');
    const lines = [
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nInitial prompt from line 1\n</USER_REQUEST>',
      }),
    ];
    for (let i = 0; i < 20; i += 1) {
      lines.push(JSON.stringify({
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        content: `Intermediate padding message ${i} with enough text to exceed maxBytes threshold cleanly.`,
      }));
    }
    lines.push(JSON.stringify({
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      content: 'Final turn verifying PLAT002-999 in src/final.ts',
    }));
    fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

    const sig = extractTranscriptSignals(trPath, 600);
    assert.equal(sig.firstUserPrompt, 'Initial prompt from line 1');
    assert.ok(sig.entities.includes('PLAT002-999'));
    assert.ok(sig.touchedFiles.includes('src/final.ts'));
    assert.ok(sig.userTurnCount >= 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('resolveDefaultDataDir and bootstrapStoreIfEmpty import transcripts once', () => {
  assert.equal(
    resolveDefaultDataDir(path.join('C:', 'Users', 'alice')),
    path.join('C:', 'Users', 'alice', '.gemini', 'plugin-data', 'session-compass')
  );

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-boot-'));
  try {
    const projectsDir = path.join(tmpDir, 'projects');
    const brainDir = path.join(tmpDir, 'brain');
    fs.mkdirSync(projectsDir, { recursive: true });
    fs.mkdirSync(path.join(brainDir, 'conv-1', '.system_generated', 'logs'), { recursive: true });
    fs.writeFileSync(
      path.join(projectsDir, 'payments.json'),
      JSON.stringify({ id: 'proj-pay', name: 'payments-api', folderUris: ['file:///C:/Repos/payments-api'] }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(brainDir, 'conv-1', '.system_generated', 'logs', 'transcript.jsonl'),
      JSON.stringify({
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        content: '<USER_REQUEST>\nFix C:\\Repos\\payments-api\\src\\pay.ts PROJ-101\n</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );

    const store = new CompassStore(':memory:');
    try {
      const first = bootstrapStoreIfEmpty(store, { projectsDir, brainDir });
      assert.equal(first.bootstrapped, true);
      assert.equal(first.importedCount, 1);
      assert.equal(store.getSession('conv-1')?.projectName, 'payments-api');
      assert.deepEqual(bootstrapStoreIfEmpty(store, { projectsDir, brainDir }), { bootstrapped: false, importedCount: 0 });
    } finally {
      store.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('extractConversationMentions merges USER_REQUEST mentions with ADDITIONAL_METADATA IDs', () => {
  const raw = [
    '<USER_REQUEST>',
    '请参考 @[conversation:"【UPS 1-3K】EOD点放宽"] 以及 @[conversation:【BMS】RTO估算]',
    '</USER_REQUEST>',
    '<ADDITIONAL_METADATA>',
    'The mention is a [Conversation]: Conversation ID: 11111111-2222-3333-4444-555555555555, Title: 【UPS 1-3K】EOD点放宽',
    'Another is a [Conversation]: Conversation ID: aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee, Title: 【PCOS】架构设计',
    '</ADDITIONAL_METADATA>',
  ].join('\n');

  const mentions = extractConversationMentions(raw);
  assert.equal(mentions.length, 3);
  assert.deepEqual(mentions[0], {
    conversationId: '11111111-2222-3333-4444-555555555555',
    title: '【UPS 1-3K】EOD点放宽',
    tag: 'UPS 1-3K',
    topic: 'EOD点放宽',
  });
  assert.deepEqual(mentions[1], {
    conversationId: null,
    title: '【BMS】RTO估算',
    tag: 'BMS',
    topic: 'RTO估算',
  });
  assert.deepEqual(mentions[2], {
    conversationId: 'aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee',
    title: '【PCOS】架构设计',
    tag: 'PCOS',
    topic: '架构设计',
  });
});

test('extractHandoffGoalFromFile reads <=4KB goal from explicit, workspace, or handoff fallback paths and respects maxAgeMs', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-handoff-'));
  try {
    const wsDir = path.join(tmpDir, 'repo');
    const homeDir = path.join(tmpDir, 'home');
    const explicitPath = path.join(tmpDir, 'custom', 'PROJECT_STATE.md');
    const wsStatePath = path.join(wsDir, 'PROJECT_STATE.md');
    const fallbackPath = path.join(homeDir, '.gemini', 'handoffs', 'demo-proj', 'PROJECT_STATE.md');
    fs.mkdirSync(path.dirname(explicitPath), { recursive: true });
    fs.mkdirSync(wsDir, { recursive: true });
    fs.mkdirSync(path.dirname(fallbackPath), { recursive: true });

    const padding = 'x'.repeat(8192);
    const tailOnlyPath = path.join(tmpDir, 'custom', 'TAIL_PROJECT_STATE.md');
    fs.writeFileSync(explicitPath, `# 状态\n- 核心目标：完成 PROJ-101 规则校验\n${padding}\n- 核心目标：不应读到的尾部\n`, 'utf8');
    fs.writeFileSync(tailOnlyPath, `# 状态\n${padding}\n- 核心目标：超出4KB尾部目标\n`, 'utf8');
    fs.writeFileSync(wsStatePath, '# 状态\n- 核心目标：工作区默认目标\n', 'utf8');
    fs.writeFileSync(fallbackPath, '# 状态\n- 核心目标：主目录回退目标\n', 'utf8');

    const nowMs = Date.now();
    assert.equal(
      extractHandoffGoalFromFile('/project-handoff 恢复', wsDir, 'demo-proj', { homeDir, nowMs }),
      '工作区默认目标'
    );
    assert.equal(
      extractHandoffGoalFromFile(`project-handoff\n交接载体：${explicitPath}`, wsDir, 'demo-proj', { homeDir, nowMs }),
      '完成 PROJ-101 规则校验'
    );
    assert.equal(
      extractHandoffGoalFromFile(`project-handoff\n交接载体：${tailOnlyPath}`, path.join(tmpDir, 'missing-ws'), 'missing-proj', { homeDir, nowMs }),
      null
    );
    assert.equal(
      extractHandoffGoalFromFile('请读 PROJECT_STATE', path.join(tmpDir, 'missing-ws'), 'demo-proj', { homeDir, nowMs }),
      '主目录回退目标'
    );
    assert.equal(
      extractHandoffGoalFromFile('普通会话无交接关键词', wsDir, 'demo-proj', { homeDir, nowMs }),
      null
    );

    const staleTime = new Date(nowMs - 2 * 86_400_000);
    fs.utimesSync(wsStatePath, staleTime, staleTime);
    assert.equal(
      extractHandoffGoalFromFile('/project-handoff 恢复', wsDir, 'missing-proj', { homeDir, nowMs, maxAgeMs: 86_400_000 }),
      null
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
