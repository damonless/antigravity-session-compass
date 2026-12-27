import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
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
        conv.state = { ...(conv.state ?? {}), updateTime: '2026-12-23T08:00:00Z' };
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

test('standalone v2.0.1 install ships zero-dependency, zero-UI/MCP bundle and passes agy plugin validate --strict', async () => {
  const tmpRoot = makeTempDir('compass-v2-validate-');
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
    assert.equal(summary.version, '2.0.1');
    assert.equal(summary.validated, true);
    assert.ok(summary.runtimeBytes > 0 && summary.runtimeBytes < 200 * 1024, `Expected slim bundle <200 KiB, got ${summary.runtimeBytes}`);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'node_modules')), false);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'mcp_config.json')), false);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'dist', 'ui')), false);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'dist', 'mcp')), false);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'dist', 'rules', 'cue-tokenizer.js')), true);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'dist', 'sync', 'remote-poller.js')), true);
    assert.equal(fs.existsSync(path.join(tmpPluginDir, 'skills', 'session-compass', 'SKILL.md')), true);

    const { stdout: valOut } = await execFileAsync(
      AGY_BIN,
      ['plugin', 'validate', tmpPluginDir, '--strict', '--json'],
      { shell: false }
    );
    const report = JSON.parse(valOut);
    assert.equal(report.findings.length, 0);
    assert.equal(report.components?.hooks, 1);
    assert.equal(report.components?.mcpServers ?? 0, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('zero-dependency PreInvocation [TitleSync] + apply-sync.mjs inline E2E updates title and rev', async () => {
  const tmpRoot = makeTempDir('compass-v2-hook-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  const tmpData = path.join(tmpRoot, 'data');
  const mock = await startMockLsServer([{
    id: 'conv-v2-e2e',
    metadata: { projectId: 'proj-v2' },
    annotations: { tags: [] },
    state: { summary: '支付网关超时重试', updateTime: '2026-12-23T07:00:00Z' },
  }]);

  try {
    await execFileAsync(process.execPath, [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'], { cwd: REPO_ROOT });
    const hookRes = await runHookWithStdin(
      path.join(tmpPluginDir, 'dist', 'hooks', 'stop-handler.js'),
      JSON.stringify({
        hookEventName: 'PreInvocation',
        invocationNum: 0,
        conversationId: 'conv-v2-e2e',
        rootConversationId: 'conv-v2-e2e',
        cwd: tmpRoot,
        lastUserInput: '支付网关超时重试和幂等锁问题',
      }),
      { ...process.env, PLUGIN_ROOT: tmpPluginDir, PLUGIN_DATA: tmpData, COMPASS_INTERNAL_REFINE: '0' },
      tmpPluginDir
    );
    assert.equal(hookRes.code, 0, hookRes.stderr);
    const injectMsg = JSON.parse(hookRes.stdout).injectSteps?.[0]?.systemMessage?.systemMessage ?? '';
    assert.ok(injectMsg.startsWith('[TitleSync]'));
    assert.ok(injectMsg.includes('--cid conv-v2-e2e'));
    assert.ok(injectMsg.includes('--rev 1'));

    const { stdout: syncOut } = await execFileAsync(
      process.execPath,
      [
        path.join(tmpPluginDir, 'scripts', 'apply-sync.mjs'),
        '--cid', 'conv-v2-e2e',
        '--data-dir', tmpData,
        '--rev', '1',
        '--title', '【PayAPI】网关超时重试与幂等锁',
      ],
      { cwd: tmpPluginDir, env: { ...process.env, ANTIGRAVITY_LS_ADDRESS: mock.address, ANTIGRAVITY_CSRF_TOKEN: 'test-csrf-token' } }
    );
    const syncResult = JSON.parse(syncOut);
    assert.equal(syncResult.ok, true);
    assert.equal(syncResult.updated, 1);

    const writtenTitle = mock.convMap.get('conv-v2-e2e')?.annotations?.title ?? '';
    assert.equal(writtenTitle, '【PayAPI】网关超时重试与幂等锁');
    const store = new CompassStore(path.join(tmpData, 'index.db'));
    try {
      const s = store.getSession('conv-v2-e2e');
      assert.equal(s?.lastAutoTitle, writtenTitle);
      assert.equal(s?.rev, 1);
    } finally {
      store.close();
    }
  } finally {
    await mock.close();
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('--uninstall deletes session-compass target and refuses unrelated directory', async () => {
  const tmpRoot = makeTempDir('compass-v2-uninstall-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  const unrelatedDir = path.join(tmpRoot, 'unrelated-dir');
  fs.mkdirSync(unrelatedDir, { recursive: true });
  fs.writeFileSync(path.join(unrelatedDir, 'keep.txt'), 'do-not-delete\n', 'utf8');

  try {
    await execFileAsync(process.execPath, [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'], { cwd: REPO_ROOT });
    const { stdout } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--uninstall', '--target', tmpPluginDir, '--json'],
      { cwd: REPO_ROOT }
    );
    assert.equal(JSON.parse(stdout).ok, true);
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

test('default install/check/uninstall output is human-friendly Chinese while --json preserves JSON', async () => {
  const tmpRoot = makeTempDir('compass-v2-output-');
  const tmpPluginDir = path.join(tmpRoot, 'session-compass');
  try {
    const { stdout: installOut } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--target', tmpPluginDir, '--skip-build'],
      { cwd: REPO_ROOT }
    );
    assert.equal(installOut.trimStart().startsWith('{'), false);
    assert.ok(installOut.includes('2.0.1'));
    assert.ok(installOut.includes('command(node *apply-sync.mjs*)'));
    assert.ok(installOut.includes('preferences.json'));

    const { stdout: checkJsonOut } = await execFileAsync(
      process.execPath,
      [INSTALL_SCRIPT, '--check', '--target', tmpPluginDir, '--json'],
      { cwd: REPO_ROOT }
    );
    const checkSummary = JSON.parse(checkJsonOut);
    assert.equal(checkSummary.ok, true);
    assert.equal(checkSummary.version, '2.0.1');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
