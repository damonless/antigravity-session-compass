import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  computeBlacklistedTags,
  computeRecencyBonus,
  computeWorkspaceTagJaccard,
  extractCueTokens,
  isHomologousTag,
  loadStaticPreferences,
  makeStableTagWeightKey,
  resolvePrefixRouting,
  setWorkspaceTagAlias,
  validateExemplar,
} from '../../dist/rules/preference-learner.js';

function makeExemplar(id, projectName, tag, body, opts = {}) {
  return {
    conversationId: id,
    projectName,
    gitBranch: opts.gitBranch ?? null,
    tag,
    body,
    oldAutoTitle: opts.oldAutoTitle ?? null,
    cueTokens: opts.cueTokens ?? [],
    source: opts.source ?? 'bootstrap',
    updatedAt: opts.updatedAt ?? '2026-12-22T00:00:00Z',
  };
}

test('validateExemplar applies all 5 anti-poisoning gates', () => {
  assert.deepEqual(validateExemplar('【3KU】Boost 充电电流振荡', 'PV给电池充电空载电流掉落'), {
    tag: '3KU',
    body: 'Boost 充电电流振荡',
  });
  assert.equal(validateExemplar('【General】测试'), null);
  assert.equal(validateExemplar('【Inverter(archiv…】9999故障'), null);
  assert.equal(validateExemplar('【3KU · Dev】母线过压'), null);
  assert.equal(validateExemplar('【3KU】/ceo-team-orchestrator 请查看@你的会话了…'), null);
  assert.equal(validateExemplar('【ASC】实现 目前项目开发进度如何？'), null);
  assert.equal(validateExemplar('【编译环境】'), null);
  assert.equal(validateExemplar('【scratch】上下文整理'), null);
  assert.equal(validateExemplar('【通用】临时脚本记录'), null);
  assert.equal(validateExemplar('【PCOS】排查 上下文问题'), null);
  assert.equal(validateExemplar('【scratch】排查 上下文问题'), null);
  assert.equal(validateExemplar('【3KU】12345'), null);
  assert.equal(
    validateExemplar('【PCO】查看github上一个叫Hindsight的项目', '查看github上一个叫Hindsight的项目，与PCOS做个对比'),
    null
  );
});

test('isHomologousTag and resolvePrefixRouting keep PCOS locked while routing Inverter(archive) dynamically', () => {
  assert.equal(isHomologousTag('Personal Cognitive OS', 'PCOS'), true);
  assert.equal(isHomologousTag('feishu-agy-copilot', 'feishu'), true);
  assert.equal(isHomologousTag('antigravity-session-compass', 'ASC'), true);
  assert.equal(isHomologousTag('3KU', '3KU_BOOT'), true);
  assert.equal(isHomologousTag('Inverter(archive)', 'UPS 1-3K'), false);

  const exemplars = [
    makeExemplar('1', 'Personal Cognitive OS', 'PCOS', '推广计划'),
    makeExemplar('2', 'Personal Cognitive OS', 'PCOS', 'palace重构'),
    makeExemplar('2b', 'Personal Cognitive OS', 'PCO', 'PLAN-0006', { oldAutoTitle: '【PCO】PLAN-0006 Wave B2', source: 'human_edit' }),
    makeExemplar('3', 'feishu-agy-copilot', 'feishu', '工作流拓展方向'),
    makeExemplar('4', 'antigravity-session-compass', 'ASC', '项目进度'),
    makeExemplar('5', '3KU', '3KU', 'Boost 充电电流振荡', { cueTokens: ['Boost', '3KU', '充电'] }),
    makeExemplar('6', '3KU', '3KU', '德远LN反接检测电路', { cueTokens: ['德远', 'LN'] }),
    makeExemplar('7', '3KU', '3KU_BOOT', '老Boot新App', { cueTokens: ['Boot', 'App'] }),
    makeExemplar('8', 'Inverter(archive)', 'UPS 1-3K', 'YLCK-EOD点放宽', { gitBranch: 'Customization_1KLI24V_CXQD', cueTokens: ['YLCK', 'CXQD', '1KLI24V'] }),
    makeExemplar('9', null, 'UPS 1-3K', 'CXQD锂电review2', { cueTokens: ['CXQD', '锂电'] }),
    makeExemplar('10', null, 'UPS 6-10K', '直流分量与励磁大电流', { cueTokens: ['10K', '励磁'] }),
    makeExemplar('11', null, 'BMS', '10K PYL解析容量', { cueTokens: ['PYL', 'BMS'] }),
    makeExemplar('12', null, 'BMS', 'RTO时间估算功能', { cueTokens: ['RTO', 'Slave'] }),
  ];

  // Even when PCOS prompt mentions "3KU板卡检索", Tier 1 workspace stays locked to PCOS.
  const pcosRouting = resolvePrefixRouting(
    { projectName: 'Personal Cognitive OS', promptText: '3KU板卡检索' },
    exemplars
  );
  assert.equal(pcosRouting.mode, 'locked');
  assert.equal(pcosRouting.primaryTag, 'PCOS');
  assert.equal(pcosRouting.source, 'workspace_locked');

  const feishuRouting = resolvePrefixRouting(
    { projectName: 'feishu-agy-copilot', promptText: '快速查飞书skill' },
    exemplars
  );
  assert.equal(feishuRouting.mode, 'locked');
  assert.equal(feishuRouting.primaryTag, 'feishu');

  // Inverter(archive) must NOT lock to UPS 1-3K; it routes dynamically across hardware tags.
  const ups13k = resolvePrefixRouting(
    { projectName: 'Inverter(archive)', gitBranch: 'Customization_1KLI24V_CXQD_Test', promptText: 'EOD阈值调整' },
    exemplars
  );
  assert.equal(ups13k.primaryTag, 'UPS 1-3K');
  assert.equal(ups13k.candidateTags.includes('PCOS'), false);
  assert.equal(ups13k.candidateTags.includes('PCO'), false);

  const bmsRouting = resolvePrefixRouting(
    { projectName: 'Inverter(archive)', promptText: 'PYL 协议 Slave Mode 容量解析' },
    exemplars
  );
  assert.equal(bmsRouting.primaryTag, 'BMS');

  const bootRouting = resolvePrefixRouting(
    { projectName: '3KU', promptText: '老Boot引导新App升级' },
    exemplars
  );
  assert.ok(bootRouting.candidateTags.includes('3KU'));
  assert.ok(bootRouting.candidateTags.includes('3KU_BOOT'));
});

test('static preferences.json overrides learned routing with highest priority', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-prefs-'));
  const prefsPath = path.join(tmpDir, 'preferences.json');
  try {
    setWorkspaceTagAlias(prefsPath, 'custom-repo', 'CR');
    const prefs = loadStaticPreferences(prefsPath);
    assert.equal(prefs.workspaceTags['custom-repo'], 'CR');

    const routing = resolvePrefixRouting(
      { projectName: 'custom-repo', promptText: 'test' },
      [makeExemplar('1', 'custom-repo', 'OLD', '旧标题')],
      prefs
    );
    assert.equal(routing.mode, 'locked');
    assert.equal(routing.primaryTag, 'CR');
    assert.equal(routing.source, 'static_pref');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('computeWorkspaceTagJaccard and sibling routing match UPS 1-3K without cross-linking 3KU or BMS', () => {
  assert.equal(computeWorkspaceTagJaccard('1-3k-ups-hv', 'UPS 1-3K'), 1);
  assert.equal(computeWorkspaceTagJaccard('1-3k-ups-hv', '3KU'), 0);
  assert.equal(computeWorkspaceTagJaccard('6-10k-ups-hv-single', 'UPS 6-10K'), 1);
  assert.equal(computeWorkspaceTagJaccard('3KU_BOOT', '3KU_BOOT'), 1);
  assert.equal(computeWorkspaceTagJaccard('3KU_BOOT', '3KU'), 0.5);
  assert.ok(computeWorkspaceTagJaccard('BMS_Protocol_Simulator', 'BMS') < 0.6);
  assert.equal(computeWorkspaceTagJaccard('feishu-agy-copilot', 'feishu'), 1);

  const exemplars = [
    makeExemplar('1', '3KU', '3KU', 'Boost 充电电流振荡', { cueTokens: ['Boost', '3KU'] }),
    makeExemplar('2', '3KU', '3KU', '母线过压保护', { cueTokens: ['母线', '过压'] }),
    makeExemplar('3', 'Inverter(archive)', 'UPS 1-3K', 'YLCK-EOD点放宽', { cueTokens: ['YLCK', 'EOD'] }),
    makeExemplar('4', 'Inverter(archive)', 'UPS 6-10K', '直流分量控制', { cueTokens: ['直流'] }),
    makeExemplar('5', null, 'BMS', 'PYL协议解析', { cueTokens: ['PYL'] }),
    makeExemplar('6', 'feishu-bot', 'feishu', '工作流插件', { cueTokens: ['工作流'] }),
  ];

  const ups13kRoute = resolvePrefixRouting(
    { projectName: '1-3k-ups-hv', promptText: '参数核对' },
    exemplars
  );
  assert.equal(ups13kRoute.primaryTag, 'UPS 1-3K');
  assert.equal(ups13kRoute.mode, 'locked');
  assert.equal(ups13kRoute.source, 'cue_routed');
  assert.equal(ups13kRoute.candidateTags.includes('3KU'), false);

  const bmsSimRoute = resolvePrefixRouting(
    { projectName: 'BMS_Protocol_Simulator', promptText: '协议仿真工具脚手架' },
    exemplars
  );
  assert.notEqual(bmsSimRoute.primaryTag, 'BMS');
  assert.equal(bmsSimRoute.mode, 'choose');

  const feishuRoute = resolvePrefixRouting(
    { projectName: 'feishu-agy-copilot', promptText: '查消息命令' },
    exemplars
  );
  assert.equal(feishuRoute.primaryTag, 'feishu');
  assert.equal(feishuRoute.mode, 'locked');

  const lineageBrandNew = resolvePrefixRouting(
    { projectName: 'brand-new-lab', lineageTag: 'UPS 1-3K', promptText: '1k 充电阈值确认' },
    exemplars
  );
  assert.equal(lineageBrandNew.primaryTag, 'UPS 1-3K');
  assert.equal(lineageBrandNew.mode, 'choose');
  assert.equal(lineageBrandNew.source, 'cue_routed');
});

test('scratch routes software cues, falls back to 通用 without cues, and ignores dirty neutral exemplars', () => {
  const exemplars = [
    makeExemplar('s1', 'scratch', 'scratch', '历史脏样本', { source: 'human_edit' }),
    makeExemplar('s2', 'scratch', '通用', '旧通用样本', { source: 'human_edit' }),
    makeExemplar('p1', 'Personal Cognitive OS', 'PCOS', 'palace索引优化', { cueTokens: ['palace', 'PCOS'] }),
    makeExemplar('p2', 'Personal Cognitive OS', 'PCOS', '规则检索更新', { cueTokens: ['检索', 'PCOS'] }),
    makeExemplar('a1', 'antigravity-session-compass', 'ASC', '命名规则重构', { cueTokens: ['ASC', '命名'] }),
  ];

  const neutralFallback = resolvePrefixRouting(
    { projectName: 'scratch', promptText: '帮我写一个时间戳转换脚本' },
    exemplars
  );
  assert.equal(neutralFallback.mode, 'choose');
  assert.equal(neutralFallback.primaryTag, '通用');
  assert.equal(neutralFallback.source, 'fallback');
  assert.equal(neutralFallback.exemplars.some((e) => e.tag === 'scratch' || e.tag === '通用'), false);

  const softwareHit = resolvePrefixRouting(
    { projectName: 'scratch', promptText: '排查 PCOS palace 检索延迟' },
    exemplars
  );
  assert.equal(softwareHit.primaryTag, 'PCOS');
  assert.equal(softwareHit.source, 'cue_routed');

  const lineageHit = resolvePrefixRouting(
    { projectName: 'scratch', lineageTag: 'ASC', promptText: '继续整理' },
    exemplars
  );
  assert.equal(lineageHit.primaryTag, 'ASC');
  assert.equal(lineageHit.source, 'cue_routed');
});

test('computeBlacklistedTags blocks PCO after >=2 rejections while preserving actively chosen multi-product tags', () => {
  const exemplars = [
    makeExemplar('1', 'Personal Cognitive OS', 'PCOS', 'PLAN-0008规则', { updatedAt: '2026-12-20T00:00:00Z' }),
    makeExemplar('2', 'Personal Cognitive OS', 'PCO', 'PLAN-0005遗留', {
      oldAutoTitle: '【PCO】PLAN-0005遗留',
      source: 'human_edit',
      updatedAt: '2026-12-26T00:00:00Z',
    }),
    makeExemplar('3', 'Personal Cognitive OS', 'PCOS', 'PLAN-0006修正', {
      oldAutoTitle: '【PCO】PLAN-0006草稿',
      source: 'human_edit',
      updatedAt: '2026-12-25T00:00:00Z',
    }),
    makeExemplar('4', 'Personal Cognitive OS', 'PCOS', 'PLAN-0007修正', {
      oldAutoTitle: '【PCO】PLAN-0007草稿',
      source: 'human_edit',
      updatedAt: '2026-12-26T00:00:00Z',
    }),
    // Multi-product tag rejected twice, but also actively chosen once -> must NOT be blacklisted.
    makeExemplar('5', 'Inverter(archive)', 'UPS 1-3K', 'EOD点放宽', {
      oldAutoTitle: '【UPS 6-10K】EOD点放宽',
      source: 'human_edit',
    }),
    makeExemplar('6', 'Inverter(archive)', 'BMS', 'PYL容量解析', {
      oldAutoTitle: '【UPS 1-3K】PYL容量解析',
      source: 'human_edit',
    }),
    makeExemplar('7', 'Inverter(archive)', 'BMS', 'RTO估算修正', {
      oldAutoTitle: '【UPS 1-3K】RTO估算修正',
      source: 'human_edit',
    }),
  ];

  const blacklisted = computeBlacklistedTags(exemplars);
  assert.equal(blacklisted.has('pco'), true);
  assert.equal(blacklisted.has('ups 1-3k'), false);

  const routing = resolvePrefixRouting(
    { projectName: 'Personal Cognitive OS', promptText: 'PLAN-0009 检查' },
    exemplars,
    undefined,
    { nowMs: Date.parse('2026-12-27T00:00:00Z') }
  );
  assert.equal(routing.primaryTag, 'PCOS');
  assert.equal(routing.exemplars.some((e) => e.tag.toLowerCase() === 'pco'), false);
  assert.equal(routing.exemplars.some((e) => e.body.includes('PLAN-0005')), false);
});

test('extractCueTokens denoises line numbers, hashes, paths, enforces 12+12 quotas, and boosts body text', () => {
  const tokens = extractCueTokens(
    'http://example.com C:\\Users\\Administrator\\Desktop\\Projects\\demo\\app.ts L518 L3444 L783-853 R12 C104 deadbeef 0123456789abcdef commit origin scratch antigravity gemini brain 1-3k 6-10k 能量流逻辑是什么 PROJ-101 BILL-644',
    { boostText: 'PLAN-0009 母线过压' }
  );
  const lower = tokens.map((t) => t.toLowerCase());
  assert.equal(lower[0], 'plan');
  assert.equal(lower.includes('l518'), false);
  assert.equal(lower.includes('l3444'), false);
  assert.equal(lower.includes('l783-853'), false);
  assert.equal(lower.includes('r12'), false);
  assert.equal(lower.includes('c104'), false);
  assert.equal(lower.includes('deadbeef'), false);
  assert.equal(lower.includes('administrator'), false);
  assert.equal(lower.includes('commit'), false);
  assert.equal(lower.includes('origin'), false);
  assert.equal(lower.includes('scratch'), false);
  assert.equal(lower.includes('1-3k'), true);
  assert.equal(lower.includes('6-10k'), true);
  assert.equal(tokens.includes('能量流'), true);
  assert.equal(tokens.includes('能量流逻'), false);

  const manyAscii = Array.from({ length: 20 }, (_, i) => `tok${String.fromCharCode(97 + (i % 26))}x${i}`).join(' ');
  const manyCjk = '母线 过压 电流 振荡 保护 阈值 充电 放电 采样 滤波 协议 帧率 校准 补偿 温度 散热'.split(' ').join('的');
  const quotaTokens = extractCueTokens(`${manyAscii} ${manyCjk}`);
  const asciiCount = quotaTokens.filter((t) => /^[A-Za-z0-9]/.test(t)).length;
  const cjkCount = quotaTokens.filter((t) => /[\u4e00-\u9fff]/.test(t)).length;
  assert.equal(asciiCount, 12);
  assert.equal(cjkCount, 12);
  assert.equal(quotaTokens.length, 24);
});

test('stableTagWeights allows 0.25x consensus for homologous tags only and computeRecencyBonus decays smoothly', () => {
  const weights = new Map([
    [makeStableTagWeightKey('1-3k-ups-hv', '13UH'), 20],
    [makeStableTagWeightKey('sample-app', 'SA'), 16],
  ]);

  const unbacked = resolvePrefixRouting(
    { projectName: '1-3k-ups-hv', promptText: '初始化' },
    [],
    undefined,
    { stableTagWeights: weights }
  );
  assert.notEqual(unbacked.source, 'workspace_locked');

  const backed = resolvePrefixRouting(
    { projectName: 'sample-app', promptText: '功能迭代' },
    [],
    undefined,
    { stableTagWeights: weights }
  );
  assert.equal(backed.source, 'workspace_locked');
  assert.equal(backed.primaryTag, 'SA');
  assert.equal(backed.mode, 'locked');

  const now = Date.parse('2026-12-27T00:00:00Z');
  assert.ok(computeRecencyBonus('2026-12-27T00:00:00Z', now) > 1.49);
  assert.ok(Math.abs(computeRecencyBonus('2026-11-12T00:00:00Z', now) - 1.5 * Math.exp(-1)) < 0.01);
  assert.equal(computeRecencyBonus('invalid-date', now), 0);
});

test('locks 1-3k-ups-hv to UPS 1-3KH via Jaccard homology and prioritizes local workspace edits over global counts', () => {
  const pool = [
    ...Array.from({ length: 12 }, (_, i) => ({
      conversationId: `g-${i}`,
      projectName: '3KU',
      gitBranch: 'main',
      tag: '3KU',
      body: `模块状态检查${i}`,
      oldAutoTitle: null,
      cueTokens: [],
      source: 'human_edit',
      updatedAt: '2026-12-20T00:00:00Z',
    })),
    {
      conversationId: 'hv-1',
      projectName: '1-3k-ups-hv',
      gitBranch: 'main',
      tag: 'UPS 1-3KH',
      body: 'DCDC超应力分析',
      oldAutoTitle: '【13UH】DCDC超应力分析',
      cueTokens: ['DCDC'],
      source: 'human_edit',
      updatedAt: '2026-12-26T00:00:00Z',
    },
    {
      conversationId: 'hv-2',
      projectName: '1-3k-ups-hv',
      gitBranch: 'main',
      tag: 'UPS 1-3KH',
      body: '高压点变更审查',
      oldAutoTitle: null,
      cueTokens: ['高压点'],
      source: 'human_edit',
      updatedAt: '2026-12-26T01:00:00Z',
    },
    {
      conversationId: 'custom-1',
      projectName: 'orbit-engine',
      gitBranch: 'main',
      tag: '飞轮',
      body: '姿态控制环路',
      oldAutoTitle: '【OE】姿态控制环路',
      cueTokens: ['姿态'],
      source: 'human_edit',
      updatedAt: '2026-12-26T02:00:00Z',
    },
  ];

  const hvRoute = resolvePrefixRouting({ projectName: '1-3k-ups-hv', promptText: '' }, pool);
  assert.equal(hvRoute.mode, 'locked');
  assert.equal(hvRoute.primaryTag, 'UPS 1-3KH');

  const customRoute = resolvePrefixRouting({ projectName: 'orbit-engine', promptText: '' }, pool);
  assert.equal(customRoute.primaryTag, '飞轮');

  // Bootstrap positive exemplars protect mature tags from being auto-blacklisted after 2 misroutes.
  const bootstrapProtected = computeBlacklistedTags([
    {
      conversationId: 'b-1',
      projectName: 'multi-box',
      gitBranch: 'main',
      tag: 'CoreNet',
      body: '链路心跳超时',
      oldAutoTitle: null,
      cueTokens: [],
      source: 'bootstrap',
      updatedAt: '2026-12-20T00:00:00Z',
    },
    {
      conversationId: 'r-1',
      projectName: 'multi-box',
      gitBranch: 'main',
      tag: 'Storage',
      body: '刷盘延迟定位',
      oldAutoTitle: '【CoreNet】刷盘延迟定位',
      cueTokens: [],
      source: 'human_edit',
      updatedAt: '2026-12-25T00:00:00Z',
    },
    {
      conversationId: 'r-2',
      projectName: 'multi-box',
      gitBranch: 'main',
      tag: 'Storage',
      body: '写放大优化',
      oldAutoTitle: '【CoreNet】写放大优化',
      cueTokens: [],
      source: 'human_edit',
      updatedAt: '2026-12-26T00:00:00Z',
    },
  ]);
  assert.equal(bootstrapProtected.has('corenet'), false);
});
