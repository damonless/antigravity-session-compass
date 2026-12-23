import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isHomologousTag,
  loadStaticPreferences,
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
