import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTitleSyncSystemMessage, shouldInjectTitleSync } from '../../dist/ai/inline-prompt.js';

test('shouldInjectTitleSync enforces Turn 1 mandatory, Turn 2 zero-cooldown, rev>=2 cooldown, and pivot override', () => {
  assert.equal(shouldInjectTitleSync({ locked: true, ephemeral: false, rev: 0, userTurnCount: 1, lastRenamedTurn: 0 }), false);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: true, rev: 0, userTurnCount: 1, lastRenamedTurn: 0 }), false);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 0, userTurnCount: 1, lastRenamedTurn: 0 }), true);
  // Turn 2 golden pivot window has zero cooldown.
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 1, userTurnCount: 2, lastRenamedTurn: 1, lastUserInput: '命名效果很差' }), true);
  // rev >= 2 requires >= 2 turns elapsed unless explicit pivot cue appears.
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 2, userTurnCount: 3, lastRenamedTurn: 2, lastUserInput: '继续补充一下细节' }), false);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 2, userTurnCount: 3, lastRenamedTurn: 2, lastUserInput: '换个问题看下电机过流' }), true);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 2, userTurnCount: 4, lastRenamedTurn: 2, lastUserInput: '看看下一步' }), true);
});

test('buildTitleSyncSystemMessage emits compact 3-line PowerShell-safe contract', () => {
  const routing = {
    mode: 'locked',
    primaryTag: 'ASC',
    candidateTags: ['ASC'],
    exemplars: [
      { conversationId: '1', projectName: 'antigravity-session-compass', gitBranch: null, tag: 'ASC', body: '项目进度', oldAutoTitle: null, cueTokens: [], source: 'human_edit', updatedAt: '' },
    ],
    source: 'workspace_locked',
  };

  const turn1 = buildTitleSyncSystemMessage({
    scriptPath: 'C:\\plugin\\scripts\\apply-sync.mjs',
    dataDir: 'C:\\data',
    conversationId: 'cid-123',
    rev: 0,
    routing,
    includeDrain: true,
  });
  assert.equal(turn1.split('\n').length, 3);
  assert.ok(turn1.includes('--cid cid-123'));
  assert.ok(turn1.includes('--rev 1 --drain --title \'【前缀】正文\''));
  assert.ok(turn1.includes('固定【ASC】'));
  assert.ok(turn1.includes('【ASC】项目进度'));
  assert.ok(turn1.includes('禁以“实现/修复/排查/调研/设计/关于”开头'));

  const evolve = buildTitleSyncSystemMessage({
    scriptPath: 'C:\\plugin\\scripts\\apply-sync.mjs',
    dataDir: 'C:\\data',
    conversationId: 'cid-123',
    rev: 1,
    lastAutoTitle: '【ASC】项目进度',
    routing: { ...routing, mode: 'choose', candidateTags: ['UPS 1-3K', 'BMS'] },
    includeDrain: false,
  });
  assert.equal(evolve.split('\n').length, 3);
  assert.ok(evolve.includes('当前标题"【ASC】项目进度"；默认勿调用'));
  assert.ok(evolve.includes('--rev 2 --title'));
  assert.ok(evolve.includes('择一【UPS 1-3K】【BMS】'));
});
