import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CompassStore } from '../../dist/index/store.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SERVER_ENTRY = path.join(REPO_ROOT, 'dist', 'mcp', 'server.js');
const REAL_APP_HTML = path.join(REPO_ROOT, 'dist', 'ui', 'app.html');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function resolveAppHtmlFixture(tempRoot) {
  if (fs.existsSync(REAL_APP_HTML)) {
    return REAL_APP_HTML;
  }
  const fallback = path.join(tempRoot, 'app.html');
  fs.writeFileSync(fallback, '<!doctype html><html><body><main id="app">Compass</main></body></html>\n', 'utf8');
  return fallback;
}

async function connectClient({ dataDir, appHtmlPath, legacyRulesPath, extraEnv = {} }) {
  const env = {
    ...process.env,
    COMPASS_APP_HTML: appHtmlPath,
    COMPASS_AGY_BIN: path.join(dataDir, 'nonexistent-agy-bin'),
    ...extraEnv,
  };
  const args = [
    '--no-warnings',
    SERVER_ENTRY,
    '--plugin-root',
    REPO_ROOT,
    '--data-dir',
    dataDir,
  ];
  if (legacyRulesPath) {
    args.push('--legacy-rules', legacyRulesPath);
  }
  const transport = new StdioClientTransport({
    command: process.execPath,
    args,
    env,
    stderr: 'pipe',
  });
  const client = new Client({ name: 'compass-test-client', version: '0.1.0' });
  await client.connect(transport);
  return { client, transport };
}

function parseToolPayload(result) {
  assert.ok(!result.isError, `Unexpected tool error: ${JSON.stringify(result)}`);
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  return JSON.parse(result.content[0].text);
}

test('MCP Group 1 & 2: handshake, entrypoints, visibility, resource MIME/size, and empty bootstrap', async () => {
  const tempRoot = makeTempDir('compass-mcp-g12-');
  const dataDir = path.join(tempRoot, 'data');
  const appHtmlPath = resolveAppHtmlFixture(tempRoot);
  const { client, transport } = await connectClient({ dataDir, appHtmlPath });

  try {
    const { tools } = await client.listTools();
    const openTool = tools.find((t) => t.name === 'compass_open');
    assert.ok(openTool, 'compass_open must be registered');
    assert.equal(openTool._meta?.ui?.resourceUri, 'ui://compass/app.html');
    assert.equal(openTool._meta?.['ui/resourceUri'], 'ui://compass/app.html');
    assert.deepEqual(openTool._meta?.ui?.visibility, ['model', 'app']);
    const entrypoints = openTool._meta?.['com.google.antigravity/ui']?.entrypoints;
    assert.equal(entrypoints?.length, 2);
    assert.deepEqual(entrypoints[0], { type: 'aux_pane', title: 'Session Compass', hideFloatingComposer: true });
    assert.deepEqual(entrypoints[1], { type: 'global', title: 'Session Compass' });

    const appOnlyNames = [
      'compass_get_state',
      'compass_search_sessions',
      'compass_save_local_meta',
      'compass_queue_sync',
      'compass_save_rules',
      'compass_import_rules',
      'compass_sandbox_preview',
      'compass_ai_polish_batch',
    ];
    for (const name of appOnlyNames) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, `Missing app-only tool ${name}`);
      assert.deepEqual(tool._meta?.ui?.visibility, ['app']);
    }

    const { resources } = await client.listResources();
    const uiRes = resources.find((r) => r.uri === 'ui://compass/app.html');
    assert.ok(uiRes, 'ui://compass/app.html resource must be listed');
    assert.equal(uiRes.mimeType, 'text/html;profile=mcp-app');
    assert.equal(uiRes._meta?.ui?.prefersBorder, false);

    const readRes = await client.readResource({ uri: 'ui://compass/app.html' });
    assert.equal(readRes.contents.length, 1);
    assert.equal(readRes.contents[0].mimeType, 'text/html;profile=mcp-app');
    const htmlBytes = Buffer.byteLength(readRes.contents[0].text ?? '', 'utf8');
    assert.ok(htmlBytes > 0 && htmlBytes < 1024 * 1024, `Unexpected HTML byte size: ${htmlBytes}`);

    const openRes = await client.callTool({ name: 'compass_open', arguments: {} });
    const state = parseToolPayload(openRes);
    assert.equal(state.ok, true);
    assert.deepEqual(state.sessions, []);
    assert.deepEqual(state.projects, []);
    assert.equal(state.rules.version, 2);
    assert.ok(state.syncCommands.drainCommand.includes('--drain --data-dir'));
    assert.ok(state.syncCommands.refreshCommand.includes('--refresh-only --data-dir'));
    assert.ok(!state.syncCommands.drainCommand.includes('\\'));
  } finally {
    await client.close();
    await transport.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MCP Group 3 (AC-14): save_local_meta and save_rules persist across full server restart', async () => {
  const tempRoot = makeTempDir('compass-mcp-g3-');
  const dataDir = path.join(tempRoot, 'data');
  const appHtmlPath = resolveAppHtmlFixture(tempRoot);

  let conn = await connectClient({ dataDir, appHtmlPath });
  try {
    const metaPayload = parseToolPayload(
      await conn.client.callTool({
        name: 'compass_save_local_meta',
        arguments: {
          conversationId: 'conv-persist-1',
          outcomeSummary: '已完成 MCP 持久化验证',
          userNote: '保留此会话用于回归基线',
          locked: true,
          tags: ['mcp', 'baseline'],
        },
      })
    );
    assert.equal(metaPayload.ok, true);
    assert.equal(metaPayload.session.locked, true);

    const customRules = {
      version: 2,
      defaultFormat: '[{project}] {topic}',
      preserveExistingTag: false,
      includeGitBranch: true,
      projectAliases: { 'antigravity-session-compass': 'Compass' },
      multiRepoRules: [
        {
          id: 'inverter-3ku',
          displayName: 'Inverter-3KU',
          modelMatchers: ['3ku'],
          branchRegexes: ['feat/[a-z0-9-]+'],
        },
      ],
    };
    const rulesPayload = parseToolPayload(
      await conn.client.callTool({
        name: 'compass_save_rules',
        arguments: { rulesJson: JSON.stringify(customRules) },
      })
    );
    assert.equal(rulesPayload.ok, true);
    assert.equal(rulesPayload.rules.defaultFormat, '[{project}] {topic}');
  } finally {
    await conn.client.close();
    await conn.transport.close();
  }

  conn = await connectClient({ dataDir, appHtmlPath });
  try {
    const state = parseToolPayload(await conn.client.callTool({ name: 'compass_get_state', arguments: {} }));
    assert.equal(state.ok, true);
    assert.equal(state.sessions.length, 1);
    assert.equal(state.sessions[0].conversationId, 'conv-persist-1');
    assert.equal(state.sessions[0].outcomeSummary, '已完成 MCP 持久化验证');
    assert.equal(state.sessions[0].userNote, '保留此会话用于回归基线');
    assert.equal(state.sessions[0].locked, true);
    assert.deepEqual(state.sessions[0].tags, ['mcp', 'baseline']);
    assert.equal(state.rules.defaultFormat, '[{project}] {topic}');
    assert.equal(state.rules.projectAliases['antigravity-session-compass'], 'Compass');
    assert.equal(state.rules.multiRepoRules.length, 1);
  } finally {
    await conn.client.close();
    await conn.transport.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MCP Group 4 (AC-12): cross-field FTS5 and 2-char CJK search under 50 ms', async () => {
  const tempRoot = makeTempDir('compass-mcp-g4-');
  const dataDir = path.join(tempRoot, 'data');
  const appHtmlPath = resolveAppHtmlFixture(tempRoot);

  const store = new CompassStore(path.join(dataDir, 'index.db'));
  try {
    store.upsertSession({
      conversationId: 'cid-fts-1',
      projectId: 'proj-pay',
      projectName: 'payments-api',
      gitBranch: 'feat/refund-idempotency',
      liveTitle: '【payments-api · feat/refund-idempotency】修复 回调超时',
      tags: ['refund', 'timeout'],
      touchedFiles: ['src/refund/callback.ts'],
      entities: ['PROJ-142'],
      outcomeSummary: '增加幂等键校验并缩短超时时间',
      firstPrompt: '排查退款回调超时问题',
      updatedAt: '2026-12-16T10:00:00Z',
    });
    store.upsertSession({
      conversationId: 'cid-fts-arch',
      projectId: 'proj-web',
      projectName: 'web-ui',
      gitBranch: 'fix/layout',
      liveTitle: '【web-ui】修复 布局抖动',
      archived: true,
      outcomeSummary: '已归档样式修复',
      updatedAt: '2026-12-16T09:00:00Z',
    });
  } finally {
    store.close();
  }

  const { client, transport } = await connectClient({ dataDir, appHtmlPath });
  try {
    const crossField = parseToolPayload(
      await client.callTool({
        name: 'compass_search_sessions',
        arguments: { query: 'callback.ts PROJ-142' },
      })
    );
    assert.equal(crossField.ok, true);
    assert.equal(crossField.sessions.length, 1);
    assert.equal(crossField.sessions[0].conversationId, 'cid-fts-1');
    assert.ok(crossField.elapsedMs < 50, `Expected < 50 ms, got ${crossField.elapsedMs}`);

    const cjkSearch = parseToolPayload(
      await client.callTool({
        name: 'compass_search_sessions',
        arguments: { query: '幂等' },
      })
    );
    assert.equal(cjkSearch.ok, true);
    assert.equal(cjkSearch.sessions.length, 1);
    assert.equal(cjkSearch.sessions[0].conversationId, 'cid-fts-1');
    assert.ok(cjkSearch.elapsedMs < 50, `Expected < 50 ms, got ${cjkSearch.elapsedMs}`);

    const archivedSearch = parseToolPayload(
      await client.callTool({
        name: 'compass_search_sessions',
        arguments: { query: '归档', filter: 'archived' },
      })
    );
    assert.equal(archivedSearch.sessions.length, 1);
    assert.equal(archivedSearch.sessions[0].conversationId, 'cid-fts-arch');
  } finally {
    await client.close();
    await transport.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MCP Group 5 (AC-10): sandbox_preview on 20 real sessions performs zero disk/DB mutation', async () => {
  const tempRoot = makeTempDir('compass-mcp-g5-');
  const dataDir = path.join(tempRoot, 'data');
  const appHtmlPath = resolveAppHtmlFixture(tempRoot);
  fs.mkdirSync(dataDir, { recursive: true });

  const rulesPath = path.join(dataDir, 'rename_rules.json');
  const initialRules = JSON.stringify({
    version: 2,
    defaultFormat: '【{project}】{topic}',
    preserveExistingTag: true,
    includeGitBranch: true,
    projectAliases: {},
    multiRepoRules: [],
  }, null, 2);
  fs.writeFileSync(rulesPath, initialRules, 'utf8');
  const initialRulesMtime = fs.statSync(rulesPath).mtimeMs;

  const store = new CompassStore(path.join(dataDir, 'index.db'));
  const beforeSnapshots = [];
  try {
    for (let i = 1; i <= 20; i += 1) {
      const rec = store.upsertSession({
        conversationId: `cid-sb-${String(i).padStart(2, '0')}`,
        projectId: i % 2 === 0 ? 'p-inv' : 'p-ups',
        projectName: i % 2 === 0 ? 'inverter-fw' : 'ups-ctrl',
        gitBranch: `feat/task-${i}`,
        liveTitle: i % 3 === 0 ? `【legacy-${i}】旧标题 ${i}` : null,
        firstPrompt: `实现 逆变器 3KU 保护模块第 ${i} 项校验`,
        updatedAt: new Date(Date.UTC(2026, 11, 16, 1, i, 0)).toISOString(),
      });
      beforeSnapshots.push(rec);
    }
  } finally {
    store.close();
  }

  const { client, transport } = await connectClient({ dataDir, appHtmlPath });
  try {
    const candidateRules = {
      version: 2,
      defaultFormat: '【{project}】{topic}',
      preserveExistingTag: false,
      includeGitBranch: true,
      projectAliases: { 'ups-ctrl': 'UPS-Control' },
      multiRepoRules: [
        { id: 'inv-3ku', displayName: '3KU-Inverter', modelMatchers: ['3ku'], branchRegexes: [] },
      ],
    };
    const preview = parseToolPayload(
      await client.callTool({
        name: 'compass_sandbox_preview',
        arguments: { rulesJson: JSON.stringify(candidateRules), limit: 20 },
      })
    );
    assert.equal(preview.ok, true);
    assert.equal(preview.total, 20);
    assert.equal(preview.rows.length, 20);
    assert.ok(preview.changedCount > 0);
    assert.ok(preview.rows.every((r) => r.candidates.length >= 1 && r.matchedRuleId === 'inv-3ku'));

    assert.equal(fs.readFileSync(rulesPath, 'utf8'), initialRules);
    assert.equal(fs.statSync(rulesPath).mtimeMs, initialRulesMtime);

    const verifyStore = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      assert.equal(verifyStore.listPendingJobs().length, 0);
      assert.equal(verifyStore.listSnapshots().length, 0);
      const after = verifyStore.listSessions({ includeArchived: true, limit: 50 });
      assert.equal(after.length, 20);
      for (const prev of beforeSnapshots) {
        const curr = verifyStore.getSession(prev.conversationId);
        assert.deepEqual(curr, prev);
      }
    } finally {
      verifyStore.close();
    }
  } finally {
    await client.close();
    await transport.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('MCP Group 6 (AC-02/07/11): import_legacy_rules, queue_sync (batch + rollback), and ai_polish_batch fallback', async () => {
  const tempRoot = makeTempDir('compass-mcp-g6-');
  const dataDir = path.join(tempRoot, 'data');
  const appHtmlPath = resolveAppHtmlFixture(tempRoot);
  const legacyPath = path.join(tempRoot, 'legacy_rename_rules.json');
  fs.writeFileSync(
    legacyPath,
    JSON.stringify({
      defaultFormat: '【{project}】{topic}',
      preserveExistingTag: true,
      includeGitBranch: true,
      projectAliases: { legacyRepo: 'Legacy-Alias' },
      multiRepoRules: [],
    }),
    'utf8'
  );

  const seedStore = new CompassStore(path.join(dataDir, 'index.db'));
  try {
    seedStore.upsertSession({
      conversationId: 'cid-q-1',
      projectName: 'compass',
      gitBranch: 'feat/mcp',
      liveTitle: '【compass】旧会话标题',
      firstPrompt: '实现 MCP 服务器与测试套件',
      touchedFiles: ['src/mcp/server.ts'],
      entities: ['AC-07'],
      updatedAt: '2026-12-16T12:00:00Z',
    });
    seedStore.createSnapshot('snap-rb-1', [
      {
        conversationId: 'cid-q-1',
        prevTitle: '【compass】回滚前原标题',
        newTitle: '【compass】新标题',
        prevTags: ['stage1'],
        createdAt: '2026-12-16T12:05:00Z',
      },
    ]);
  } finally {
    seedStore.close();
  }

  const { client, transport } = await connectClient({ dataDir, appHtmlPath, legacyRulesPath: legacyPath });
  try {
    const imported = parseToolPayload(
      await client.callTool({ name: 'compass_import_rules', arguments: {} })
    );
    assert.equal(imported.ok, true);
    assert.equal(imported.rules.projectAliases.legacyRepo, 'Legacy-Alias');
    assert.ok(fs.existsSync(path.join(dataDir, 'rename_rules.json')));

    const batchJob = parseToolPayload(
      await client.callTool({
        name: 'compass_queue_sync',
        arguments: {
          kind: 'batch-rename',
          items: [
            {
              conversationId: 'cid-q-1',
              title: '【compass · feat/mcp】实现 MCP 服务器',
              outcomeSummary: '完成 9 个 MCP 工具注册',
              locked: true,
            },
          ],
        },
      })
    );
    assert.equal(batchJob.ok, true);
    assert.equal(batchJob.itemCount, 1);
    assert.equal(batchJob.pendingCount, 1);
    assert.ok(batchJob.command.includes('apply-sync.mjs'));
    assert.ok(batchJob.command.includes(`--job ${batchJob.jobId}`));

    const rollbackJob = parseToolPayload(
      await client.callTool({
        name: 'compass_queue_sync',
        arguments: {
          kind: 'rollback',
          snapshotId: 'snap-rb-1',
        },
      })
    );
    assert.equal(rollbackJob.ok, true);
    assert.equal(rollbackJob.itemCount, 1);
    assert.equal(rollbackJob.pendingCount, 2);

    const verifyStore = new CompassStore(path.join(dataDir, 'index.db'));
    try {
      const local = verifyStore.getSession('cid-q-1');
      assert.equal(local?.outcomeSummary, '完成 9 个 MCP 工具注册');
      assert.equal(local?.locked, true);
      assert.equal(verifyStore.listPendingJobs().length, 2);
    } finally {
      verifyStore.close();
    }

    const aiRes = parseToolPayload(
      await client.callTool({
        name: 'compass_ai_polish_batch',
        arguments: {
          conversationIds: ['cid-q-1'],
          timeoutMs: 500,
        },
      })
    );
    assert.equal(aiRes.ok, true);
    assert.equal(aiRes.results.length, 1);
    assert.equal(aiRes.results[0].conversationId, 'cid-q-1');
    assert.equal(aiRes.results[0].source, 'fallback');
    assert.ok(aiRes.results[0].title.length > 0);
    assert.ok(aiRes.results[0].outcomeSummary.length > 0);
    assert.ok(aiRes.results[0].fallbackReason);
  } finally {
    await client.close();
    await transport.close();
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
