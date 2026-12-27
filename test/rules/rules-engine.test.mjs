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
  hasCustomBracketPrefix,
  isValidTicketEntity,
  normalizeFinalTitle,
  sameBracketTag,
  titleBigramSimilarity,
  truncateVisualWidth,
  visualWidth,
} from '../../dist/rules/title-normalizer.js';
import {
  abbreviateProjectName,
  cleanPromptText,
  hasCustomBracketPrefix as hasCustomBracketPrefixFromSynth,
  isLowValuePrompt,
  isMeaningfulCustomBracketedTitle,
  synthesizeTitle,
} from '../../dist/rules/title-synthesizer.js';

test('branch guard rejects glued Chinese prose, docs/ paths, and preserves explicit branches', () => {
  assert.equal(isGluedChineseBranchKeyword('分支排查', '排查'), true);
  assert.equal(isGluedChineseBranchKeyword('分支修改', '修改'), true);
  assert.equal(extractBranchFromText('请在当前分支排查一下超时问题'), null);
  assert.equal(extractBranchFromText('分支: feat/oauth-pkce 修复登录'), 'feat/oauth-pkce');
  assert.equal(extractBranchFromText('docs/releases/RELEASE-v1.0.0.md'), null);
  assert.equal(extractBranchFromText('fix/auth/handler.ts'), null);
  assert.equal(resolveEffectiveBranch('main', '在 branch: hotfix/retry-loop 定位'), 'hotfix/retry-loop');
  assert.equal(resolveEffectiveBranch('feat/payment-v2', '排查问题'), 'feat/payment-v2');
});

test('cleanPromptText strips mentions, stacked slash commands, branch lead-ins, and filler', () => {
  assert.equal(
    cleanPromptText('<USER_REQUEST>\n@[conversation:"【PCOS】3KU板卡检索"]   /ceo-team-orchestrator 请查看@你的会话了解背景，该会话已经将3KUG和3KUJ纳入检索\n</USER_REQUEST>'),
    '该会话已经将3KUG和3KUJ纳入检索'
  );
  assert.equal(
    cleanPromptText('/ /swarm /boost /plan /goal /grill-me 首先了解清楚现在的PCOS和palace状态？'),
    '首先了解清楚现在的PCOS和palace状态'
  );
  assert.equal(
    cleanPromptText('Dev_zy分支。母线过压逻辑是怎么样的？'),
    '母线过压逻辑是怎么样的'
  );
  assert.equal(cleanPromptText('<USER_REQUEST>\n/plan 修复 C:\\code\\app\\auth.ts 报错\n</USER_REQUEST>'), '修复 报错');
  assert.equal(isLowValuePrompt('你好', 1), true);
  assert.equal(isLowValuePrompt('ok', 1), true);
  assert.equal(isLowValuePrompt('修复订单超时', 0), true);
  assert.equal(isLowValuePrompt('修复订单超时', 1), false);
  assert.equal(
    cleanPromptText('/swarm /plan 核心目标：在 v2.0.0 基线（已冻结）上推进 规则层重构'),
    '规则层重构'
  );
  assert.equal(
    cleanPromptText('/plan\n- 核心目标：在 main 分支上继续排查超时问题'),
    '排查超时问题'
  );
});

test('abbreviateProjectName handles archive suffix, generic tool suffix, and OS acronyms', () => {
  assert.equal(abbreviateProjectName('Inverter(archive)'), 'Inverter');
  assert.equal(abbreviateProjectName('Personal Cognitive OS'), 'PCOS');
  assert.equal(abbreviateProjectName('feishu-agy-copilot'), 'feishu');
  assert.equal(abbreviateProjectName('antigravity-session-compass'), 'ASC');
  assert.equal(abbreviateProjectName('3KU'), '3KU');
  assert.equal(abbreviateProjectName('scratch'), 'scratch');
  assert.equal(abbreviateProjectName('1-3k-ups-hv'), '13KUH');
  assert.equal(abbreviateProjectName('6-10k-ups-hv'), '610KUH');
  assert.equal(abbreviateProjectName('BMS_Protocol_Simulator'), 'BMSPS');
});

test('imports v2 legacy rename_rules.json and rejects invalid regexes', () => {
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

test('synthesizeTitle prefers native summary, removes mechanical verbs, and preserves bracket locks', () => {
  assert.equal(DEFAULT_RULES.includeGitBranch, false);

  const qaRes = synthesizeTitle(
    {
      projectName: 'antigravity-session-compass',
      remoteSummary: '项目开发进度查询',
      firstPrompt: '目前项目开发进度如何？',
      userTurnCount: 1,
    },
    DEFAULT_RULES
  );
  assert.equal(qaRes.title, '【ASC】项目开发进度查询');
  assert.equal(qaRes.title.includes('实现'), false);

  const slashRes = synthesizeTitle(
    {
      projectName: '3KU',
      remoteSummary: '3KU板卡K版本检索配置',
      firstPrompt: '@[conversation:"【PCOS】3KU板卡检索"] /ceo-team-orchestrator 请查看@你的会话了解背景',
      userTurnCount: 1,
    },
    DEFAULT_RULES
  );
  assert.equal(slashRes.title, '【3KU】板卡K版本检索配置');

  const compactRes = synthesizeTitle(
    {
      projectName: 'antigravity-session-compass',
      gitBranchHint: 'feat/ui-polish',
      firstPrompt: '/project-handoff 恢复。\n- 核心目标：完成本地桌面端 L3 真机交互验收\n- 验收标准：通过测试',
      userTurnCount: 1,
    },
    DEFAULT_RULES
  );
  assert.equal(compactRes.prefix, 'ASC');
  assert.equal(compactRes.title, '【ASC】完成本地桌面端 L3 真机交互验收');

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

test('normalizeFinalTitle enforces Naming DNA, strips unsafe PS chars, deduplicates prefix, and computes similarity', () => {
  assert.equal(visualWidth('ASC'), 3);
  assert.equal(visualWidth('👨‍👩‍👧‍👦'), 2);
  assert.equal(truncateVisualWidth('ab👨‍👩‍👧‍👦cd', 5), 'ab👨‍👩‍👧‍👦…');
  assert.equal(/\uFFFD/.test(truncateVisualWidth('测试🚀发布', 6)), false);
  assert.equal(truncateVisualWidth('【ASC】升级 v2.0.1 版本', 16), '【ASC】升级…');
  assert.equal(truncateVisualWidth('【ASC】发布 1-3K 电源', 15), '【ASC】发布…');
  assert.equal(truncateVisualWidth('【ASC】修复关于电池的说明', 22), '【ASC】修复关于电池…');

  assert.equal(hasCustomBracketPrefix('【编译环境】'), true);
  assert.equal(hasCustomBracketPrefixFromSynth('[ASC] 测试'), true);
  assert.equal(hasCustomBracketPrefix('[General] hi'), false);
  assert.equal(hasCustomBracketPrefix('【新会话】'), false);
  assert.equal(hasCustomBracketPrefix('【】正文'), false);
  assert.equal(hasCustomBracketPrefix('无前缀标题'), false);

  assert.equal(normalizeFinalTitle('【3KU · Dev_zy】实现 Boost 充电电流振荡？'), '【3KU】Boost 充电电流振荡');
  assert.equal(normalizeFinalTitle('【3KU】3KU板卡K版本检索配置'), '【3KU】板卡K版本检索配置');
  assert.equal(normalizeFinalTitle('【PCOS】PCOS v1.4.0 正式发布（编写 100%'), '【PCOS】v1.4.0 正式发布');
  assert.equal(normalizeFinalTitle('[feishu] 工作流拓展方向；'), '【feishu】工作流拓展方向');
  assert.equal(normalizeFinalTitle("【ASC】'test $var; echo|bad&ok`\\`"), '【ASC】test var echobadok');
  assert.equal(normalizeFinalTitle('【3KU】设计变更表'), '【3KU】设计变更表');

  assert.equal(sameBracketTag('【3KU】Boost 振荡', '【3ku】母线过压'), true);
  assert.equal(sameBracketTag('【3KU】Boost 振荡', '【BMS】RTO估算'), false);
  assert.ok(titleBigramSimilarity('【3KU】Boost 充电电流振荡', '【3KU】Boost充电电流振荡排查') > 0.75);
  assert.ok(titleBigramSimilarity('【3KU】Boost 充电电流振荡', '【3KU】德远LN反接检测电路') < 0.2);

  // Ticket entity denylist includes line ranges, IC packages, and doc IDs.
  assert.equal(isValidTicketEntity('PLAT002-123'), true);
  assert.equal(isValidTicketEntity('PROJ-142'), true);
  assert.equal(isValidTicketEntity('FE-42'), true);
  assert.equal(isValidTicketEntity('L783-853'), false);
  assert.equal(isValidTicketEntity('TO-247'), false);
  assert.equal(isValidTicketEntity('SOT-23'), false);
  assert.equal(isValidTicketEntity('SOD-323'), false);
  assert.equal(isValidTicketEntity('SOIC-8'), false);
  assert.equal(isValidTicketEntity('ETSSOP-14'), false);
  assert.equal(isValidTicketEntity('ADR-0001'), false);
  assert.equal(isValidTicketEntity('ECO-2026'), false);
  assert.equal(isValidTicketEntity('SLA-1'), false);
  assert.equal(isValidTicketEntity('PH-20261217'), false);
  assert.equal(isValidTicketEntity('UTF-8'), false);
  assert.equal(isValidTicketEntity('DEF-001'), false);
  assert.equal(isValidTicketEntity('PLAN-0001'), false);
});
