import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildStage2AContinuationReason,
  buildStage2Fallback,
  buildStage2Prompt,
  hasStage2Signal,
  parseAndValidateStage2Output,
} from '../../dist/ai/stage2-prompt.js';
import {
  DEFAULT_STAGE2_MODEL,
  refineSessionWithAgy,
  refineSessionsBatch,
  resolveDefaultSchemaPath,
  resolveWindowsExecutable,
} from '../../dist/ai/agy-refiner.js';

function createTempMockScript(code) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-ai-test-'));
  const scriptPath = path.join(dir, 'mock-agy.mjs');
  fs.writeFileSync(scriptPath, code, 'utf8');
  return { dir, scriptPath };
}

test('AC-02 (1/4): schema validation, CLI args, UTF-8 structured_output, prefix restore, and fenced response', async () => {
  const schemaPath = resolveDefaultSchemaPath();
  assert.equal(fs.existsSync(schemaPath), true);
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));
  assert.equal(schema.type, 'object');
  assert.equal(schema.additionalProperties, false);
  assert.deepEqual(schema.required, ['title', 'tags', 'outcomeSummary']);

  assert.equal(hasStage2Signal({ userTurnCount: 1, touchedFiles: ['a.ts'], entities: [] }), false);
  assert.equal(hasStage2Signal({ userTurnCount: 2, touchedFiles: ['a.ts'], entities: [] }), true);
  assert.equal(hasStage2Signal({ userTurnCount: 2, touchedFiles: [], entities: [], lastUserInput: '修复超时' }), false);
  assert.equal(hasStage2Signal({ userTurnCount: 3, touchedFiles: [], entities: [], lastUserInput: '你好' }), false);
  assert.equal(hasStage2Signal({ userTurnCount: 3, touchedFiles: [], entities: [], lastUserInput: '修复登录回调超时' }), true);

  const stage2aReason = buildStage2AContinuationReason({
    command: 'node "C:/plugin/scripts/apply-sync.mjs" --job j1 --data-dir "C:/data"',
    fallbackTitle: '【PayAPI · feat/oauth】修复 登录回调',
    prefix: 'PayAPI · feat/oauth',
    touchedFiles: ['src/auth.ts'],
    entities: ['PROJ-101'],
  });
  assert.ok(stage2aReason.includes('【PayAPI · feat/oauth】'));
  assert.ok(stage2aReason.includes("--stage 2 --title '<refined title>'"));
  assert.ok(stage2aReason.includes('--meta-b64'));

  const mock = createTempMockScript(`
import fs from 'node:fs';
const args = process.argv.slice(2);
const captureFile = process.env.MOCK_CAPTURE_FILE;
if (captureFile) {
  fs.writeFileSync(captureFile, JSON.stringify({
    args,
    internalRefine: process.env.COMPASS_INTERNAL_REFINE,
  }), 'utf8');
}
const mode = process.env.MOCK_MODE || 'structured';
if (mode === 'structured') {
  process.stdout.write(JSON.stringify({
    status: 'OK',
    structured_output: {
      title: '修复 OAuth 登录回调超时 PROJ-101',
      tags: ['OAuth', 'PROJ-101', 'oauth', '超时修复', 'auth', 'extra-ignored'],
      outcomeSummary: '修复登录回调幂等校验并补充超时单测。\\n'
    }
  }));
} else if (mode === 'fenced') {
  process.stdout.write(JSON.stringify({
    response: '\`\`\`json\\n{"title":"【PayAPI · feat/oauth】重构 令牌刷新","tags":["Token"],"outcomeSummary":"完成令牌刷新逻辑重构"}\\n\`\`\`'
  }));
}
`);

  try {
    const captureFile = path.join(mock.dir, 'capture.json');
    const res1 = await refineSessionWithAgy(
      {
        conversationId: 'conv-1',
        projectName: 'PayAPI',
        gitBranch: 'feat/oauth',
        firstPrompt: '排查登录回调超时问题',
        lastUserInput: '请补充 PROJ-101 幂等单测',
        userTurnCount: 2,
        touchedFiles: ['src/auth/oauth.ts'],
        entities: ['PROJ-101'],
      },
      {
        agyBin: process.execPath,
        agyArgsPrefix: [mock.scriptPath],
        env: { ...process.env, MOCK_CAPTURE_FILE: captureFile, MOCK_MODE: 'structured' },
      }
    );

    const captured = JSON.parse(fs.readFileSync(captureFile, 'utf8'));
    assert.equal(captured.internalRefine, '1');
    assert.ok(captured.args.includes('-p'));
    assert.ok(captured.args.includes('--output-format'));
    assert.ok(captured.args.includes('json'));
    assert.ok(captured.args.includes('--json-schema'));
    assert.ok(captured.args.includes(schemaPath));
    assert.ok(captured.args.includes('--disable-slash-commands'));
    assert.ok(captured.args.includes('--model'));
    assert.ok(captured.args.includes(DEFAULT_STAGE2_MODEL));

    assert.equal(res1.source, 'ai');
    assert.equal(res1.model, DEFAULT_STAGE2_MODEL);
    assert.equal(res1.title, '【PayAPI】修复 OAuth 登录回调超时 PROJ-101');
    assert.deepEqual(res1.tags, ['OAuth', 'PROJ-101', '超时修复', 'auth', 'extra-ignored']);
    assert.equal(res1.outcomeSummary, '修复登录回调幂等校验并补充超时单测。');

    const res2 = await refineSessionWithAgy(
      {
        conversationId: 'conv-2',
        projectName: 'PayAPI',
        gitBranch: 'feat/oauth',
        firstPrompt: '重构令牌刷新',
        userTurnCount: 2,
        touchedFiles: ['src/auth/token.ts'],
      },
      {
        agyBin: process.execPath,
        agyArgsPrefix: [mock.scriptPath],
        env: { ...process.env, MOCK_MODE: 'fenced' },
      }
    );
    assert.equal(res2.source, 'ai');
    assert.equal(res2.title, '【PayAPI · feat/oauth】重构 令牌刷新');
    assert.deepEqual(res2.tags, ['Token']);
    assert.equal(res2.outcomeSummary, '完成令牌刷新逻辑重构');
  } finally {
    fs.rmSync(mock.dir, { recursive: true, force: true });
  }
});

test('AC-02 (2/4): malformed JSON, schema violations, status ERROR, and non-zero exit fall back safely', async () => {
  assert.equal(parseAndValidateStage2Output('{not-json').ok, false);
  assert.equal(
    parseAndValidateStage2Output(JSON.stringify({ title: '【P】Test', tags: ['a'] })).ok,
    false
  );
  assert.equal(
    parseAndValidateStage2Output(JSON.stringify({ title: '【P】Test', tags: 'not-array', outcomeSummary: 'ok' })).ok,
    false
  );
  assert.equal(
    parseAndValidateStage2Output(
      JSON.stringify({ title: '【P】Test', tags: ['a'], outcomeSummary: 'ok', extra: 1 })
    ).ok,
    false
  );
  assert.equal(
    parseAndValidateStage2Output(JSON.stringify({ status: 'ERROR', error: 'rate_limit' })).ok,
    false
  );

  const mock = createTempMockScript(`
const mode = process.env.MOCK_MODE;
if (mode === 'malformed') {
  process.stdout.write('{broken');
} else if (mode === 'missing') {
  process.stdout.write(JSON.stringify({ structured_output: { title: '【P】Ok', tags: [] } }));
} else if (mode === 'nonarray') {
  process.stdout.write(JSON.stringify({ structured_output: { title: '【P】Ok', tags: 'bad', outcomeSummary: 'done' } }));
} else if (mode === 'extrakey') {
  process.stdout.write(JSON.stringify({ structured_output: { title: '【P】Ok', tags: ['a'], outcomeSummary: 'done', oops: true } }));
} else if (mode === 'status_err') {
  process.stdout.write(JSON.stringify({ status: 'ERROR', error: 'model_failed' }));
} else if (mode === 'nonzero') {
  process.stderr.write('boom');
  process.exit(2);
}
`);

  try {
    const baseInput = {
      conversationId: 'conv-err',
      projectName: 'Compass',
      gitBranch: 'feat/index-fix',
      firstPrompt: '修复索引同步超时',
      lastUserInput: '已修复索引同步',
      userTurnCount: 2,
      touchedFiles: ['src/index/store.ts'],
      entities: ['AC-02'],
    };

    for (const mode of ['malformed', 'missing', 'nonarray', 'extrakey', 'status_err', 'nonzero']) {
      const res = await refineSessionWithAgy(baseInput, {
        agyBin: process.execPath,
        agyArgsPrefix: [mock.scriptPath],
        env: { ...process.env, MOCK_MODE: mode },
      });
      assert.equal(res.source, 'fallback', `expected fallback for mode=${mode}`);
      assert.ok(res.fallbackReason && res.fallbackReason.length > 0);
      assert.ok(res.title.startsWith('【Compass】'));
      assert.ok(res.tags.includes('AC-02'));
      assert.ok(res.outcomeSummary.length > 0);
    }
  } finally {
    fs.rmSync(mock.dir, { recursive: true, force: true });
  }
});

test('AC-02 (3/4): timeout kills hanging process quickly and ENOENT binary resolves to fallback', async () => {
  const mock = createTempMockScript(`
setTimeout(() => {
  process.stdout.write(JSON.stringify({
    structured_output: { title: '【P】Late', tags: ['late'], outcomeSummary: 'late' }
  }));
}, 5000);
`);

  try {
    const input = {
      conversationId: 'conv-timeout',
      projectName: 'Compass',
      firstPrompt: '排查挂起问题',
      userTurnCount: 2,
      touchedFiles: ['src/ai/agy-refiner.ts'],
    };

    const t0 = Date.now();
    const timeoutRes = await refineSessionWithAgy(input, {
      agyBin: process.execPath,
      agyArgsPrefix: [mock.scriptPath],
      timeoutMs: 150,
    });
    const elapsed = Date.now() - t0;

    assert.equal(timeoutRes.source, 'fallback');
    assert.equal(timeoutRes.fallbackReason, 'timeout');
    assert.ok(elapsed < 1500, `expected timeout < 1500ms, got ${elapsed}ms`);

    const enoentRes = await refineSessionWithAgy(input, {
      agyBin: path.join(mock.dir, 'non-existent-agy-binary-xyz'),
    });
    assert.equal(enoentRes.source, 'fallback');
    assert.ok(enoentRes.fallbackReason?.startsWith('spawn_error:'));
  } finally {
    fs.rmSync(mock.dir, { recursive: true, force: true });
  }
});

test('AC-02 (4/4): refineSessionsBatch preserves input order across mixed ai and fallback results', async () => {
  const mock = createTempMockScript(`
const prompt = process.argv[process.argv.length - 1] || '';
if (prompt.includes('CASE_OK')) {
  process.stdout.write(JSON.stringify({
    structured_output: {
      title: '【Batch】CASE_OK 完成校验',
      tags: ['Batch', 'OK'],
      outcomeSummary: '第一条批量任务精修成功。'
    }
  }));
} else if (prompt.includes('CASE_BAD_JSON')) {
  process.stdout.write('not-json');
} else {
  process.stderr.write('exit failure');
  process.exit(1);
}
`);

  try {
    const inputs = [
      {
        conversationId: 'batch-1',
        projectName: 'Batch',
        firstPrompt: 'CASE_OK 实现批量精修',
        userTurnCount: 2,
        touchedFiles: ['src/ai/agy-refiner.ts'],
      },
      {
        conversationId: 'batch-2',
        projectName: 'Batch',
        firstPrompt: 'CASE_BAD_JSON 处理异常输出',
        userTurnCount: 2,
        touchedFiles: ['src/ai/stage2-prompt.ts'],
      },
      {
        conversationId: 'batch-3',
        projectName: 'Batch',
        firstPrompt: 'CASE_NONZERO 验证退出码兜底',
        userTurnCount: 2,
        touchedFiles: ['test/ai/stage2-refine.test.mjs'],
      },
    ];

    const results = await refineSessionsBatch(inputs, {
      agyBin: process.execPath,
      agyArgsPrefix: [mock.scriptPath],
      concurrency: 2,
    });

    assert.deepEqual(
      results.map((r) => r.conversationId),
      ['batch-1', 'batch-2', 'batch-3']
    );
    assert.deepEqual(
      results.map((r) => r.result.source),
      ['ai', 'fallback', 'fallback']
    );
    assert.equal(results[0].result.title, '【Batch】CASE_OK 完成校验');
  } finally {
    fs.rmSync(mock.dir, { recursive: true, force: true });
  }
});

test('P1-1: buildStage2Prompt includes rules/aliases + Chinese constraint, visual width cap, and Windows shim resolution', async () => {
  const input = {
    conversationId: 'conv-p1-1',
    projectName: 'Inverter-3KU',
    gitBranch: 'feat/mppt-3ku-fix',
    firstPrompt: '排查光伏MPPT追光震荡与采样漂移问题并补充超长边界测试用例确保不会出现截断乱码',
    lastUserInput: '已修复采样滤波与边界测试🚀✨',
    userTurnCount: 2,
    touchedFiles: ['src/mppt/tracker.c'],
    entities: ['INV-309'],
  };
  const customRules = {
    version: 2,
    defaultFormat: '【{project} · {branch}】{topic}',
    preserveExistingTag: true,
    includeGitBranch: true,
    projectAliases: { 'Inverter-3KU': '3KU', 'session-compass': 'Compass' },
    multiRepoRules: [
      { id: 'r1', displayName: 'INV-3KU', modelMatchers: ['3ku'], branchRegexes: ['3ku'] },
    ],
  };

  const fallback = buildStage2Fallback(input, customRules);
  assert.ok(fallback.title.startsWith('【INV-3KU · feat/mppt-3ku…】'), `Unexpected fallback title: ${fallback.title}`);
  assert.ok(fallback.title.includes('INV-309'));

  const prompt = buildStage2Prompt(input, fallback, customRules);
  assert.ok(prompt.includes('DefaultFormat: 【{project} · {branch}】{topic}'));
  assert.ok(prompt.includes('IncludeGitBranch: true'));
  assert.ok(prompt.includes('AliasesHint:'));
  assert.ok(prompt.includes('Inverter-3KU=>3KU'));
  assert.ok(prompt.includes('INV-3KU[3ku]'));
  assert.ok(prompt.includes('write concise Chinese topic/outcome'));
  assert.ok(prompt.includes('visual width <= 48'));

  // Emoji & CJK visual width capping without splitting surrogate pairs
  const emojiRes = parseAndValidateStage2Output(
    JSON.stringify({
      title: '修复采样滤波与边界测试确保超长文本不截断乱码🚀✨🔥',
      tags: ['mppt'],
      outcomeSummary: '修复 MPPT 采样滤波。',
    }),
    '【3KU】'
  );
  assert.equal(emojiRes.ok, true);
  if (emojiRes.ok) {
    assert.ok(emojiRes.data.title.startsWith('【3KU】'));
    assert.ok(!emojiRes.data.title.includes('\uFFFD'));
  }

  // resolveWindowsExecutable (.exe vs .cmd priority + non-win32 passthrough)
  const shimDir = fs.mkdtempSync(path.join(os.tmpdir(), 'compass-win-bin-'));
  try {
    const dirA = path.join(shimDir, 'a');
    const dirB = path.join(shimDir, 'b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    fs.writeFileSync(path.join(dirA, 'mycli.cmd'), '@echo off\r\n', 'utf8');
    fs.writeFileSync(path.join(dirB, 'mycli.exe'), '', 'utf8');
    fs.writeFileSync(path.join(dirB, 'onlyexe.exe'), '', 'utf8');

    const envWin = { PATH: `${dirA}${path.delimiter}${dirB}`, ComSpec: 'C:\\Windows\\System32\\cmd.exe' };
    const cmdFirst = resolveWindowsExecutable('mycli', envWin, 'win32');
    assert.equal(cmdFirst.command, 'C:\\Windows\\System32\\cmd.exe');
    assert.deepEqual(cmdFirst.prefixArgs, ['/d', '/s', '/c', path.join(dirA, 'mycli.cmd')]);

    const exeMatch = resolveWindowsExecutable('onlyexe', envWin, 'win32');
    assert.equal(exeMatch.command, path.join(dirB, 'onlyexe.exe'));
    assert.deepEqual(exeMatch.prefixArgs, []);

    const directExe = resolveWindowsExecutable('C:\\tools\\agy.exe', envWin, 'win32');
    assert.deepEqual(directExe, { command: 'C:\\tools\\agy.exe', prefixArgs: [] });

    const linuxRes = resolveWindowsExecutable('mycli', envWin, 'linux');
    assert.deepEqual(linuxRes, { command: 'mycli', prefixArgs: [] });

    if (process.platform === 'win32') {
      const cmdDir = path.join(shimDir, 'live-cmd');
      fs.mkdirSync(cmdDir, { recursive: true });
      const targetJs = path.join(cmdDir, 'echo-agy.mjs');
      fs.writeFileSync(
        targetJs,
        'process.stdout.write(JSON.stringify({structured_output:{title:"【3KU】验证 cmd 包装",tags:["win32"],outcomeSummary:"通过 cmd 包装成功执行。"}}));',
        'utf8'
      );
      fs.writeFileSync(
        path.join(cmdDir, 'agyshim.cmd'),
        `@echo off\r\n"${process.execPath}" "${targetJs}"\r\n`,
        'utf8'
      );
      const shimRes = await refineSessionWithAgy(input, {
        agyBin: 'agyshim',
        env: { ...process.env, PATH: `${cmdDir};${process.env.PATH ?? ''}` },
        rules: customRules,
      });
      assert.equal(shimRes.source, 'ai');
      assert.equal(shimRes.title, '【3KU】验证 cmd 包装');
    }
  } finally {
    fs.rmSync(shimDir, { recursive: true, force: true });
  }
});
