import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { CompassStore } from '../../dist/index/store.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const INSTALL_SCRIPT = path.join(REPO_ROOT, 'scripts', 'install-plugin.mjs');
const AGY_BIN = process.platform === 'win32' ? 'agy.exe' : 'agy';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runHookWithStdin(scriptPath, stdinText, env, cwd) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [scriptPath], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'] });
    const stdout = [];
    const stderr = [];
    child.stdout.on('data', (d) => stdout.push(d));
    child.stderr.on('data', (d) => stderr.push(d));
    child.on('error', reject);
    child.on('close', (code) => {
      resolve({ code, stdout: Buffer.concat(stdout).toString('utf8'), stderr: Buffer.concat(stderr).toString('utf8') });
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

function startMockLsServer(initialConvs) {
  const convMap = new Map(initialConvs.map((c) => [c.id, structuredClone(c)]));
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (d) => chunks.push(d));
    req.on('end', () => {
      const body = chunks.length > 0 ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {};
      if (req.headers['connect-protocol-version'] !== '1' || req.headers['x-antigravity-csrf-token'] !== 'test-csrf-token') {
        res.writeHead(403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'forbidden' }));
        return;
      }
      if (req.url === '/product.v1.ConversationService/GetConversation') {
        const conv = convMap.get(body.conversationId);
        res.writeHead(conv ? 200 : 404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(conv ? { conversation: conv } : {}));
        return;
      }
      if (req.url === '/product.v1.ConversationService/UpdateConversation') {
        const conv = convMap.get(body.conversationId);
        if (!conv) { res.writeHead(404); res.end('{}'); return; }
        conv.annotations = { ...(conv.annotations ?? {}), ...(body.annotations ?? {}) };
        conv.state = { ...(conv.state ?? {}), updateTime: '2026-12-17T08:00:00Z' };
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ conversation: conv }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    });
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ address: `127.0.0.1:${addr.port}`, convMap, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

test('M5-1: standalone install builds zero-node_modules bundle and passes agy plugin validate --strict', async () => {
  const tmpRoot = makeTempDir('compass-m5-validate-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  try {
    const { stdout } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build', '--validate', '--json'],
      { cwd: REPO_ROOT }
    );
    const summary = JSON.parse(stdout);
    assert.equal(summary.ok, true);
    assert.equal(summary.mode, 'install');
    assert.equal(summary.version, '1.1.0');
    assert.equal(summary.validated, true);
    assert.ok(summary.mcpBundleBytes > 0);
    assert.ok(summary.uiHtmlBytes > 0 && summary.uiHtmlBytes < 1024 * 1024);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'src')), false);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'AGENTS.md')), false);
    assert.deepEqual(fs.readdirSync(path.dirname(tmpPluginDir)), ['session-compass']);

    const { stdout: valOut } = await execFileAsync(
      AGY_BIN,
      ['plugin', 'validate', tmpPluginDir, '--strict', '--json'],
      { shell: false }
    );
    const report = JSON.parse(valOut);
    assert.equal(report.findings.length, 0);
    assert.equal(report.components?.hooks, 1);
    assert.equal(report.components?.mcpServers, 1);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M5-2: zero-node_modules MCP stdio server boots, exposes 10 tools, UI resource, and compass_open', async () => {
  const tmpRoot = makeTempDir('compass-m5-mcp-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  const tmpData = path.join(tmpRoot, 'data');
  const tmpProjects = path.join(tmpRoot, 'empty-projects');
  const tmpBrain = path.join(tmpRoot, 'empty-brain');
  const tmpLegacyRules = path.join(tmpRoot, 'empty-legacy-rules.json');
  let client;
  let transport;
  try {
    await execFileAsync(process.execPath, [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'], { cwd: REPO_ROOT });
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'node_modules')), false);

    transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        '--no-warnings',
        path.join(tmpPluginDir, 'dist', 'mcp', 'server.js'),
        '--plugin-root',
        tmpPluginDir,
        '--data-dir',
        tmpData,
        '--projects-dir',
        tmpProjects,
        '--brain-dir',
        tmpBrain,
        '--legacy-rules',
        tmpLegacyRules,
      ],
      cwd: tmpPluginDir,
      env: { ...process.env, COMPASS_AGY_BIN: path.join(tmpRoot, 'nonexistent-agy') },
      stderr: 'pipe',
    });
    client = new Client({ name: 'm5-e2e-client', version: '1.0.0' });
    await client.connect(transport);

    const { tools } = await client.listTools();
    assert.equal(tools.length, 10);
    for (const name of ['compass_open', 'compass_import_rules', 'compass_get_state', 'compass_queue_sync', 'compass_manage_jobs']) {
      assert.ok(tools.some((t) => t.name === name), `Missing tool ${name}`);
    }

    const res = await client.readResource({ uri: 'ui://compass/app.html' });
    assert.equal(res.contents[0]?.mimeType, 'text/html;profile=mcp-app');
    const htmlBytes = Buffer.byteLength(res.contents[0]?.text ?? '', 'utf8');
    assert.ok(htmlBytes > 0 && htmlBytes < 1024 * 1024);

    const openRes = await client.callTool({ name: 'compass_open', arguments: {} });
    assert.ok(!openRes.isError);
    assert.equal(openRes.structuredContent?.ok, true);
    assert.deepEqual(openRes.structuredContent?.sessions, []);
  } finally {
    if (client) await client.close().catch(() => {});
    if (transport) await transport.close().catch(() => {});
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M5-3: zero-node_modules Stop hook + apply-sync.mjs E2E writes UTF-8 Chinese title and lastAutoTitle', async () => {
  const tmpRoot = makeTempDir('compass-m5-hook-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  const tmpData = path.join(tmpRoot, 'data');
  const mock = await startMockLsServer([{
    id: 'conv-m5-e2e',
    metadata: { projectId: 'proj-m5' },
    annotations: { title: 'Initial summary', tags: [] },
    state: { summary: 'Initial summary', updateTime: '2026-12-17T07:00:00Z' },
  }]);

  try {
    await execFileAsync(process.execPath, [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'], { cwd: REPO_ROOT });
    const hookPayload = {
      hookEventName: 'PreInvocation',
      invocationNum: 0,
      conversationId: 'conv-m5-e2e',
      rootConversationId: 'conv-m5-e2e',
      cwd: tmpRoot,
      lastUserInput: '修复支付网关超时重试与幂等锁问题',
    };
    const hookRes = await runHookWithStdin(
      path.join(tmpPluginDir, 'dist', 'hooks', 'stop-handler.js'),
      JSON.stringify(hookPayload),
      { ...process.env, PLUGIN_ROOT: tmpPluginDir, PLUGIN_DATA: tmpData, COMPASS_INTERNAL_REFINE: '0' },
      tmpPluginDir
    );
    assert.equal(hookRes.code, 0, hookRes.stderr);
    const parsedHook = JSON.parse(hookRes.stdout);
    const injectMsg = parsedHook.injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(injectMsg.includes('apply-sync.mjs'));

    const cmdMatch = injectMsg.match(/node "([^"]+)" --job ([A-Za-z0-9_-]+) --data-dir "([^"]+)"/);
    assert.ok(cmdMatch, `Expected apply-sync command in injectSteps: ${injectMsg}`);

    const stopRes = await runHookWithStdin(
      path.join(tmpPluginDir, 'dist', 'hooks', 'stop-handler.js'),
      JSON.stringify({
        hookEventName: 'Stop',
        conversationId: 'conv-m5-e2e',
        rootConversationId: 'conv-m5-e2e',
        terminationReason: 'NO_TOOL_CALL',
        fullyIdle: true,
        continuationActive: false,
      }),
      { ...process.env, PLUGIN_ROOT: tmpPluginDir, PLUGIN_DATA: tmpData },
      tmpPluginDir
    );
    assert.equal(stopRes.code, 0, stopRes.stderr);
    assert.deepEqual(JSON.parse(stopRes.stdout), {});
    const [, scriptPosix, jobId, dataDirPosix] = cmdMatch;
    assert.ok(scriptPosix.endsWith('/scripts/apply-sync.mjs'));

    const { stdout: syncOut } = await execFileAsync(
      process.execPath,
      [path.join(tmpPluginDir, 'scripts', 'apply-sync.mjs'), '--job', jobId, '--data-dir', dataDirPosix],
      { cwd: tmpPluginDir, env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' } }
    );
    const syncResult = JSON.parse(syncOut);
    assert.equal(syncResult.ok, true);
    assert.equal(syncResult.updated, 1);

    const writtenTitle = mock.convMap.get('conv-m5-e2e')?.annotations?.title ?? '';
    assert.match(writtenTitle, /[\u4e00-\u9fff]/);
    const store = new CompassStore(path.join(tmpData, 'index.db'));
    try {
      assert.equal(store.getSession('conv-m5-e2e')?.lastAutoTitle, writtenTitle);
    } finally {
      store.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M5-4: --uninstall deletes session-compass target and refuses unrelated directory', async () => {
  const tmpRoot = makeTempDir('compass-m5-uninstall-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  const unrelatedDir = path.join(tmpRoot, 'unrelated-dir');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.writeFileSync(path.join(unrelatedDir, 'keep.txt'), 'do-not-delete\n', 'utf8');

  try {
    await execFileAsync(process.execPath, [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'], { cwd: REPO_ROOT });
    assert.equal(fs.existsSync(tmpPluginDir), true);

    const { stdout } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--uninstall', '--target', tmpPluginDir, '--json'],
      { cwd: REPO_ROOT }
    );
    const res = JSON.parse(stdout);
    assert.equal(res.ok, true);
    assert.equal(res.mode, 'uninstall');
    assert.equal(fs.existsSync(tmpPluginDir), false);

    await assert.rejects(
      execFileAsync(process.execPath, [INSTALL_SCRIPT, '--uninstall', '--target', unrelatedDir], { cwd: REPO_ROOT }),
      (err) => typeof err?.code === 'number' && err.code !== 0
    );
    assert.equal(fs.existsSync(path.join(unrelatedDir, 'keep.txt')), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('M5-5: default output is human-friendly Chinese guide while --json preserves machine JSON', async () => {
  const tmpRoot = makeTempDir('compass-m5-output-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  try {
    const { stdout: installOut } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'],
      { cwd: REPO_ROOT }
    );
    assert.equal(installOut.trimStart().startsWith('{'), false);
    assert.ok(installOut.includes('1.1.0'));
    assert.ok(installOut.includes('command(node *apply-sync.mjs*)'));
    assert.ok(installOut.includes('index.db'));
    assert.ok(installOut.includes('rename_rules.json'));
    assert.ok(installOut.includes('--json'));

    const { stdout: checkOut } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--check', '--target', tmpPluginDir],
      { cwd: REPO_ROOT }
    );
    assert.equal(checkOut.trimStart().startsWith('{'), false);
    assert.ok(checkOut.includes('1.1.0'));
    assert.ok(checkOut.includes(tmpPluginDir));

    const { stdout: checkJsonOut } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--check', '--target', tmpPluginDir, '--json'],
      { cwd: REPO_ROOT }
    );
    const checkSummary = JSON.parse(checkJsonOut);
    assert.equal(checkSummary.ok, true);
    assert.equal(checkSummary.mode, 'check');
    assert.equal(checkSummary.version, '1.1.0');

    const { stdout: uninstallOut } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--uninstall', '--target', tmpPluginDir],
      { cwd: REPO_ROOT }
    );
    assert.equal(uninstallOut.trimStart().startsWith('{'), false);
    assert.ok(uninstallOut.includes('index.db'));
    assert.ok(uninstallOut.includes('rename_rules.json'));
    assert.equal(fs.existsSync(tmpPluginDir), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
