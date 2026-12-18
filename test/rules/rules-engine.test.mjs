import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  DEFAULT_RULES,
  importLegacyRules,
  parseRulesJson,
} from '../../dist/rules/rules-loader.js';
import {
  extractBranchFromText,
  isGluedChineseBranchKeyword,
  resolveEffectiveBranch,
} from '../../dist/rules/branch-guard.js';
import {
  cleanPromptText,
  isLowValuePrompt,
  isMeaningfulCustomBracketedTitle,
  synthesizeTitle,
} from '../../dist/rules/title-synthesizer.js';

test('AC-05: rejects glued Chinese prose after 分支/branch without separator', () => {
  assert.equal(isGluedChineseBranchKeyword('分支排查', '排查'), true);
  assert.equal(isGluedChineseBranchKeyword('分支修改', '修改'), true);
  assert.equal(extractBranchFromText('请在当前分支排查一下超时问题'), null);
  assert.equal(extractBranchFromText('分支: feat/oauth-pkce 修复登录'), 'feat/oauth-pkce');
  assert.equal(extractBranchFromText('docs/releases/RELEASE-v1.0.0.md'), null);
  assert.equal(extractBranchFromText('fix/auth/handler.ts'), null);
  assert.equal(resolveEffectiveBranch('main', '在 branch: hotfix/retry-loop 定位'), 'hotfix/retry-loop');
  assert.equal(resolveEffectiveBranch('feat/payment-v2', '排查问题'), 'feat/payment-v2');
});

test('AC-06: detects low-value greetings and cleans metadata/paths', () => {
  assert.equal(cleanPromptText('<USER_REQUEST>\n/plan 修复 C:\\code\\app\\auth.ts 报错\n</USER_REQUEST>'), '修复 报错');
  assert.equal(isLowValuePrompt('你好', 1), true);
  assert.equal(isLowValuePrompt('ok', 1), true);
  assert.equal(isLowValuePrompt('修复订单超时', 0), true);
  assert.equal(isLowValuePrompt('修复订单超时', 1), false);
});

test('AC-07: imports v2 legacy rename_rules.json and rejects invalid regexes', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-rules-'));
  try {
    const legacyPath = path.join(tmpDir, 'legacy.json');
    const targetPath = path.join(tmpDir, 'rules.json');
    fs.writeFileSync(
      legacyPath,
      JSON.stringify({
        version: 2,
        defaultFormat: '【{project}】{topic}',
        preserveExistingTag: true,
        includeGitBranch: true,
        projectAliases: { 'payments-api': 'PayAPI' },
        multiRepoRules: [
          {
            id: 'gateway',
            displayName: 'Gateway',
            modelMatchers: ['nginx', 'ingress'],
            branchRegexes: ['(?:分支|branch)[\\s:：]+([A-Za-z0-9_.-]+)'],
          },
        ],
      }),
      'utf8'
    );

    const imported = importLegacyRules(legacyPath, targetPath);
    assert.equal(imported.version, 2);
    assert.equal(imported.projectAliases['payments-api'], 'PayAPI');
    assert.equal(fs.existsSync(targetPath), true);

    assert.throws(() =>
      parseRulesJson(
        JSON.stringify({
          multiRepoRules: [{ id: 'bad', displayName: 'Bad', modelMatchers: [], branchRegexes: ['[unclosed'] }],
        })
      )
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('synthesizeTitle builds compact 【ASC】xxxx titles, extracts handoff goals, and preserves custom lock', () => {
  assert.equal(DEFAULT_RULES.includeGitBranch, false);

  const compactRes = synthesizeTitle(
    {
      projectName: 'antigravity-session-compass',
      gitBranchHint: 'feat/ui-polish',
      firstPrompt: '/project-handoff 恢复。\n- 项目工作区：C:\\code\\antigravity-session-compass\n- 核心目标：完成本地桌面端 L3 真机交互验收\n- 验收标准：通过 build、check-line-limits 与 40/40 测试',
      userTurnCount: 1,
    },
    DEFAULT_RULES
  );
  assert.equal(compactRes.prefix, 'ASC');
  assert.equal(compactRes.branch, 'feat/ui-polish');
  assert.ok(compactRes.title.startsWith('【ASC】'));
  assert.ok(compactRes.title.length <= 26, `Expected compact title <= 26 chars, got ${compactRes.title}`);
  assert.ok(compactRes.candidates.some((c) => c.includes('ASC · feat/ui-polish')));

  const resWithBranch = synthesizeTitle(
    {
      projectName: 'payments-api',
      gitBranchHint: 'feat/refund-v2',
      firstPrompt: '修复退款回调幂等超时 PROJ-142',
      entities: ['PROJ-142'],
      userTurnCount: 1,
    },
    { ...DEFAULT_RULES, includeGitBranch: true }
  );
  assert.ok(resWithBranch.title.startsWith('【payments-api · feat/ref…】修复'));
  assert.ok(resWithBranch.title.includes('PROJ-142'));
  assert.ok(resWithBranch.candidates.length >= 2);
  assert.equal(resWithBranch.preservedExisting, false);

  const aliasedRes = synthesizeTitle(
    {
      projectName: 'antigravity-session-compass',
      firstPrompt: '优化 MCP 面板主题同步',
      userTurnCount: 1,
    },
    { ...DEFAULT_RULES, projectAliases: { 'antigravity-session-compass': 'Compass' } }
  );
  assert.ok(aliasedRes.title.startsWith('【Compass】'));

  assert.equal(isMeaningfulCustomBracketedTitle('【PayAPI】人工锁定标题'), true);
  assert.equal(isMeaningfulCustomBracketedTitle('【新会话】hi'), false);
  const locked = synthesizeTitle(
    {
      projectName: 'payments-api',
      currentTitle: '【PayAPI】人工锁定标题',
      firstPrompt: '修复另一个问题',
      userTurnCount: 2,
    },
    DEFAULT_RULES
  );
  assert.equal(locked.preservedExisting, true);
  assert.equal(locked.title, '【PayAPI】人工锁定标题');
});
