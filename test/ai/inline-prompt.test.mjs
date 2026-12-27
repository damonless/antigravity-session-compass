import test from 'node:test';
import assert from 'node:assert/strict';
import { buildTitleSyncSystemMessage, shouldInjectTitleSync } from '../../dist/ai/inline-prompt.js';

test('shouldInjectTitleSync enforces Gate 0 idempotency, Gate 1 cap, Gate 2 single upgrade, and Gate 3 hard pivots', () => {
  // Gate 0: locked, ephemeral, and Reactive Wakeup same-turn repeats are always blocked.
  assert.equal(shouldInjectTitleSync({ locked: true, ephemeral: false, rev: 0, userTurnCount: 1, lastPromptedTurn: 0 }), false);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: true, rev: 0, userTurnCount: 1, lastPromptedTurn: 0 }), false);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 0, userTurnCount: 1, lastPromptedTurn: 1 }), false);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 1, userTurnCount: 3, lastPromptedTurn: 3, lastUserInput: '换个问题' }), false);

  // Gate 1: Turn 1 mandatory, Turn 2 single retry if rev==0, then stop nagging.
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 0, userTurnCount: 1, lastPromptedTurn: 0 }), true);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 0, userTurnCount: 2, lastPromptedTurn: 1 }), true);
  assert.equal(shouldInjectTitleSync({ locked: false, ephemeral: false, rev: 0, userTurnCount: 3, lastPromptedTurn: 2 }), false);

  // 30 normal non-pivoting turns never re-inject after Turn 1.
  for (let turn = 2; turn <= 30; turn += 1) {
    assert.equal(
      shouldInjectTitleSync({
        locked: false,
        ephemeral: false,
        rev: 1,
        userTurnCount: turn,
        lastPromptedTurn: 1,
        firstPrompt: '定位温升降额阈值异常',
        lastAutoTitle: '【UPS 1-3K】温升降额BCF问题',
        lastUserInput: `继续补充第${turn}条日志数据`,
        knownEntities: ['PROJ-100'],
      }),
      false,
      `Expected silent turn ${turn}`
    );
  }

  // Gate 2: blind opening or empty-shell rev=1 title upgrades once at Turn 2 (prompted<=1).
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 2, lastPromptedTurn: 1,
      firstPrompt: '先调查一下飞书里的消息', lastAutoTitle: '【ASC】消息同步', lastUserInput: '看到了',
    }),
    true
  );
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 2, lastPromptedTurn: 1,
      firstPrompt: '看下代码', lastAutoTitle: '【UPS 1-3K】需求查看', lastUserInput: '继续',
    }),
    true
  );
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 3, lastPromptedTurn: 2,
      firstPrompt: '先调查一下飞书里的消息', lastAutoTitle: '【UPS 1-3K】需求查看', lastUserInput: '继续',
    }),
    false
  );

  // Gate 3: explicit pivot cue, new Jira ticket, PLAN-NNNN, or new conversation mention.
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 2, userTurnCount: 4, lastPromptedTurn: 2,
      lastUserInput: '换个问题看下电机过流',
    }),
    true
  );
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 5, lastPromptedTurn: 1,
      lastUserInput: '顺便看 PROJ-644 的回归', knownEntities: ['PROJ-100'],
    }),
    true
  );
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 5, lastPromptedTurn: 1,
      lastUserInput: '继续看 PROJ-644', knownEntities: ['PROJ-644'],
    }),
    false
  );
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 5, lastPromptedTurn: 1,
      lastUserInput: '对照 PLAN-0009 检查边界', knownEntities: [],
    }),
    true
  );
  assert.equal(
    shouldInjectTitleSync({
      locked: false, ephemeral: false, rev: 1, userTurnCount: 5, lastPromptedTurn: 1,
      lastUserInput: '参考 @[conversation:"【UPS 1-3K】温升降额BCF问题"] 继续',
    }),
    true
  );
});

test('buildTitleSyncSystemMessage emits compact 3-line PowerShell-safe quiet contract', () => {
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
  });
  assert.equal(turn1.split('\n').length, 3);
  assert.ok(turn1.includes('node --no-warnings "C:/plugin/scripts/apply-sync.mjs" --quiet --cid cid-123'));
  assert.ok(turn1.includes('--rev 1 --title \'【前缀】正文\''));
  assert.equal(turn1.includes('--drain'), false);
  assert.ok(turn1.includes('固定【ASC】'));
  assert.ok(turn1.includes('【ASC】项目进度'));

  const evolve = buildTitleSyncSystemMessage({
    scriptPath: 'C:\\plugin\\scripts\\apply-sync.mjs',
    dataDir: 'C:\\data',
    conversationId: 'cid-123',
    rev: 1,
    lastAutoTitle: '【ASC】项目进度',
    routing: { ...routing, mode: 'choose', candidateTags: ['UPS 1-3K', 'BMS'] },
    includeDrain: true,
  });
  assert.equal(evolve.split('\n').length, 3);
  assert.ok(evolve.includes('当前标题"【ASC】项目进度"；默认勿调用'));
  assert.ok(evolve.includes('--rev 2 --drain --title'));
  assert.ok(evolve.includes('择一【UPS 1-3K】【BMS】'));
});
